pub mod agent_review;
pub mod config;
pub mod db;
pub mod diff;
pub mod error;
pub mod handler;
pub mod lint;
pub mod models;
pub mod psd_handler;
pub mod report;
pub mod scanner;
pub mod storage;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use crate::db::Database;
use crate::diff::{
    compute_pixel_diff, compute_raw_diff, content_fingerprint_for_pair, enrich_diff_items,
};
use crate::error::{Result, VaultError};
use crate::lint::CompiledLintRules;
use crate::models::{
    AgentReviewConfig, AgentReviewRecord, AgentRiskLevel, AgentToolKind, AgentVerdict,
    AuditLogEntry, DiffResult, ExportResult, ExportedFile, GcReport, PixelDiffSummary, Project,
    ProjectConfig, ReviewProgress, ReviewStateRecord, ReviewStatus, ReviewUpdateRequest, Revision,
    RevisionEntry, RevisionRef, ScanPreviewResult, ScanProgressEvent, SourceCheckResult,
    StorageState, StorageStats, VaultVerifyReport,
};
use crate::report::write_report_file;
use crate::scanner::{
    dry_run_scan, dry_run_scan_with_hooks, ingest_snapshot, ingest_snapshot_with_hooks,
    pull_metadata_only_entry_checked, refresh_psd_previews_for_revision,
};
use crate::storage::{
    blob_path, check_source_accessible, dir_size_bytes, ensure_vault_dirs, existing_preview_path,
    export_blob_copy, hash_file_sha256, sweep_orphaned_files, thumb_path,
};

pub struct VaultEngine {
    vault_root: PathBuf,
    db: Database,
}

impl VaultEngine {
    pub fn open(vault_root: impl AsRef<Path>) -> Result<Self> {
        let root = vault_root.as_ref().to_path_buf();
        ensure_vault_dirs(&root)?;
        let db = Database::open(&root.join("vault.db"))?;
        Ok(Self {
            vault_root: root,
            db,
        })
    }

    /// Fast connection open for vaults already initialized & migrated in this process.
    pub fn open_fast(vault_root: impl AsRef<Path>) -> Result<Self> {
        let root = vault_root.as_ref().to_path_buf();
        let db = Database::open_fast(&root.join("vault.db"))?;
        Ok(Self {
            vault_root: root,
            db,
        })
    }

    pub fn vault_root(&self) -> &Path {
        &self.vault_root
    }

    pub fn db_change_marker(&self) -> Result<String> {
        self.db.db_change_marker()
    }

    pub fn check_source(&self, raw_path: &str) -> SourceCheckResult {
        check_source_accessible(raw_path)
    }

    pub fn create_project(
        &self,
        name: &str,
        source_path: &str,
        config: Option<ProjectConfig>,
    ) -> Result<Project> {
        if name.trim().is_empty() {
            return Err(VaultError::InvalidArgument("项目名称不能为空".into()));
        }
        if source_path.trim().is_empty() {
            return Err(VaultError::InvalidArgument("NAS 源目录路径不能为空".into()));
        }
        let cfg = config.unwrap_or_default();
        self.db.create_project(name, source_path, &cfg)
    }

    pub fn update_project(
        &self,
        project_id: &str,
        name: &str,
        source_path: &str,
        config: ProjectConfig,
    ) -> Result<Project> {
        self.db.update_project(project_id, name, source_path, &config)
    }

    pub fn delete_project(&self, project_id: &str) -> Result<()> {
        self.db.delete_project(project_id)
    }

    pub fn list_projects(&self) -> Result<Vec<Project>> {
        self.db.list_projects()
    }

    pub fn get_project(&self, project_id_or_name: &str) -> Result<Project> {
        self.db.get_project(project_id_or_name)
    }

    pub fn set_baseline(&self, project_id: &str, revision_selector: &str) -> Result<Project> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        self.db.set_baseline(&project.id, Some(&rev.id))
    }

    pub fn list_revisions(&self, project_id: &str) -> Result<Vec<Revision>> {
        let project = self.db.get_project(project_id)?;
        let mut revs = self.db.list_revisions(&project.id)?;
        if revs.is_empty() {
            return Ok(revs);
        }

        // One-time lazy backfill of `revision_deltas` for legacy revisions (or after a predecessor deletion)
        let unpopulated = self.db.list_unpopulated_delta_revisions(&project.id)?;
        if !unpopulated.is_empty() {
            let mut entries_map: std::collections::HashMap<String, Vec<RevisionEntry>> =
                std::collections::HashMap::new();
            for i in 0..revs.len() {
                if !unpopulated.contains(&revs[i].id) {
                    continue;
                }
                let new_id = revs[i].id.clone();
                if !entries_map.contains_key(&new_id) {
                    entries_map.insert(new_id.clone(), self.db.get_revision_entries(&new_id)?);
                }
                let old_entries: Vec<RevisionEntry> = if i + 1 < revs.len() {
                    let old_id = revs[i + 1].id.clone();
                    if !entries_map.contains_key(&old_id) {
                        entries_map.insert(old_id.clone(), self.db.get_revision_entries(&old_id)?);
                    }
                    entries_map.get(&old_id).cloned().unwrap_or_default()
                } else {
                    Vec::new()
                };
                let new_entries = entries_map.get(&new_id).unwrap();
                let pairs = compute_raw_diff(&old_entries, new_entries);
                let rows: Vec<(String, Option<String>, &'static str, String, bool)> = pairs
                    .iter()
                    .map(|p| {
                        let fp = content_fingerprint_for_pair(p);
                        let dim_chg = p.change_type == crate::models::ChangeType::Modified
                            && match (
                                p.old_entry.as_ref().and_then(|e| e.meta.image.as_ref()),
                                p.new_entry.as_ref().and_then(|e| e.meta.image.as_ref()),
                            ) {
                                (Some(o), Some(n)) => o.width != n.width || o.height != n.height,
                                _ => false,
                            };
                        (
                            p.rel_path.clone(),
                            p.old_path.clone(),
                            p.change_type.as_str(),
                            fp,
                            dim_chg,
                        )
                    })
                    .collect();
                self.db.save_revision_deltas(&new_id, &rows)?;
            }
        }

        // Fast O(R * delta) path: aggregate review progress & dimension_changed from cached deltas only
        let review_map = self.db.get_review_states_map(&project.id)?;
        let deltas_map = self.db.get_project_revision_deltas(&project.id)?;
        let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);

        for rev in &mut revs {
            if let Some(deltas) = deltas_map.get(&rev.id) {
                let mut progress = ReviewProgress::default();
                let mut dim_changed = 0usize;
                for (rel_path, fp, raw_dim_chg) in deltas {
                    progress.total += 1;
                    let status = review_map
                        .get(&(rel_path.clone(), fp.clone()))
                        .map(|r| r.status)
                        .unwrap_or(ReviewStatus::Pending);
                    match status {
                        ReviewStatus::Pending => progress.pending += 1,
                        ReviewStatus::Approved => progress.approved += 1,
                        ReviewStatus::Synced => progress.synced += 1,
                        ReviewStatus::Ignored => progress.ignored += 1,
                    }
                    if *raw_dim_chg
                        && project.config.lint_rules.check_dimension_change
                        && !compiled_lint.is_skipped(rel_path)
                    {
                        dim_changed += 1;
                    }
                }
                rev.review_progress = progress;
                rev.stats.dimension_changed = dim_changed;
            }
        }

        Ok(revs)
    }

    pub fn delete_revision(&mut self, project_id: &str, revision_selector: &str) -> Result<()> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        self.db.delete_revision(&project.id, &rev.id)
    }

    pub fn update_revision_meta(
        &self,
        revision_id: &str,
        note: &str,
        tags: &[String],
    ) -> Result<()> {
        self.db.update_revision_meta(revision_id, note, tags)
    }

    pub fn scan_preview(&self, project_id: &str, force_strict: bool) -> Result<ScanPreviewResult> {
        let project = self.db.get_project(project_id)?;
        dry_run_scan(&self.db, &self.vault_root, &project, force_strict)
    }

    pub fn scan_preview_with_hooks(
        &self,
        project_id: &str,
        force_strict: bool,
        cancel: Option<&AtomicBool>,
        on_progress: Option<&(dyn Fn(ScanProgressEvent) + Sync)>,
    ) -> Result<ScanPreviewResult> {
        let project = self.db.get_project(project_id)?;
        dry_run_scan_with_hooks(
            &self.db,
            &self.vault_root,
            &project,
            force_strict,
            cancel,
            on_progress,
        )
    }

    pub fn ingest(
        &mut self,
        project_id: &str,
        trigger_mode: &str,
        note: &str,
        tags: &[String],
        force_strict: bool,
        allow_empty: bool,
    ) -> Result<Option<Revision>> {
        let project = self.db.get_project(project_id)?;
        ingest_snapshot(
            &mut self.db,
            &self.vault_root,
            &project,
            trigger_mode,
            note,
            tags,
            force_strict,
            allow_empty,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn ingest_with_hooks(
        &mut self,
        project_id: &str,
        trigger_mode: &str,
        note: &str,
        tags: &[String],
        force_strict: bool,
        allow_empty: bool,
        cancel: Option<&AtomicBool>,
        on_progress: Option<&(dyn Fn(ScanProgressEvent) + Sync)>,
    ) -> Result<Option<Revision>> {
        let project = self.db.get_project(project_id)?;
        ingest_snapshot_with_hooks(
            &mut self.db,
            &self.vault_root,
            &project,
            trigger_mode,
            note,
            tags,
            force_strict,
            allow_empty,
            cancel,
            on_progress,
        )
    }

    pub fn pull_metadata_blob(
        &mut self,
        project_id: &str,
        revision_selector: &str,
        rel_path: &str,
    ) -> Result<String> {
        self.pull_metadata_blob_with_options(project_id, revision_selector, rel_path, false)
    }

    pub fn pull_metadata_blob_with_options(
        &mut self,
        project_id: &str,
        revision_selector: &str,
        rel_path: &str,
        force: bool,
    ) -> Result<String> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        pull_metadata_only_entry_checked(
            &mut self.db,
            &self.vault_root,
            &project,
            &rev.id,
            rel_path,
            force,
        )
    }

    pub fn refresh_psd_previews(
        &self,
        project_id: &str,
        revision_selector: &str,
        force_regenerate: bool,
    ) -> Result<(usize, usize, usize)> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        refresh_psd_previews_for_revision(
            &self.db,
            &self.vault_root,
            &project,
            &rev.id,
            force_regenerate,
        )
    }

    pub fn get_revision_entries(
        &self,
        project_id: &str,
        revision_selector: &str,
    ) -> Result<Vec<RevisionEntry>> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        let mut entries = self.db.get_revision_entries(&rev.id)?;
        let review_map = self.db.get_review_states_map(&project.id)?;
        let last_synced_notes = self.db.get_last_synced_notes_map(&project.id)?;
        let agent_reviews = self.db.get_latest_agent_reviews_map(&project.id)?;
        // Evaluate lint rules dynamically & attach review / sync / agent metadata
        let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);
        let path_set_lower: std::collections::HashSet<String> = entries
            .iter()
            .map(|e| e.rel_path.to_lowercase())
            .collect();
        for e in &mut entries {
            e.lint_warnings = compiled_lint.evaluate(
                &e.rel_path,
                e.size,
                e.asset_kind,
                &e.meta,
            );
            // Cross-entry Spine `.atlas` texture dependency check
            if !compiled_lint.is_skipped(&e.rel_path) {
                if let Some(spine) = &e.meta.spine {
                    let parent = e.rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                    for page in &spine.atlas_pages {
                        let expected = if parent.is_empty() {
                            page.to_lowercase()
                        } else {
                            format!("{}/{}", parent, page).to_lowercase()
                        };
                        if !path_set_lower.contains(&expected) {
                            e.lint_warnings.push(crate::models::LintWarning {
                                code: "SPINE_MISSING_TEXTURE".into(),
                                severity: crate::models::LintSeverity::Warning,
                                message: format!("Spine 图集引用了缺失贴图: {}", page),
                            });
                        }
                    }
                }
            }
            let key = (e.rel_path.clone(), e.sha256.clone());
            if let Some(rs) = review_map.get(&key) {
                e.review_status = Some(rs.status);
                e.human_note = rs.human_note.clone();
                e.consumer_note = rs.consumer_note.clone();
            }
            e.last_consumer_note = last_synced_notes.get(&e.rel_path).cloned();
            e.agent_review = agent_reviews.get(&key).cloned();
        }
        Ok(entries)
    }

    pub fn get_asset_history(
        &self,
        project_id: &str,
        rel_path: &str,
    ) -> Result<Vec<crate::models::AssetHistoryPoint>> {
        let project = self.db.get_project(project_id)?;
        self.db.get_asset_history(&project.id, rel_path)
    }

    /// Compute net diff between `from_selector` (None or "empty" means empty tree; "prev" means predecessor of `to`)
    /// and `to_selector` (default "latest").
    pub fn diff(
        &self,
        project_id: &str,
        from_selector: Option<&str>,
        to_selector: &str,
        status_filter: Option<ReviewStatus>,
    ) -> Result<DiffResult> {
        let project = self.db.get_project(project_id)?;
        let to_rev = self.db.resolve_revision(&project.id, to_selector)?;
        let to_entries = self.db.get_revision_entries(&to_rev.id)?;

        let from_rev = match from_selector {
            None => None,
            Some(s) if s.trim().is_empty() || s.eq_ignore_ascii_case("empty") || s == "none" => {
                None
            }
            Some(s) if s.eq_ignore_ascii_case("prev") => {
                if to_rev.seq_no <= 1 {
                    None
                } else {
                    self.db
                        .resolve_revision(&project.id, &(to_rev.seq_no - 1).to_string())
                        .ok()
                }
            }
            Some(s) => Some(self.db.resolve_revision(&project.id, s)?),
        };

        let from_entries = match &from_rev {
            Some(fr) => self.db.get_revision_entries(&fr.id)?,
            None => Vec::new(),
        };

        let pairs = compute_raw_diff(&from_entries, &to_entries);
        let review_map = self.db.get_review_states_map(&project.id)?;
        let last_synced_notes = self.db.get_last_synced_notes_map(&project.id)?;
        let agent_reviews = self.db.get_latest_agent_reviews_map(&project.id)?;

        let (mut items, mut stats) = enrich_diff_items(
            pairs,
            &project.config.lint_rules,
            &review_map,
            &last_synced_notes,
            &agent_reviews,
        );

        // Cross-entry Spine `.atlas` missing texture check on target revision
        let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);
        let to_paths_lower: std::collections::HashSet<String> = to_entries
            .iter()
            .map(|e| e.rel_path.to_lowercase())
            .collect();
        for it in &mut items {
            if it.change_type == crate::models::ChangeType::Deleted
                || compiled_lint.is_skipped(&it.rel_path)
            {
                continue;
            }
            if let Some(spine) = it.new_meta.as_ref().and_then(|m| m.spine.as_ref()) {
                let had_lint = !it.lint_warnings.is_empty();
                let parent = it.rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                for page in &spine.atlas_pages {
                    let expected = if parent.is_empty() {
                        page.to_lowercase()
                    } else {
                        format!("{}/{}", parent, page).to_lowercase()
                    };
                    if !to_paths_lower.contains(&expected) {
                        it.lint_warnings.push(crate::models::LintWarning {
                            code: "SPINE_MISSING_TEXTURE".into(),
                            severity: crate::models::LintSeverity::Warning,
                            message: format!("Spine 图集引用了缺失贴图: {}", page),
                        });
                    }
                }
                if !had_lint && !it.lint_warnings.is_empty() {
                    stats.with_lint_warnings += 1;
                }
            }
        }

        if let Some(st) = status_filter {
            items.retain(|i| i.review_status == st);
        }

        Ok(DiffResult {
            project_id: project.id,
            project_name: project.name,
            from_revision: from_rev.map(|r| RevisionRef {
                id: r.id,
                seq_no: r.seq_no,
                note: r.note,
                created_at: r.created_at,
            }),
            to_revision: RevisionRef {
                id: to_rev.id,
                seq_no: to_rev.seq_no,
                note: to_rev.note,
                created_at: to_rev.created_at,
            },
            stats,
            items,
        })
    }

    pub fn update_review(&self, req: &ReviewUpdateRequest) -> Result<ReviewStateRecord> {
        let project = self.db.get_project(&req.project_id)?;
        let mut normalized = req.clone();
        normalized.project_id = project.id;
        self.db.update_review_state(&normalized)
    }

    pub fn batch_update_reviews(
        &mut self,
        reqs: &[ReviewUpdateRequest],
    ) -> Result<Vec<ReviewStateRecord>> {
        if reqs.is_empty() {
            return Ok(Vec::new());
        }
        let mut resolved_ids: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        let mut normalized = Vec::with_capacity(reqs.len());
        for r in reqs {
            let pid = if let Some(cached) = resolved_ids.get(&r.project_id) {
                cached.clone()
            } else {
                let p = self.db.get_project(&r.project_id)?;
                resolved_ids.insert(r.project_id.clone(), p.id.clone());
                p.id
            };
            let mut nr = r.clone();
            nr.project_id = pid;
            normalized.push(nr);
        }
        self.db.batch_update_review_states(&normalized)
    }

    pub fn get_agent_review_raw_output(&self, review_id: i64) -> Result<String> {
        self.db.get_agent_review_raw_output(review_id)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_agent_review(
        &self,
        project_id: &str,
        rel_path: &str,
        content_fingerprint: &str,
        tool: &str,
        model: &str,
        verdict: AgentVerdict,
        risk: AgentRiskLevel,
        summary: &str,
        findings: &[String],
        suggested_note: &str,
        raw_output: &str,
        applied_status: Option<ReviewStatus>,
        duration_ms: u64,
    ) -> Result<AgentReviewRecord> {
        let project = self.db.get_project(project_id)?;
        self.db.insert_agent_review(
            &project.id,
            rel_path,
            content_fingerprint,
            tool,
            model,
            verdict,
            risk,
            summary,
            findings,
            suggested_note,
            raw_output,
            applied_status,
            duration_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_directory_agent_review(
        &self,
        project_id: &str,
        revision_id: &str,
        dir_path: &str,
        include_subdirs: bool,
        tool: &str,
        model: &str,
        overall_verdict: AgentVerdict,
        overall_risk: AgentRiskLevel,
        summary: &str,
        missing_assets: &[String],
        consistency_issues: &[String],
        recommendations: &[String],
        art_feedback: &str,
        extra_instruction: &str,
        item_count: usize,
        reviewed_count: usize,
        skipped_count: usize,
        failed_count: usize,
        duration_ms: u64,
    ) -> Result<crate::models::DirectoryAgentReviewRecord> {
        let project = self.db.get_project(project_id)?;
        self.db.insert_directory_agent_review(
            &project.id,
            revision_id,
            dir_path,
            include_subdirs,
            tool,
            model,
            overall_verdict,
            overall_risk,
            summary,
            missing_assets,
            consistency_issues,
            recommendations,
            art_feedback,
            extra_instruction,
            item_count,
            reviewed_count,
            skipped_count,
            failed_count,
            duration_ms,
        )
    }

    pub fn list_latest_directory_agent_reviews(
        &self,
        project_id: &str,
    ) -> Result<Vec<crate::models::DirectoryAgentReviewRecord>> {
        let project = self.db.get_project(project_id)?;
        self.db.list_latest_directory_agent_reviews(&project.id)
    }

    pub fn list_directory_agent_review_history(
        &self,
        project_id: &str,
        dir_path: &str,
        limit: usize,
    ) -> Result<Vec<crate::models::DirectoryAgentReviewRecord>> {
        let project = self.db.get_project(project_id)?;
        self.db
            .list_directory_agent_review_history(&project.id, dir_path, limit)
    }

    pub fn run_agent_review_single(
        &self,
        project_id: &str,
        from_selector: Option<&str>,
        to_selector: &str,
        rel_path: &str,
        cfg: &AgentReviewConfig,
        override_tool: Option<AgentToolKind>,
        override_model: Option<&str>,
    ) -> Result<AgentReviewRecord> {
        let project = self.db.get_project(project_id)?;
        let effective_cfg = cfg.merged_with_project(&project.config);
        let diff = self.diff(project_id, from_selector, to_selector, None)?;
        let item = diff
            .items
            .iter()
            .find(|i| i.rel_path == rel_path)
            .ok_or_else(|| VaultError::NotFound(format!("未在差异列表中找到文件: {}", rel_path)))?;
        crate::agent_review::run_agent_review_for_item(
            self,
            &diff.project_id,
            &diff.project_name,
            item,
            &effective_cfg,
            override_tool,
            override_model,
        )
    }

    /// Convenience helper for CLI / Agent: resolve `content_fingerprint` automatically from a revision or diff.
    pub fn set_review_by_path(
        &self,
        project_id: &str,
        revision_selector: &str,
        rel_path: &str,
        status: Option<ReviewStatus>,
        human_note: Option<String>,
        consumer_note: Option<String>,
        actor: &str,
    ) -> Result<ReviewStateRecord> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        let entries = self.db.get_revision_entries(&rev.id)?;

        let fingerprint = if let Some(entry) = entries.iter().find(|e| e.rel_path == rel_path) {
            entry.sha256.clone()
        } else {
            // Maybe it's a deleted path compared to baseline or previous revision
            let baseline_sel = project
                .baseline_revision_id
                .as_deref()
                .unwrap_or("prev");
            let diff_res = self.diff(&project.id, Some(baseline_sel), &rev.id, None)?;
            diff_res
                .items
                .into_iter()
                .find(|i| i.rel_path == rel_path)
                .map(|i| i.content_fingerprint)
                .ok_or_else(|| {
                    VaultError::NotFound(format!(
                        "在版本 r{:03} 及其差异中未找到路径: {}",
                        rev.seq_no, rel_path
                    ))
                })?
        };

        self.db.update_review_state(&ReviewUpdateRequest {
            project_id: project.id,
            rel_path: rel_path.to_string(),
            content_fingerprint: fingerprint,
            status,
            human_note,
            consumer_note,
            actor: actor.to_string(),
        })
    }

    pub fn export_files(
        &self,
        project_id: &str,
        revision_selector: &str,
        rel_paths: Option<&[String]>,
        output_dir: &Path,
        flat: bool,
    ) -> Result<ExportResult> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        let entries = self.db.get_revision_entries(&rev.id)?;
        std::fs::create_dir_all(output_dir)?;

        let targets: Vec<String> = match rel_paths {
            Some(list) if !list.is_empty() => list.to_vec(),
            _ => entries.iter().map(|e| e.rel_path.clone()).collect(),
        };

        let mut exported = Vec::new();
        let mut skipped_metadata_only = Vec::new();
        let mut missing = Vec::new();
        let mut used_flat_names: std::collections::HashSet<String> =
            std::collections::HashSet::new();

        for target in targets {
            let norm_target = target.replace('\\', "/");
            match entries.iter().find(|e| e.rel_path == norm_target) {
                None => missing.push(norm_target),
                Some(entry) => {
                    if entry.storage_state == StorageState::MetadataOnly {
                        skipped_metadata_only.push(entry.rel_path.clone());
                        continue;
                    }
                    let dest = if flat {
                        let fname = Path::new(&entry.rel_path)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("asset");
                        let key = fname.to_lowercase();
                        let final_name = if used_flat_names.insert(key) {
                            fname.to_string()
                        } else {
                            let stem = Path::new(fname)
                                .file_stem()
                                .and_then(|s| s.to_str())
                                .unwrap_or(fname);
                            let ext = Path::new(fname).extension().and_then(|s| s.to_str());
                            let mut idx = 1usize;
                            loop {
                                let cand = match ext {
                                    Some(e) if !e.is_empty() => format!("{}__{}.{}", stem, idx, e),
                                    _ => format!("{}__{}", stem, idx),
                                };
                                if used_flat_names.insert(cand.to_lowercase()) {
                                    break cand;
                                }
                                idx += 1;
                            }
                        };
                        output_dir.join(final_name)
                    } else {
                        let mut p = output_dir.to_path_buf();
                        for seg in entry.rel_path.split('/') {
                            p.push(seg);
                        }
                        p
                    };
                    let bytes = export_blob_copy(&self.vault_root, &entry.sha256, &dest)?;
                    exported.push(ExportedFile {
                        rel_path: entry.rel_path.clone(),
                        output_path: dest.to_string_lossy().to_string(),
                        sha256: entry.sha256.clone(),
                        size: bytes,
                    });
                }
            }
        }

        Ok(ExportResult {
            output_dir: output_dir.to_string_lossy().to_string(),
            exported,
            skipped_metadata_only,
            missing,
        })
    }

    pub fn compute_pixel_diff_by_sha(
        &self,
        old_rel_path: &str,
        old_sha256: &str,
        new_rel_path: &str,
        new_sha256: &str,
        threshold: u8,
    ) -> Result<PixelDiffSummary> {
        // Prefer rendered previews when available (e.g., PSD/PSB files, including metadata-only PSDs)
        let (old_p, old_name) = match existing_preview_path(&self.vault_root, old_sha256) {
            Some(p) => {
                let name = if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                    "preview.jpg"
                } else {
                    "preview.png"
                };
                (p, name)
            }
            None => (blob_path(&self.vault_root, old_sha256), old_rel_path),
        };
        let (new_p, new_name) = match existing_preview_path(&self.vault_root, new_sha256) {
            Some(p) => {
                let name = if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                    "preview.jpg"
                } else {
                    "preview.png"
                };
                (p, name)
            }
            None => (blob_path(&self.vault_root, new_sha256), new_rel_path),
        };

        if !old_p.exists() || !new_p.exists() {
            return Err(VaultError::NotFound("对比所需的本地图像或预览实体不存在".into()));
        }
        compute_pixel_diff(old_name, &old_p, new_name, &new_p, threshold)
    }

    pub fn generate_report(
        &self,
        project_id: &str,
        from_selector: Option<&str>,
        to_selector: &str,
        format: &str,
        output_path: &Path,
    ) -> Result<String> {
        let diff = self.diff(project_id, from_selector, to_selector, None)?;
        write_report_file(&self.vault_root, &diff, format, output_path)
    }

    pub fn list_audit_logs(&self, project_id: &str, limit: usize) -> Result<Vec<AuditLogEntry>> {
        let project = self.db.get_project(project_id)?;
        self.db.list_audit_logs(&project.id, limit)
    }

    pub fn storage_stats(&self) -> Result<StorageStats> {
        let (projects, revisions, unique_blobs, refs, logical_bytes) = self.db.storage_counts()?;
        let actual_disk_bytes = dir_size_bytes(&self.vault_root.join("objects"));
        let thumbs_bytes = dir_size_bytes(&self.vault_root.join("thumbs"))
            + dir_size_bytes(&self.vault_root.join("previews"));
        let saved_bytes = logical_bytes.saturating_sub(actual_disk_bytes);
        Ok(StorageStats {
            vault_root: self.vault_root.to_string_lossy().to_string(),
            total_projects: projects,
            total_revisions: revisions,
            total_unique_blobs: unique_blobs,
            total_entry_references: refs,
            actual_disk_bytes,
            logical_bytes,
            saved_bytes,
            thumbs_bytes,
        })
    }

    pub fn blob_file_path(&self, sha256: &str) -> PathBuf {
        blob_path(&self.vault_root, sha256)
    }

    pub fn thumb_file_path(&self, sha256: &str) -> PathBuf {
        thumb_path(&self.vault_root, sha256)
    }

    /// Garbage-collect unreferenced `blobs` rows and orphaned CAS objects / thumbnails / previews / `.tmp` files.
    pub fn run_gc(&mut self, dry_run: bool) -> Result<GcReport> {
        let removed_db_blobs = self.db.prune_unreferenced_db_blobs(dry_run)?;
        let (live_objects, live_cache_keys) = self.db.list_live_blob_keys()?;

        let (obj_rm, obj_tmp, obj_bytes) =
            sweep_orphaned_files(&self.vault_root.join("objects"), &live_objects, false, dry_run)?;
        let (th_rm, th_tmp, th_bytes) =
            sweep_orphaned_files(&self.vault_root.join("thumbs"), &live_cache_keys, true, dry_run)?;
        let (pv_rm, pv_tmp, pv_bytes) =
            sweep_orphaned_files(&self.vault_root.join("previews"), &live_cache_keys, true, dry_run)?;

        if !dry_run {
            let _ = self.db.checkpoint_wal();
        }

        Ok(GcReport {
            dry_run,
            removed_db_blobs,
            removed_object_files: obj_rm,
            removed_thumb_files: th_rm,
            removed_preview_files: pv_rm,
            removed_tmp_files: obj_tmp + th_tmp + pv_tmp,
            freed_bytes: obj_bytes
                .saturating_add(th_bytes)
                .saturating_add(pv_bytes),
        })
    }

    /// Verify CAS object existence, file sizes, and optionally full SHA-256 content hashes.
    pub fn verify_vault(&self, full_hash: bool) -> Result<VaultVerifyReport> {
        let blobs = self.db.list_stored_blobs_for_verify()?;
        let mut missing_files = Vec::new();
        let mut size_mismatches = Vec::new();
        let mut hash_mismatches = Vec::new();

        for (sha, expected_size) in &blobs {
            let p = blob_path(&self.vault_root, sha);
            match std::fs::metadata(&p) {
                Err(_) => missing_files.push(sha.clone()),
                Ok(meta) => {
                    if meta.len() != *expected_size {
                        size_mismatches.push(format!(
                            "{} (expected {} B, actual {} B)",
                            &sha[..sha.len().min(12)],
                            expected_size,
                            meta.len()
                        ));
                    } else if full_hash {
                        match hash_file_sha256(&p) {
                            Ok(actual) if actual == *sha => {}
                            Ok(actual) => hash_mismatches.push(format!(
                                "{} != {}",
                                &sha[..sha.len().min(12)],
                                &actual[..actual.len().min(12)]
                            )),
                            Err(_) => missing_files.push(sha.clone()),
                        }
                    }
                }
            }
        }

        let ok = missing_files.is_empty() && size_mismatches.is_empty() && hash_mismatches.is_empty();
        Ok(VaultVerifyReport {
            checked_blobs: blobs.len(),
            missing_files,
            size_mismatches,
            hash_mismatches,
            ok,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ChangeType;
    use image::{Rgba, RgbaImage};
    use tempfile::tempdir;

    fn write_test_png(path: &Path, w: u32, h: u32, color: [u8; 4]) {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).unwrap();
        }
        let mut img = RgbaImage::new(w, h);
        for px in img.pixels_mut() {
            *px = Rgba(color);
        }
        img.save(path).unwrap();
    }

    #[test]
    fn end_to_end_snapshot_diff_rename_lint_review_and_export() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();
        let export_dir = tempdir().unwrap();

        // Populate initial Chinese-path art assets
        write_test_png(&nas_dir.path().join("大厅/btn_start.png"), 128, 64, [255, 0, 0, 255]);
        write_test_png(&nas_dir.path().join("商店/icon_coin.png"), 63, 64, [255, 220, 0, 255]); // odd width -> lint warning
        std::fs::create_dir_all(nas_dir.path().join("源文件")).unwrap();
        std::fs::write(nas_dir.path().join("源文件/hero.psd"), vec![0u8; 1024]).unwrap(); // large ext -> metadata_only
        std::fs::write(nas_dir.path().join("Thumbs.db"), b"junk").unwrap(); // ignored

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0; // disable wait in fast unit test
        let proj = engine
            .create_project("示例项目-美术", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        // Scan preview r001
        let preview1 = engine.scan_preview(&proj.id, false).unwrap();
        assert!(preview1.has_changes);
        assert_eq!(preview1.added, 3);
        assert_eq!(preview1.metadata_only, 1);

        // Ingest r001 (auto sets baseline)
        let r1 = engine
            .ingest(&proj.id, "manual", "初始版本", &["init".into()], false, false)
            .unwrap()
            .unwrap();
        assert_eq!(r1.seq_no, 1);
        assert!(r1.is_baseline);

        // Review & sync btn_start.png in r001 (simulating Agent)
        let rec = engine
            .set_review_by_path(
                &proj.id,
                "r1",
                "大厅/btn_start.png",
                Some(ReviewStatus::Synced),
                Some("主按钮".into()),
                Some("Assets/UI/Lobby/btn_start.png".into()),
                "agent",
            )
            .unwrap();
        assert_eq!(rec.status, ReviewStatus::Synced);

        // Simulate artist updates on NAS for r002:
        // 1. Modify btn_start.png with changed dimensions (128x64 -> 132x64)
        write_test_png(&nas_dir.path().join("大厅/btn_start.png"), 132, 64, [0, 255, 0, 255]);
        // 2. Rename/Move icon_coin.png -> 通用/icon_gold.png (exact same bytes)
        std::fs::create_dir_all(nas_dir.path().join("通用")).unwrap();
        std::fs::rename(
            nas_dir.path().join("商店/icon_coin.png"),
            nas_dir.path().join("通用/icon_gold.png"),
        )
        .unwrap();
        // 3. Add a brand new sprite
        write_test_png(&nas_dir.path().join("商店/tag_new.png"), 32, 32, [0, 128, 255, 255]);

        let r2 = engine
            .ingest(&proj.id, "manual", "美术二版", &[], true, false)
            .unwrap()
            .unwrap();
        assert_eq!(r2.seq_no, 2);
        assert_eq!(r2.stats.modified, 1);
        assert_eq!(r2.stats.renamed, 1);
        assert_eq!(r2.stats.added, 1);
        assert_eq!(r2.stats.dimension_changed, 1);

        // Diff baseline (r1) -> latest (r2)
        let diff = engine
            .diff(&proj.id, Some("baseline"), "latest", None)
            .unwrap();
        assert_eq!(diff.items.len(), 3);

        let btn = diff.items.iter().find(|i| i.rel_path == "大厅/btn_start.png").unwrap();
        assert_eq!(btn.change_type, ChangeType::Modified);
        assert!(btn.dimension_changed);
        // Content changed -> automatically reset to Pending, while preserving last_consumer_note!
        assert_eq!(btn.review_status, ReviewStatus::Pending);
        assert_eq!(
            btn.last_consumer_note.as_deref(),
            Some("Assets/UI/Lobby/btn_start.png")
        );

        let moved = diff.items.iter().find(|i| i.rel_path == "通用/icon_gold.png").unwrap();
        assert_eq!(moved.change_type, ChangeType::Renamed);
        assert_eq!(moved.old_path.as_deref(), Some("商店/icon_coin.png"));
        assert!(!moved.lint_warnings.is_empty()); // 63x64 odd width lint!

        // Pixel diff test
        let pdiff = engine
            .compute_pixel_diff_by_sha(
                &btn.rel_path,
                btn.old_sha256.as_deref().unwrap(),
                &btn.rel_path,
                btn.new_sha256.as_deref().unwrap(),
                2,
            )
            .unwrap();
        assert_eq!(pdiff.width, 132);
        assert_eq!(pdiff.height, 64);
        assert!(pdiff.changed_pct > 99.0);

        // Export test
        let exp = engine
            .export_files(
                &proj.id,
                "latest",
                Some(&["大厅/btn_start.png".into(), "源文件/hero.psd".into()]),
                export_dir.path(),
                false,
            )
            .unwrap();
        assert_eq!(exp.exported.len(), 1);
        assert_eq!(exp.skipped_metadata_only, vec!["源文件/hero.psd".to_string()]);
        assert!(export_dir.path().join("大厅/btn_start.png").exists());

        // Report generation test (HTML & Markdown)
        let html_out = export_dir.path().join("report.html");
        let md_out = export_dir.path().join("report.md");
        engine
            .generate_report(&proj.id, Some("baseline"), "latest", "html", &html_out)
            .unwrap();
        engine
            .generate_report(&proj.id, Some("baseline"), "latest", "md", &md_out)
            .unwrap();
        let html = std::fs::read_to_string(&html_out).unwrap();
        assert!(html.contains("data:image/png;base64,"));
        assert!(html.contains("大厅/btn_start.png"));
    }

    #[test]
    fn cumulative_net_diff_svg_and_on_demand_metadata_pull() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();
        let export_dir = tempdir().unwrap();

        let svg_v1 = r#"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>"#;
        let svg_v2 = r#"<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="blue"/></svg>"#;
        std::fs::write(nas_dir.path().join("icon.svg"), svg_v1).unwrap();
        std::fs::write(nas_dir.path().join("big_source.psd"), vec![42u8; 2048]).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("累积测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        // r1
        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        // r2: add transient temp_banner.png + modify icon.svg
        write_test_png(&nas_dir.path().join("temp_banner.png"), 100, 50, [10, 20, 30, 255]);
        std::fs::write(nas_dir.path().join("icon.svg"), svg_v2).unwrap();
        engine.ingest(&proj.id, "manual", "r2", &[], true, false).unwrap();

        // r3: delete transient temp_banner.png
        std::fs::remove_file(nas_dir.path().join("temp_banner.png")).unwrap();
        let r3 = engine
            .ingest(&proj.id, "manual", "r3", &[], true, false)
            .unwrap()
            .unwrap();
        assert_eq!(r3.seq_no, 3);

        // Cumulative diff baseline(r1) -> latest(r3): temp_banner cancels out, only icon.svg modified!
        let cum = engine
            .diff(&proj.id, Some("baseline"), "latest", None)
            .unwrap();
        assert_eq!(cum.items.len(), 1);
        assert_eq!(cum.items[0].rel_path, "icon.svg");
        assert_eq!(cum.items[0].change_type, ChangeType::Modified);

        // SVG pixel diff via resvg
        let svg_diff = engine
            .compute_pixel_diff_by_sha(
                "icon.svg",
                cum.items[0].old_sha256.as_deref().unwrap(),
                "icon.svg",
                cum.items[0].new_sha256.as_deref().unwrap(),
                2,
            )
            .unwrap();
        assert_eq!(svg_diff.width, 64);
        assert!(svg_diff.changed_pct > 99.0);

        // On-demand pull metadata-only PSD into CAS
        let pulled_sha = engine
            .pull_metadata_blob(&proj.id, "latest", "big_source.psd")
            .unwrap();
        assert_eq!(pulled_sha.len(), 64);
        let exp = engine
            .export_files(&proj.id, "latest", Some(&["big_source.psd".into()]), export_dir.path(), false)
            .unwrap();
        assert_eq!(exp.exported.len(), 1);
        assert!(export_dir.path().join("big_source.psd").exists());

        // Single-file cross-revision history: icon.svg was added in r1, modified in r2
        let hist = engine.get_asset_history(&proj.id, "icon.svg").unwrap();
        assert_eq!(hist.len(), 2);
        assert_eq!(hist[0].seq_no, 2);
        assert_eq!(hist[0].change_type, ChangeType::Modified);
        assert_eq!(hist[0].prev_seq_no, Some(1));
        assert_eq!(hist[1].seq_no, 1);
        assert_eq!(hist[1].change_type, ChangeType::Added);

        // Deleted transient asset history: added in r2, deleted in r3
        let temp_hist = engine.get_asset_history(&proj.id, "temp_banner.png").unwrap();
        assert_eq!(temp_hist.len(), 2);
        assert_eq!(temp_hist[0].seq_no, 3);
        assert_eq!(temp_hist[0].change_type, ChangeType::Deleted);
        assert_eq!(temp_hist[1].seq_no, 2);
        assert_eq!(temp_hist[1].change_type, ChangeType::Added);

        // Enriched revision entries include review status & consumer note
        engine
            .update_review(&ReviewUpdateRequest {
                project_id: proj.id.clone(),
                rel_path: "icon.svg".into(),
                content_fingerprint: cum.items[0].content_fingerprint.clone(),
                status: Some(ReviewStatus::Synced),
                human_note: Some("确认可用".into()),
                consumer_note: Some("Assets/UI/icon.svg".into()),
                actor: "human".into(),
            })
            .unwrap();
        let enriched = engine.get_revision_entries(&proj.id, "latest").unwrap();
        let icon_entry = enriched.iter().find(|e| e.rel_path == "icon.svg").unwrap();
        assert_eq!(icon_entry.review_status, Some(ReviewStatus::Synced));
        assert_eq!(icon_entry.human_note, "确认可用");
        assert_eq!(icon_entry.consumer_note, "Assets/UI/icon.svg");
    }

    #[test]
    fn phase1_flat_export_disambiguation_and_metadata_pull_integrity() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();
        let export_dir = tempdir().unwrap();

        // Two distinct folders with identical basename for flat export conflict test
        write_test_png(&nas_dir.path().join("大厅/bg.png"), 64, 64, [255, 0, 0, 255]);
        write_test_png(&nas_dir.path().join("商店/bg.png"), 64, 64, [0, 0, 255, 255]);
        // Two metadata-only PSDs with identical bytes
        std::fs::write(nas_dir.path().join("a.psd"), vec![7u8; 2048]).unwrap();
        std::fs::write(nas_dir.path().join("b.psd"), vec![7u8; 2048]).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("完整性测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        // 1. Flat export must disambiguate duplicate basenames instead of overwriting
        let exp = engine
            .export_files(
                &proj.id,
                "r1",
                Some(&["大厅/bg.png".into(), "商店/bg.png".into()]),
                export_dir.path(),
                true,
            )
            .unwrap();
        assert_eq!(exp.exported.len(), 2);
        assert_ne!(exp.exported[0].output_path, exp.exported[1].output_path);
        assert!(std::path::Path::new(&exp.exported[0].output_path).exists());
        assert!(std::path::Path::new(&exp.exported[1].output_path).exists());

        // 2. Metadata-only fingerprints must be distinct across paths (no collision in blobs PK)
        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();
        let a_psd = entries.iter().find(|e| e.rel_path == "a.psd").unwrap();
        let b_psd = entries.iter().find(|e| e.rel_path == "b.psd").unwrap();
        assert_ne!(a_psd.sha256, b_psd.sha256);

        // Attach a review to a.psd while it is metadata_only
        engine
            .update_review(&ReviewUpdateRequest {
                project_id: proj.id.clone(),
                rel_path: "a.psd".into(),
                content_fingerprint: a_psd.sha256.clone(),
                status: Some(ReviewStatus::Approved),
                human_note: Some("源文件已确认".into()),
                consumer_note: None,
                actor: "human".into(),
            })
            .unwrap();

        // 3. Pulling matching a.psd succeeds and migrates review state to real SHA-256
        let real_sha = engine.pull_metadata_blob(&proj.id, "r1", "a.psd").unwrap();
        assert_eq!(real_sha.len(), 64);
        let refreshed = engine.get_revision_entries(&proj.id, "r1").unwrap();
        let a_after = refreshed.iter().find(|e| e.rel_path == "a.psd").unwrap();
        assert_eq!(a_after.sha256, real_sha);
        assert_eq!(a_after.review_status, Some(ReviewStatus::Approved));
        assert_eq!(a_after.human_note, "源文件已确认");

        // 4. Modify b.psd on NAS -> pulling into historical r1 must fail without force=true
        std::fs::write(nas_dir.path().join("b.psd"), vec![9u8; 4096]).unwrap();
        let blocked = engine.pull_metadata_blob(&proj.id, "r1", "b.psd");
        assert!(blocked.is_err());
        let forced = engine.pull_metadata_blob_with_options(&proj.id, "r1", "b.psd", true);
        assert!(forced.is_ok());
    }

    #[test]
    fn phase2_gc_delete_revision_verify_and_lazy_raw_output() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        write_test_png(&nas_dir.path().join("a.png"), 64, 64, [10, 20, 30, 255]);
        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("GC测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        // r1 (auto baseline) + r2 (modified)
        let r1 = engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap().unwrap();
        write_test_png(&nas_dir.path().join("a.png"), 64, 64, [200, 100, 50, 255]);
        let r2 = engine.ingest(&proj.id, "manual", "r2", &[], true, false).unwrap().unwrap();

        // Verify healthy vault
        let v1 = engine.verify_vault(true).unwrap();
        assert!(v1.ok);
        assert_eq!(v1.checked_blobs, 2);

        // Baseline revision cannot be deleted directly
        assert!(engine.delete_revision(&proj.id, &r1.id).is_err());

        // Delete r2 -> r2's blob becomes orphaned
        engine.delete_revision(&proj.id, &r2.id).unwrap();
        let dry = engine.run_gc(true).unwrap();
        assert_eq!(dry.removed_db_blobs, 1);
        assert_eq!(dry.removed_object_files, 1);
        assert!(dry.freed_bytes > 0);

        let cleaned = engine.run_gc(false).unwrap();
        assert_eq!(cleaned.removed_db_blobs, 1);
        assert_eq!(cleaned.removed_object_files, 1);

        let after = engine.run_gc(true).unwrap();
        assert_eq!(after.removed_db_blobs, 0);
        assert_eq!(after.removed_object_files, 0);
        assert!(engine.verify_vault(true).unwrap().ok);

        // Lazy raw_output retrieval
        let rec = engine
            .record_agent_review(
                &proj.id,
                "a.png",
                "fp1",
                "agy",
                "test-model",
                AgentVerdict::Approve,
                AgentRiskLevel::Low,
                "ok",
                &[],
                "",
                "VERY_LONG_RAW_JSON_OUTPUT",
                None,
                100,
            )
            .unwrap();
        assert!(rec.has_raw_output);
        let raw = engine.get_agent_review_raw_output(rec.id).unwrap();
        assert_eq!(raw, "VERY_LONG_RAW_JSON_OUTPUT");
    }

    #[test]
    fn phase5_multi_format_assets_spine_lint_and_project_ai_config() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        // 1. Write a real TGA image (non-web-native -> must decode & emit PNG preview)
        let tga_img = image::RgbaImage::from_pixel(32, 32, image::Rgba([255, 128, 0, 255]));
        tga_img
            .save_with_format(nas_dir.path().join("fx_glow.tga"), image::ImageFormat::Tga)
            .unwrap();

        // 2. Write a minimal valid 44.1kHz mono 16-bit PCM WAV (4410 samples = 0.1s)
        let mut wav = Vec::new();
        let data_bytes: u32 = 4410 * 2;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // 1 ch
        wav.extend_from_slice(&44100u32.to_le_bytes()); // 44100 Hz
        wav.extend_from_slice(&(44100u32 * 2).to_le_bytes()); // byte rate
        wav.extend_from_slice(&2u16.to_le_bytes()); // block align
        wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        wav.resize(wav.len() + data_bytes as usize, 0);
        std::fs::write(nas_dir.path().join("sfx_click.wav"), wav).unwrap();

        // 3. Write a Spine .atlas referencing hero.png (intentionally missing in r1)
        std::fs::create_dir_all(nas_dir.path().join("spine")).unwrap();
        std::fs::write(
            nas_dir.path().join("spine/hero.atlas"),
            "\nhero.png\nsize: 512,512\nformat: RGBA8888\nfilter: Linear,Linear\n",
        )
        .unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        cfg.ai_custom_prompt = "本项目为二次元卡牌竖屏".into();
        cfg.ai_shared_asset_globs = vec!["**/UI_Shared/**".into()];
        let proj = engine
            .create_project("多格式资产测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        // Verify project AI config merges cleanly on top of global config
        let mut global_ai = AgentReviewConfig::default();
        global_ai.custom_prompt = "全局规范".into();
        let merged = global_ai.merged_with_project(&proj.config);
        assert!(merged.custom_prompt.contains("全局规范"));
        assert!(merged.custom_prompt.contains("二次元卡牌竖屏"));
        assert_eq!(merged.shared_asset_globs, vec!["**/UI_Shared/**".to_string()]);

        // Ingest r1
        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();
        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();

        let tga = entries.iter().find(|e| e.rel_path == "fx_glow.tga").unwrap();
        assert_eq!(tga.asset_kind, crate::models::AssetKind::Image);
        assert_eq!(tga.meta.image.as_ref().unwrap().width, 32);
        assert!(tga.preview_key.is_some());
        assert!(existing_preview_path(vault_dir.path(), tga.preview_key.as_ref().unwrap()).is_some());

        let audio = entries.iter().find(|e| e.rel_path == "sfx_click.wav").unwrap();
        assert_eq!(audio.asset_kind, crate::models::AssetKind::Audio);
        let am = audio.meta.audio.as_ref().unwrap();
        assert_eq!(am.sample_rate, Some(44100));
        assert_eq!(am.channels, Some(1));
        assert!((am.duration_secs.unwrap() - 0.1).abs() < 0.01);

        let atlas = entries.iter().find(|e| e.rel_path == "spine/hero.atlas").unwrap();
        assert_eq!(atlas.asset_kind, crate::models::AssetKind::Spine);
        assert!(atlas
            .lint_warnings
            .iter()
            .any(|w| w.code == "SPINE_MISSING_TEXTURE"));

        // Add spine/hero.png in r2 -> missing texture warning clears automatically
        write_test_png(&nas_dir.path().join("spine/hero.png"), 64, 64, [20, 200, 120, 255]);
        engine.ingest(&proj.id, "manual", "r2", &[], true, false).unwrap();
        let entries_r2 = engine.get_revision_entries(&proj.id, "r2").unwrap();
        let atlas_r2 = entries_r2
            .iter()
            .find(|e| e.rel_path == "spine/hero.atlas")
            .unwrap();
        assert!(!atlas_r2
            .lint_warnings
            .iter()
            .any(|w| w.code == "SPINE_MISSING_TEXTURE"));
    }

    #[test]
    fn phase6_scan_progress_cancellation_and_stability_settle() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        write_test_png(&nas_dir.path().join("u1.png"), 32, 32, [255, 0, 0, 255]);
        write_test_png(&nas_dir.path().join("u2.png"), 32, 32, [0, 255, 0, 255]);

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        // Keep stability window enabled (>0) to verify clock-skew-safe settle pass still accepts stable files
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 5;
        let proj = engine
            .create_project("扫描进度测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        // 1. Pre-cancelled scan must abort immediately
        let cancel_flag = AtomicBool::new(true);
        let cancelled_res =
            engine.scan_preview_with_hooks(&proj.id, false, Some(&cancel_flag), None);
        assert!(cancelled_res.is_err());

        // 2. Non-cancelled scan emits progress events and accepts freshly written stable files after settle pass
        let active_flag = AtomicBool::new(false);
        let phases = std::sync::Mutex::new(Vec::<String>::new());
        let on_prog = |ev: ScanProgressEvent| {
            phases.lock().unwrap().push(ev.phase);
        };
        let preview = engine
            .scan_preview_with_hooks(&proj.id, false, Some(&active_flag), Some(&on_prog))
            .unwrap();
        assert_eq!(preview.scanned_files, 2);
        assert_eq!(preview.added, 2);
        let seen = phases.lock().unwrap().clone();
        assert!(seen.iter().any(|p| p == "walking"));
        assert!(seen.iter().any(|p| p == "settling"));
        assert!(seen.iter().any(|p| p == "hashing"));

        // 3. Ingest with hooks emits storing & committing phases and succeeds
        let ingest_phases = std::sync::Mutex::new(Vec::<String>::new());
        let on_ingest = |ev: ScanProgressEvent| {
            ingest_phases.lock().unwrap().push(ev.phase);
        };
        let rev = engine
            .ingest_with_hooks(
                &proj.id,
                "manual",
                "r1",
                &[],
                false,
                false,
                Some(&active_flag),
                Some(&on_ingest),
            )
            .unwrap();
        assert!(rev.is_some());
        let iph = ingest_phases.lock().unwrap().clone();
        assert!(iph.iter().any(|p| p == "storing"));
        assert!(iph.iter().any(|p| p == "committing"));
    }
}
