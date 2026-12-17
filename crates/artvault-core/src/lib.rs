pub mod agent_review;
pub mod analytics;
pub mod config;
pub mod db;
pub mod diff;
pub mod error;
pub mod export_pipeline;
pub mod handler;
pub mod lint;
pub mod models;
pub mod ocr;
pub mod psd_handler;
pub mod report;
pub mod review_export;
pub mod review_precheck;
pub mod scanner;
pub mod storage;
pub mod webhook;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use crate::db::Database;
use crate::diff::{
    compute_pixel_diff, compute_raw_diff, content_fingerprint_for_pair, enrich_diff_items,
};
use crate::error::{Result, VaultError};
use crate::lint::{CompiledLintRules, PathIgnoreMatcher};
use crate::models::{
    AgentReviewConfig, AgentReviewRecord, AgentRiskLevel, AgentToolKind, AgentVerdict,
    AssetAnnotation, AuditLogEntry, CreateAnnotationRequest, DiffResult, ExportProcessOptions,
    ExportResult, GcReport, GovernanceReport, PixelDiffSummary, Project, ProjectConfig,
    ProjectOverviewItem, ProjectProfileBundle, ProjectTagCount, ReviewProgress, ReviewStateRecord,
    ReviewStatus, ReviewUpdateRequest, Revision, RevisionEntry, RevisionRef, ScanPreviewResult,
    ScanProgressEvent, SourceCheckResult, StorageStats, SyncResult, VaultVerifyReport,
    VisualFeatureBackfillResult,
};
use crate::report::write_report_file_with_options;
use crate::scanner::{
    dry_run_scan, dry_run_scan_with_hooks, ingest_snapshot, ingest_snapshot_with_hooks,
    pull_metadata_only_entry_checked, refresh_psd_previews_for_revision,
};
use crate::storage::{
    blob_path, check_source_accessible, dir_size_bytes, ensure_vault_dirs, existing_preview_path,
    hash_file_sha256, sweep_orphaned_files, thumb_path,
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

        // Fast O(R * delta) path: aggregate review progress & change stats from cached deltas,
        // dynamically excluding paths matched by current project ignore rules.
        let review_map = self.db.get_review_states_map(&project.id)?;
        let deltas_map = self.db.get_project_revision_deltas(&project.id)?;
        let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);
        let ignore_matcher = PathIgnoreMatcher::new(&project.config.ignore_globs);

        for rev in &mut revs {
            if let Some(deltas) = deltas_map.get(&rev.id) {
                let mut progress = ReviewProgress::default();
                let mut dim_changed = 0usize;
                let mut added = 0usize;
                let mut modified = 0usize;
                let mut deleted = 0usize;
                let mut renamed = 0usize;
                for (rel_path, change_type, fp, raw_dim_chg) in deltas {
                    if ignore_matcher.is_ignored(rel_path) {
                        continue;
                    }
                    match change_type.as_str() {
                        "added" => added += 1,
                        "modified" => modified += 1,
                        "deleted" => deleted += 1,
                        "renamed" => renamed += 1,
                        _ => {}
                    }
                    progress.total += 1;
                    let status = review_map
                        .get(&(rel_path.clone(), fp.clone()))
                        .map(|r| r.status)
                        .unwrap_or(ReviewStatus::Pending);
                    match status {
                        ReviewStatus::Pending => progress.pending += 1,
                        ReviewStatus::Approved => progress.approved += 1,
                        ReviewStatus::Rejected => progress.rejected += 1,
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
                rev.stats.added = added;
                rev.stats.modified = modified;
                rev.stats.deleted = deleted;
                rev.stats.renamed = renamed;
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
        self.get_revision_entries_with_options(project_id, revision_selector, false)
    }

    pub fn get_revision_entries_with_options(
        &self,
        project_id: &str,
        revision_selector: &str,
        include_ignored: bool,
    ) -> Result<Vec<RevisionEntry>> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        let mut entries = self.db.get_revision_entries(&rev.id)?;
        let ignore_matcher = PathIgnoreMatcher::new(&project.config.ignore_globs);
        if include_ignored {
            for e in &mut entries {
                e.ignored_by_rule = ignore_matcher.is_ignored(&e.rel_path);
            }
        } else if !ignore_matcher.is_empty() {
            entries.retain(|e| !ignore_matcher.is_ignored(&e.rel_path));
        }

        let review_map = self.db.get_review_states_map(&project.id)?;
        let last_synced_notes = self.db.get_last_synced_notes_map(&project.id)?;
        let agent_reviews = self.db.get_latest_agent_reviews_map(&project.id)?;
        let tags_map = self.db.get_project_asset_tags_map(&project.id)?;
        // Evaluate lint rules dynamically & attach review / sync / agent metadata
        let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);
        let path_set_lower: std::collections::HashSet<String> = entries
            .iter()
            .filter(|e| !e.ignored_by_rule)
            .map(|e| e.rel_path.to_lowercase())
            .collect();
        for e in &mut entries {
            if e.ignored_by_rule {
                e.lint_warnings = Vec::new();
            } else {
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
            }
            let key = (e.rel_path.clone(), e.sha256.clone());
            if let Some(rs) = review_map.get(&key) {
                e.review_status = Some(rs.status);
                e.human_note = rs.human_note.clone();
                e.consumer_note = rs.consumer_note.clone();
            }
            e.last_consumer_note = last_synced_notes.get(&e.rel_path).cloned();
            e.agent_review = agent_reviews.get(&key).cloned();
            if let Some(t) = tags_map.get(&e.rel_path) {
                e.tags = t.clone();
            }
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
        let ignore_matcher = PathIgnoreMatcher::new(&project.config.ignore_globs);
        let to_rev = self.db.resolve_revision(&project.id, to_selector)?;
        let mut to_entries = self.db.get_revision_entries(&to_rev.id)?;
        if !ignore_matcher.is_empty() {
            to_entries.retain(|e| !ignore_matcher.is_ignored(&e.rel_path));
        }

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

        let mut from_entries = match &from_rev {
            Some(fr) => self.db.get_revision_entries(&fr.id)?,
            None => Vec::new(),
        };
        if !ignore_matcher.is_empty() {
            from_entries.retain(|e| !ignore_matcher.is_ignored(&e.rel_path));
        }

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

        // Attach current-version canvas annotations so both UI & `artvault-cli diff --json` see rework pins
        let ann_map = self.db.list_project_annotations_map(&project.id)?;
        for it in &mut items {
            if let Some(anns) = ann_map.get(&(it.rel_path.clone(), it.content_fingerprint.clone())) {
                it.annotations = anns.clone();
            }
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
        raw_output: &str,
        execution_log: &str,
        issues: &[crate::models::DirectoryReviewIssue],
        export_dir: &str,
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
            raw_output,
            execution_log,
            issues,
            export_dir,
        )
    }

    pub fn get_directory_agent_review(
        &self,
        review_id: i64,
    ) -> Result<crate::models::DirectoryAgentReviewRecord> {
        self.db.get_directory_agent_review(review_id)
    }

    pub fn update_directory_agent_review_export(
        &self,
        review_id: i64,
        issues: &[crate::models::DirectoryReviewIssue],
        export_dir: &str,
        art_feedback: &str,
    ) -> Result<crate::models::DirectoryAgentReviewRecord> {
        self.db
            .update_directory_agent_review_export(review_id, issues, export_dir, art_feedback)
    }

    pub fn get_directory_agent_review_log(
        &self,
        review_id: i64,
    ) -> Result<crate::models::DirectoryReviewLog> {
        self.db.get_directory_agent_review_log(review_id)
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
        self.run_agent_review_single_with_stream(
            project_id,
            from_selector,
            to_selector,
            rel_path,
            cfg,
            override_tool,
            override_model,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn run_agent_review_single_with_stream(
        &self,
        project_id: &str,
        from_selector: Option<&str>,
        to_selector: &str,
        rel_path: &str,
        cfg: &AgentReviewConfig,
        override_tool: Option<AgentToolKind>,
        override_model: Option<&str>,
        cancel: Option<&AtomicBool>,
        on_stream: Option<crate::agent_review::AgentStreamCallback<'_>>,
    ) -> Result<AgentReviewRecord> {
        let project = self.db.get_project(project_id)?;
        let effective_cfg = cfg.merged_with_project(&project.config);
        let diff = self.diff(project_id, from_selector, to_selector, None)?;
        let item = diff
            .items
            .iter()
            .find(|i| i.rel_path == rel_path)
            .ok_or_else(|| VaultError::NotFound(format!("未在差异列表中找到文件: {}", rel_path)))?;
        crate::agent_review::run_agent_review_for_item_with_stream(
            self,
            &diff.project_id,
            &diff.project_name,
            item,
            &effective_cfg,
            override_tool,
            override_model,
            cancel,
            on_stream,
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

    pub fn resolve_revision(&self, project_id: &str, selector: &str) -> Result<Revision> {
        let project = self.db.get_project(project_id)?;
        self.db.resolve_revision(&project.id, selector)
    }

    pub fn export_files(
        &self,
        project_id: &str,
        revision_selector: &str,
        rel_paths: Option<&[String]>,
        output_dir: &Path,
        flat: bool,
    ) -> Result<ExportResult> {
        self.export_files_with_options(
            project_id,
            revision_selector,
            rel_paths,
            output_dir,
            flat,
            &ExportProcessOptions::default(),
        )
    }

    pub fn export_files_with_options(
        &self,
        project_id: &str,
        revision_selector: &str,
        rel_paths: Option<&[String]>,
        output_dir: &Path,
        flat: bool,
        opts: &ExportProcessOptions,
    ) -> Result<ExportResult> {
        crate::export_pipeline::export_files_processed(
            self,
            project_id,
            revision_selector,
            rel_paths,
            output_dir,
            flat,
            opts,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn sync_to_target_project(
        &mut self,
        project_id: &str,
        from_selector: Option<&str>,
        revision_selector: &str,
        rel_paths: Option<&[String]>,
        status_filter: Option<ReviewStatus>,
        target_root_override: Option<&Path>,
        opts: &ExportProcessOptions,
        dry_run: bool,
    ) -> Result<SyncResult> {
        crate::export_pipeline::sync_to_target_project(
            self,
            project_id,
            from_selector,
            revision_selector,
            rel_paths,
            status_filter,
            target_root_override,
            opts,
            dry_run,
        )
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
        self.generate_report_with_options(project_id, from_selector, to_selector, format, output_path, false)
    }

    pub fn generate_report_with_options(
        &self,
        project_id: &str,
        from_selector: Option<&str>,
        to_selector: &str,
        format: &str,
        output_path: &Path,
        only_rejected: bool,
    ) -> Result<String> {
        let filter = if only_rejected {
            Some(ReviewStatus::Rejected)
        } else {
            None
        };
        let diff = self.diff(project_id, from_selector, to_selector, filter)?;
        let annotations = self.db.list_project_annotations_map(&diff.project_id)?;
        write_report_file_with_options(
            &self.vault_root,
            &diff,
            &annotations,
            format,
            output_path,
            only_rejected,
        )
    }

    pub fn list_annotations(
        &self,
        project_id: &str,
        rel_path: &str,
    ) -> Result<Vec<AssetAnnotation>> {
        let project = self.db.get_project(project_id)?;
        self.db.list_annotations(&project.id, rel_path)
    }

    pub fn add_annotation(&self, req: &CreateAnnotationRequest) -> Result<AssetAnnotation> {
        let project = self.db.get_project(&req.project_id)?;
        let mut norm = req.clone();
        norm.project_id = project.id;
        self.db.insert_annotation(&norm)
    }

    /// Convenience helper for CLI / external Agent Skill: resolves `content_fingerprint` automatically.
    #[allow(clippy::too_many_arguments)]
    pub fn add_annotation_by_path(
        &self,
        project_id: &str,
        revision_selector: &str,
        rel_path: &str,
        kind: &str,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        comment: &str,
        author: &str,
    ) -> Result<AssetAnnotation> {
        let project = self.db.get_project(project_id)?;
        let rev = self.db.resolve_revision(&project.id, revision_selector)?;
        let entries = self.db.get_revision_entries(&rev.id)?;
        let norm_rel = rel_path.replace('\\', "/");
        let fp = if let Some(entry) = entries.iter().find(|e| e.rel_path == norm_rel) {
            entry.sha256.clone()
        } else {
            let baseline_sel = project.baseline_revision_id.as_deref().unwrap_or("prev");
            let diff_res = self.diff(&project.id, Some(baseline_sel), &rev.id, None)?;
            diff_res
                .items
                .into_iter()
                .find(|i| i.rel_path == norm_rel)
                .map(|i| i.content_fingerprint)
                .ok_or_else(|| {
                    VaultError::NotFound(format!(
                        "在版本 r{:03} 及其差异中未找到路径: {}",
                        rev.seq_no, norm_rel
                    ))
                })?
        };
        self.db.insert_annotation(&CreateAnnotationRequest {
            project_id: project.id,
            rel_path: norm_rel,
            content_fingerprint: fp,
            kind: kind.to_string(),
            x,
            y,
            w,
            h,
            comment: comment.to_string(),
            author: author.to_string(),
        })
    }

    pub fn update_annotation(
        &self,
        id: i64,
        comment: Option<&str>,
        resolved: Option<bool>,
    ) -> Result<()> {
        self.db.update_annotation(id, comment, resolved)
    }

    pub fn delete_annotation(&self, id: i64) -> Result<()> {
        self.db.delete_annotation(id)
    }

    pub fn set_asset_tags(
        &self,
        project_id: &str,
        rel_path: &str,
        tags: &[String],
        source: &str,
    ) -> Result<Vec<String>> {
        let project = self.db.get_project(project_id)?;
        self.db.set_asset_tags(&project.id, rel_path, tags, source)
    }

    pub fn batch_add_asset_tag(
        &self,
        project_id: &str,
        rel_paths: &[String],
        tag: &str,
        source: &str,
    ) -> Result<usize> {
        let project = self.db.get_project(project_id)?;
        self.db
            .batch_add_asset_tag(&project.id, rel_paths, tag, source)
    }

    pub fn list_project_tags(&self, project_id: &str) -> Result<Vec<ProjectTagCount>> {
        let project = self.db.get_project(project_id)?;
        self.db.list_project_tags(&project.id)
    }

    /// Export a sanitized, machine-independent project norm bundle (`.artvault-profile.json`).
    pub fn export_project_profile(&self, project_id: &str) -> Result<ProjectProfileBundle> {
        let project = self.db.get_project(project_id)?;
        let c = project.config;
        Ok(ProjectProfileBundle {
            schema_version: 1,
            exported_at: chrono::Utc::now().timestamp_millis(),
            source_project_name: project.name,
            include_globs: c.include_globs,
            ignore_globs: c.ignore_globs,
            large_file_threshold_mb: c.large_file_threshold_mb,
            large_file_policy: c.large_file_policy,
            large_file_extensions: c.large_file_extensions,
            large_ext_policy: c.large_ext_policy,
            lint_rules: c.lint_rules,
            review_standard: {
                let mut rs = c.review_standard;
                rs.report_output_dir.clear();
                rs
            },
            ai_custom_prompt: c.ai_custom_prompt,
            ai_shared_asset_globs: c.ai_shared_asset_globs,
            sync_mappings: c.sync_mappings,
            default_export_options: c.default_export_options,
        })
    }

    /// Import a shared project rule bundle onto an existing project without overwriting local paths or webhook secrets.
    pub fn apply_project_profile(
        &self,
        project_id: &str,
        bundle: &ProjectProfileBundle,
    ) -> Result<Project> {
        let project = self.db.get_project(project_id)?;
        let mut cfg = project.config.clone();
        cfg.include_globs = bundle.include_globs.clone();
        cfg.ignore_globs = bundle.ignore_globs.clone();
        cfg.large_file_threshold_mb = bundle.large_file_threshold_mb;
        cfg.large_file_policy = bundle.large_file_policy;
        cfg.large_file_extensions = bundle.large_file_extensions.clone();
        cfg.large_ext_policy = bundle.large_ext_policy;
        cfg.lint_rules = bundle.lint_rules.clone();
        let prev_output_dir = cfg.review_standard.report_output_dir.clone();
        cfg.review_standard = bundle.review_standard.clone();
        cfg.review_standard.report_output_dir = prev_output_dir;
        cfg.ai_custom_prompt = bundle.ai_custom_prompt.clone();
        cfg.ai_shared_asset_globs = bundle.ai_shared_asset_globs.clone();
        cfg.sync_mappings = bundle.sync_mappings.clone();
        cfg.default_export_options = bundle.default_export_options.clone();
        self.db
            .update_project(&project.id, &project.name, &project.source_path, &cfg)
    }

    /// Aggregate multi-project dashboard metrics across all projects in the vault.
    pub fn get_workspace_overview(&self) -> Result<Vec<ProjectOverviewItem>> {
        let projects = self.db.list_projects()?;
        let mut out = Vec::with_capacity(projects.len());
        for p in projects {
            let revs = self.db.list_revisions(&p.id)?;
            let latest = revs.first();
            let review_progress = if latest.is_some() {
                let from_sel = if revs.len() <= 1 {
                    None
                } else if p.baseline_revision_id.is_some() {
                    Some("baseline")
                } else {
                    Some("prev")
                };
                self.diff(&p.id, from_sel, "latest", None)
                    .map(|d| d.stats.review_progress)
                    .unwrap_or_default()
            } else {
                ReviewProgress::default()
            };

            let (latest_total_files, latest_total_bytes, latest_lint_warnings) =
                if let Some(lat) = latest {
                    match self.get_revision_entries(&p.id, &lat.id) {
                        Ok(entries) => {
                            let bytes = entries
                                .iter()
                                .fold(0u64, |acc, e| acc.saturating_add(e.size));
                            let warns = entries
                                .iter()
                                .filter(|e| !e.lint_warnings.is_empty())
                                .count();
                            (entries.len(), bytes, warns)
                        }
                        Err(_) => (
                            lat.stats.total_files,
                            lat.stats.total_bytes,
                            lat.stats.lint_warnings,
                        ),
                    }
                } else {
                    (0, 0, 0)
                };

            out.push(ProjectOverviewItem {
                project_id: p.id,
                project_name: p.name,
                source_path: p.source_path,
                scan_trigger_mode: p.config.scan_trigger_mode,
                revision_count: p.revision_count,
                baseline_seq: p.baseline_seq,
                latest_seq: p.latest_seq,
                latest_created_at: latest.map(|r| r.created_at),
                latest_total_files,
                latest_total_bytes,
                latest_lint_warnings,
                review_progress,
                webhook_enabled: p.config.webhook.enabled && !p.config.webhook.url.trim().is_empty(),
                has_sync_target: !p.config.target_project_root.trim().is_empty(),
            });
        }
        Ok(out)
    }

    /// Push a concise summary of the current Diff funnel to the project's configured chat Webhook.
    pub fn send_diff_summary_webhook(
        &self,
        project_id: &str,
        from_selector: Option<&str>,
        to_selector: &str,
    ) -> Result<String> {
        let project = self.db.get_project(project_id)?;
        if !project.config.webhook.enabled || project.config.webhook.url.trim().is_empty() {
            return Err(VaultError::InvalidArgument(
                "当前项目尚未启用群通知 Webhook，请先在「项目配置 → 群通知 Webhook」中填写地址并启用".into(),
            ));
        }
        let diff = self.diff(&project.id, from_selector, to_selector, None)?;
        let from_lbl = diff
            .from_revision
            .as_ref()
            .map(|r| format!("r{:03}", r.seq_no))
            .unwrap_or_else(|| "empty".into());
        let to_lbl = format!("r{:03}", diff.to_revision.seq_no);
        let rp = &diff.stats.review_progress;
        let title = format!(
            "ArtVault 变更摘要 · {} ({} → {})",
            project.name, from_lbl, to_lbl
        );
        let mut lines = vec![
            format!(
                "• 变更总览：共 {} 项（新增 {} / 修改 {} / 重命名 {} / 删除 {}）",
                diff.stats.total,
                diff.stats.added,
                diff.stats.modified,
                diff.stats.renamed,
                diff.stats.deleted
            ),
            format!(
                "• 审核漏斗：待审 {} · 打回返修 {} · 已放行 {} · 已同步 {} · 忽略 {}",
                rp.pending, rp.rejected, rp.approved, rp.synced, rp.ignored
            ),
        ];
        if diff.stats.dimension_changed > 0 || diff.stats.with_lint_warnings > 0 {
            lines.push(format!(
                "• 风险提示：尺寸变动 {} 项 · 静态体检告警 {} 项",
                diff.stats.dimension_changed, diff.stats.with_lint_warnings
            ));
        }
        let rejected_sample: Vec<String> = diff
            .items
            .iter()
            .filter(|i| i.review_status == ReviewStatus::Rejected)
            .take(5)
            .map(|i| i.rel_path.clone())
            .collect();
        if !rejected_sample.is_empty() {
            lines.push(format!("• 待返修示例：{}", rejected_sample.join(", ")));
        }
        crate::webhook::send_webhook_message(&project.config.webhook, &title, &lines)
    }

    pub fn get_governance_report(
        &self,
        project_id: &str,
        revision_selector: &str,
        similarity_max_distance: u32,
    ) -> Result<GovernanceReport> {
        crate::analytics::analyze_governance(self, project_id, revision_selector, similarity_max_distance)
    }

    pub fn get_governance_report_with_options(
        &self,
        project_id: &str,
        revision_selector: &str,
        options: crate::analytics::SimilarityOptions,
    ) -> Result<GovernanceReport> {
        crate::analytics::analyze_governance_with_options(self, project_id, revision_selector, options)
    }

    pub fn backfill_visual_features(
        &self,
        project_id: &str,
        revision_selector: &str,
    ) -> Result<VisualFeatureBackfillResult> {
        crate::analytics::backfill_visual_features(self, project_id, revision_selector)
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

    pub fn get_ocr_cache(
        &self,
        sha256: &str,
        engine_key: &str,
    ) -> Result<Option<crate::models::OcrImageResult>> {
        self.db.get_ocr_cache(sha256, engine_key)
    }

    pub fn save_ocr_cache(&self, result: &crate::models::OcrImageResult) -> Result<()> {
        self.db.save_ocr_cache(result)
    }

    pub fn count_ocr_cache(&self) -> Result<u64> {
        self.db.count_ocr_cache()
    }

    pub fn clear_ocr_cache(&self) -> Result<usize> {
        self.db.clear_ocr_cache()
    }

    /// Run (or fetch cached) PP-OCRv5 recognition for an asset in a given project revision.
    pub fn ocr_asset(
        &self,
        project_id_or_name: &str,
        revision_selector: &str,
        rel_path: &str,
        cfg: &crate::models::OcrConfig,
        force_refresh: bool,
    ) -> Result<crate::models::OcrImageResult> {
        let project = self.get_project(project_id_or_name)?;
        let entries = self.get_revision_entries(&project.id, revision_selector)?;
        let norm = rel_path.replace('\\', "/");
        let entry = entries
            .iter()
            .find(|e| e.rel_path == norm)
            .ok_or_else(|| {
                VaultError::NotFound(format!(
                    "在项目 `{}` 的快照 `{}` 中未找到资源 `{}`",
                    project.name, revision_selector, norm
                ))
            })?;
        crate::ocr::ocr_revision_entry_cached(self, entry, cfg, force_refresh)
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

    #[test]
    fn v2_phase1_rejected_status_annotations_and_rework_report() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();
        let report_dir = tempdir().unwrap();

        write_test_png(&nas_dir.path().join("btn_ok.png"), 64, 32, [255, 64, 64, 255]);
        write_test_png(&nas_dir.path().join("btn_cancel.png"), 64, 32, [64, 64, 255, 255]);

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("返修测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();
        let diff = engine.diff(&proj.id, None, "r1", None).unwrap();
        let ok_item = diff.items.iter().find(|i| i.rel_path == "btn_ok.png").unwrap();

        // Mark btn_ok.png as rejected and drop 2 visual annotations
        engine
            .update_review(&ReviewUpdateRequest {
                project_id: proj.id.clone(),
                rel_path: "btn_ok.png".into(),
                content_fingerprint: ok_item.content_fingerprint.clone(),
                status: Some(ReviewStatus::Rejected),
                human_note: Some("圆角描边被切".into()),
                consumer_note: None,
                actor: "human".into(),
            })
            .unwrap();

        let a1 = engine
            .add_annotation(&CreateAnnotationRequest {
                project_id: proj.id.clone(),
                rel_path: "btn_ok.png".into(),
                content_fingerprint: ok_item.content_fingerprint.clone(),
                kind: "pin".into(),
                x: 0.92,
                y: 0.12,
                w: 0.0,
                h: 0.0,
                comment: "右上角描边裁切 2px".into(),
                author: "human".into(),
            })
            .unwrap();
        let a2 = engine
            .add_annotation(&CreateAnnotationRequest {
                project_id: proj.id.clone(),
                rel_path: "btn_ok.png".into(),
                content_fingerprint: ok_item.content_fingerprint.clone(),
                kind: "rect".into(),
                x: 0.1,
                y: 0.2,
                w: 0.3,
                h: 0.4,
                comment: "文字阴影过重".into(),
                author: "human".into(),
            })
            .unwrap();
        assert_eq!(a1.seq_no, 1);
        assert_eq!(a2.seq_no, 2);

        // Toggle resolved & verify persistence
        engine.update_annotation(a2.id, None, Some(true)).unwrap();
        let anns = engine.list_annotations(&proj.id, "btn_ok.png").unwrap();
        assert_eq!(anns.len(), 2);
        assert!(!anns[0].resolved);
        assert!(anns[1].resolved);

        // Diff progress tracks rejected separately from pending
        let diff_after = engine.diff(&proj.id, None, "r1", None).unwrap();
        assert_eq!(diff_after.stats.review_progress.rejected, 1);
        assert_eq!(diff_after.stats.review_progress.pending, 1);

        // Rework report includes only rejected items + numbered annotations
        let md_path = report_dir.path().join("rework.md");
        engine
            .generate_report_with_options(&proj.id, None, "r1", "md", &md_path, true)
            .unwrap();
        let md = std::fs::read_to_string(&md_path).unwrap();
        assert!(md.contains("返修工单"));
        assert!(md.contains("btn_ok.png"));
        assert!(!md.contains("btn_cancel.png"));
        assert!(md.contains("右上角描边裁切 2px"));

        // Cleanup deletion works
        engine.delete_annotation(a1.id).unwrap();
        assert_eq!(engine.list_annotations(&proj.id, "btn_ok.png").unwrap().len(), 1);
    }

    #[test]
    fn v2_phase2_spine_json_and_atlas_region_inspection() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        std::fs::write(
            nas_dir.path().join("boss.atlas"),
            "boss.png\nsize: 1024,1024\nformat: RGBA8888\nhead\n  rotate: false\n  xy: 2, 2\nbody\n  rotate: false\n  xy: 100, 2\n",
        )
        .unwrap();
        std::fs::write(
            nas_dir.path().join("boss.json"),
            r#"{"skeleton":{"spine":"4.1.24"},"bones":[{"name":"root"},{"name":"head"}],"slots":[{"name":"head_slot"}],"skins":[{"name":"default"},{"name":"gold"}],"animations":{"idle":{},"attack":{}}}"#,
        )
        .unwrap();
        std::fs::write(
            nas_dir.path().join("config.json"),
            r#"{"version":1,"items":[1,2,3]}"#,
        )
        .unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("Spine详解测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();
        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();

        let atlas = entries.iter().find(|e| e.rel_path == "boss.atlas").unwrap();
        assert_eq!(atlas.meta.spine.as_ref().unwrap().region_count, 2);

        let skel = entries.iter().find(|e| e.rel_path == "boss.json").unwrap();
        assert_eq!(skel.asset_kind, crate::models::AssetKind::Spine);
        let sm = skel.meta.spine.as_ref().unwrap();
        assert_eq!(sm.spine_version.as_deref(), Some("4.1.24"));
        assert_eq!(sm.bone_count, 2);
        assert_eq!(sm.slot_count, 1);
        assert_eq!(sm.skin_names, vec!["default", "gold"]);
        assert_eq!(sm.animation_names, vec!["attack", "idle"]);

        // Non-Spine JSON stays Generic
        let plain = entries.iter().find(|e| e.rel_path == "config.json").unwrap();
        assert_eq!(plain.asset_kind, crate::models::AssetKind::Generic);
    }

    #[test]
    fn v2_phase3_export_trim_align4_and_unity_meta_sync() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();
        let unity_dir = tempdir().unwrap();

        // Create a 10x10 RGBA PNG with a 3x3 opaque center (3..6, 3..6)
        let ui_dir = nas_dir.path().join("UI").join("Buttons");
        std::fs::create_dir_all(&ui_dir).unwrap();
        let mut img = image::RgbaImage::from_pixel(10, 10, image::Rgba([0, 0, 0, 0]));
        for y in 3..6 {
            for x in 3..6 {
                img.put_pixel(x, y, image::Rgba([255, 80, 40, 255]));
            }
        }
        img.save(ui_dir.join("btn_ok.png")).unwrap();

        // Pre-populate existing Unity target file + .meta with known GUID and spriteBorder
        let unity_target_dir = unity_dir.path().join("Assets").join("Art").join("Buttons");
        std::fs::create_dir_all(&unity_target_dir).unwrap();
        let unity_png = unity_target_dir.join("btn_ok.png");
        let unity_meta = unity_target_dir.join("btn_ok.png.meta");
        std::fs::write(&unity_png, b"old-unity-texture").unwrap();
        std::fs::write(
            &unity_meta,
            "fileFormatVersion: 2\nguid: deadbeef1234567890abcdef12345678\nTextureImporter:\n  spriteMode: 1\n  spriteBorder: {x: 0, y: 0, z: 0, w: 0}\n  userData: keep-me\n",
        )
        .unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        cfg.target_project_root = unity_dir.path().to_string_lossy().to_string();
        cfg.sync_mappings = vec![crate::models::SyncPathMapping {
            source_prefix: "UI/Buttons".into(),
            target_dir: "Assets/Art/Buttons".into(),
            enabled: true,
        }];
        let proj = engine
            .create_project("Unity交付测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        // Approve and store 9-slice border in human_note
        engine
            .set_review_by_path(
                &proj.id,
                "r1",
                "UI/Buttons/btn_ok.png",
                Some(ReviewStatus::Approved),
                Some("九宫格参数 [9-Slice L:12 B:14 R:10 T:16]".into()),
                None,
                "human",
            )
            .unwrap();

        let opts = ExportProcessOptions {
            trim_transparent: true,
            pad_align_4: true,
            write_unity_meta_border: true,
            backup_before_overwrite: true,
        };

        // Dry run must NOT modify disk or review status
        let preview = engine
            .sync_to_target_project(&proj.id, None, "r1", None, Some(ReviewStatus::Approved), None, &opts, true)
            .unwrap();
        assert!(preview.dry_run);
        assert_eq!(preview.previews.len(), 1);
        assert_eq!(preview.previews[0].target_rel_path, "Assets/Art/Buttons/btn_ok.png");
        assert!(preview.previews[0].will_overwrite);
        assert!(preview.previews[0].has_unity_meta);
        assert_eq!(preview.previews[0].nine_slice_border, Some([12, 14, 10, 16]));
        assert_eq!(std::fs::read(&unity_png).unwrap(), b"old-unity-texture");

        // Real sync writes trimmed+4x-padded PNG, backs up old file, updates .meta preserving GUID, marks synced
        let res = engine
            .sync_to_target_project(&proj.id, None, "r1", None, Some(ReviewStatus::Approved), None, &opts, false)
            .unwrap();
        assert_eq!(res.synced.len(), 1);
        assert_eq!(res.meta_updated.len(), 1);
        assert!(res.backup_dir.is_some());

        // Exported image is 3x3 trimmed -> 4x4 padded
        let synced_img = image::open(&unity_png).unwrap();
        assert_eq!((synced_img.width(), synced_img.height()), (4, 4));

        // Original CAS blob remains untouched at 10x10!
        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();
        let cas_img = image::ImageReader::open(engine.blob_file_path(&entries[0].sha256))
            .unwrap()
            .with_guessed_format()
            .unwrap()
            .decode()
            .unwrap();
        assert_eq!((cas_img.width(), cas_img.height()), (10, 10));

        // Unity .meta preserves original GUID & unrelated fields while updating spriteBorder
        let meta_after = std::fs::read_to_string(&unity_meta).unwrap();
        assert!(meta_after.contains("guid: deadbeef1234567890abcdef12345678"));
        assert!(meta_after.contains("spriteBorder: {x: 12, y: 14, z: 10, w: 16}"));
        assert!(meta_after.contains("userData: keep-me"));

        // Review status auto-transitioned to Synced
        let diff_after = engine.diff(&proj.id, None, "r1", None).unwrap();
        assert_eq!(diff_after.items[0].review_status, ReviewStatus::Synced);
        assert!(diff_after.items[0].consumer_note.contains("Assets/Art/Buttons/btn_ok.png"));
    }

    #[test]
    fn v2_phase4_duplicate_dhash_similarity_and_vram_budget() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        let ui_dir = nas_dir.path().join("UI").join("Icons");
        let fx_dir = nas_dir.path().join("FX");
        std::fs::create_dir_all(&ui_dir).unwrap();
        std::fs::create_dir_all(&fx_dir).unwrap();

        // Create a gradient image with strong red/blue structure
        let mut base = image::RgbaImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                base.put_pixel(x, y, image::Rgba([(x * 4) as u8, 40, (y * 4) as u8, 255]));
            }
        }
        base.save(ui_dir.join("icon_a.png")).unwrap();
        // Exact duplicate in another folder
        base.save(fx_dir.join("icon_a_copy.png")).unwrap();

        // Visually nearly identical variant (tweak 1 pixel slightly) -> different SHA, tiny dHash distance
        let mut variant = base.clone();
        variant.put_pixel(32, 32, image::Rgba([130, 42, 130, 255]));
        variant.save(ui_dir.join("icon_a_v2.png")).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("治理分析测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        let report = engine.get_governance_report(&proj.id, "r1", 8).unwrap();
        assert_eq!(report.total_images, 3);
        assert_eq!(report.indexed_visual_images, 3);
        assert_eq!(report.unindexed_visual_images, 0);
        // 1 exact duplicate group (icon_a.png & icon_a_copy.png)
        assert_eq!(report.exact_duplicate_groups.len(), 1);
        assert_eq!(report.exact_duplicate_groups[0].items.len(), 2);
        assert!(report.exact_duplicate_wasted_bytes > 0);
        // 1 visual similar group (icon_a.png & icon_a_v2.png)
        assert_eq!(report.similar_groups.len(), 1);
        assert_eq!(report.similar_groups[0].items.len(), 2);
        assert!(report.similar_groups[0].similarity_pct >= 90);
        // VRAM check: 3 images of 64x64 => 3 * 64 * 64 * 4 = 49152 bytes RGBA32
        assert_eq!(report.total_vram_rgba32_bytes, 3 * 64 * 64 * 4);
        assert_eq!(report.total_vram_astc_4x4_bytes, 3 * 16 * 16 * 16);

        // Dominant colors extracted automatically
        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();
        assert!(!entries[0].meta.image.as_ref().unwrap().dominant_colors.is_empty());
    }

    #[test]
    fn v2_phase5_dominant_colors_and_asset_tags() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        // Pure crimson red button (64x64) and pure blue icon (32x32)
        let red_img = image::RgbaImage::from_pixel(64, 64, image::Rgba([220, 30, 30, 255]));
        red_img.save(nas_dir.path().join("btn_red.png")).unwrap();
        let blue_img = image::RgbaImage::from_pixel(32, 32, image::Rgba([30, 100, 230, 255]));
        blue_img.save(nas_dir.path().join("ico_blue.png")).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("素材库标签测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        // Set individual & batch tags
        let saved = engine
            .set_asset_tags(
                &proj.id,
                "btn_red.png",
                &["按钮".into(), "#高亮".into(), "按钮".into()],
                "human",
            )
            .unwrap();
        assert_eq!(saved, vec!["按钮", "高亮"]);

        let added = engine
            .batch_add_asset_tag(
                &proj.id,
                &["btn_red.png".into(), "ico_blue.png".into()],
                "通用UI",
                "human",
            )
            .unwrap();
        assert_eq!(added, 2);

        let project_tags = engine.list_project_tags(&proj.id).unwrap();
        assert_eq!(project_tags[0].tag, "通用UI");
        assert_eq!(project_tags[0].count, 2);

        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();
        let red = entries.iter().find(|e| e.rel_path == "btn_red.png").unwrap();
        assert!(red.tags.contains(&"按钮".to_string()));
        assert!(red.tags.contains(&"通用UI".to_string()));
        let red_colors = &red.meta.image.as_ref().unwrap().dominant_colors;
        assert_eq!(red_colors.first().map(|s| s.as_str()), Some("#DC1E1E"));
    }

    #[test]
    fn v2_phase6_profile_bundle_overview_and_webhook_payloads() {
        let vault_dir = tempdir().unwrap();
        let nas_a = tempdir().unwrap();
        let nas_b = tempdir().unwrap();

        let img = image::RgbaImage::from_pixel(32, 32, image::Rgba([20, 180, 90, 255]));
        img.save(nas_a.path().join("ui_ok.png")).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg_a = ProjectConfig::default();
        cfg_a.stability_window_secs = 0;
        cfg_a.ai_custom_prompt = "统一采用扁平描边规范".into();
        cfg_a.target_project_root = "D:\\Private\\LocalUnity".into();
        cfg_a.webhook = crate::models::WebhookConfig {
            enabled: true,
            provider: "feishu".into(),
            url: "https://secret.example.invalid/hook/123".into(),
            notify_on_nas_change: true,
            notify_on_auto_ingest: true,
        };
        cfg_a.sync_mappings = vec![crate::models::SyncPathMapping {
            source_prefix: "UI".into(),
            target_dir: "Assets/Art/UI".into(),
            enabled: true,
        }];
        let proj_a = engine
            .create_project("项目A", &nas_a.path().to_string_lossy(), Some(cfg_a))
            .unwrap();
        engine.ingest(&proj_a.id, "manual", "r1", &[], true, false).unwrap();

        // Export profile bundle and ensure local paths / secrets are NOT serialized
        let bundle = engine.export_project_profile(&proj_a.id).unwrap();
        let json = serde_json::to_string(&bundle).unwrap();
        assert!(json.contains("统一采用扁平描边规范"));
        assert!(!json.contains("Private"));
        assert!(!json.contains("secret.example.invalid"));

        // Apply bundle to Project B and verify rules copied while local path stays intact
        let proj_b = engine
            .create_project("项目B", &nas_b.path().to_string_lossy(), None)
            .unwrap();
        let updated_b = engine.apply_project_profile(&proj_b.id, &bundle).unwrap();
        assert_eq!(updated_b.source_path, proj_b.source_path);
        assert_eq!(updated_b.config.ai_custom_prompt, "统一采用扁平描边规范");
        assert_eq!(updated_b.config.sync_mappings.len(), 1);
        assert!(!updated_b.config.webhook.enabled);

        // Workspace overview aggregates both projects cleanly
        let overview = engine.get_workspace_overview().unwrap();
        assert_eq!(overview.len(), 2);
        let ov_a = overview.iter().find(|o| o.project_id == proj_a.id).unwrap();
        assert_eq!(ov_a.latest_total_files, 1);
        assert_eq!(ov_a.review_progress.pending, 1);
        assert!(ov_a.webhook_enabled);
        assert!(ov_a.has_sync_target);

        // Webhook payload formatting across Feishu / WeCom / DingTalk
        let lines = vec!["• 新增 2 项".to_string()];
        let f = crate::webhook::build_webhook_payload("feishu", "测试标题", &lines);
        assert_eq!(f["msg_type"], "text");
        let w = crate::webhook::build_webhook_payload("wecom", "测试标题", &lines);
        assert_eq!(w["msgtype"], "markdown");
        let d = crate::webhook::build_webhook_payload("dingtalk", "测试标题", &lines);
        assert_eq!(d["msgtype"], "markdown");
    }

    #[test]
    fn agent_rework_annotations_roundtrip_and_diff_hydration() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        let img1 = image::RgbaImage::from_pixel(64, 64, image::Rgba([200, 40, 40, 255]));
        img1.save(nas_dir.path().join("btn.png")).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("Agent批注测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();
        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        // Human adds a rework pin on r1 via CLI helper
        let old_ann = engine
            .add_annotation_by_path(
                &proj.id,
                "r1",
                "btn.png",
                "pin",
                0.2,
                0.3,
                0.0,
                0.0,
                "左上角白边未清干净",
                "human",
            )
            .unwrap();

        // Artist uploads modified r2
        let img2 = image::RgbaImage::from_pixel(64, 64, image::Rgba([40, 200, 80, 255]));
        img2.save(nas_dir.path().join("btn.png")).unwrap();
        engine.ingest(&proj.id, "manual", "r2", &[], true, false).unwrap();

        let diff_r2 = engine.diff(&proj.id, Some("r1"), "r2", None).unwrap();
        let item = &diff_r2.items[0];
        let existing = engine.list_annotations(&proj.id, "btn.png").unwrap();

        // Simulate AI review JSON resolving old_ann and adding a new AI rect annotation
        let ai_json = format!(
            r#"{{
                "verdict": "needs_review",
                "risk": "medium",
                "summary": "左上角白边已修，但右下角新增描边缺口",
                "findings": ["右下角有 2px 描边断层"],
                "suggested_note": "",
                "resolved_annotation_ids": [{}],
                "annotations": [
                    {{"kind": "rect", "x": 0.75, "y": 0.75, "w": 0.2, "h": 0.2, "comment": "右下角描边断层"}}
                ],
                "suggested_tags": ["按钮", "返修"]
            }}"#,
            old_ann.id
        );
        let extras = crate::agent_review::extract_agent_extras(&ai_json);
        assert_eq!(extras.resolved_annotation_ids, vec![old_ann.id]);
        assert_eq!(extras.annotations.len(), 1);
        assert_eq!(extras.suggested_tags, vec!["按钮", "返修"]);

        crate::agent_review::apply_agent_annotations_and_tags(
            &engine,
            &proj.id,
            &item.rel_path,
            &item.content_fingerprint,
            "agent:agy",
            &existing,
            &extras,
        );

        // Verify old_ann was resolved, new AI pin created, and diff hydrates it
        let all_after = engine.list_annotations(&proj.id, "btn.png").unwrap();
        assert_eq!(all_after.len(), 2);
        assert!(all_after.iter().find(|a| a.id == old_ann.id).unwrap().resolved);
        let ai_pin = all_after.iter().find(|a| a.author == "agent:agy").unwrap();
        assert_eq!(ai_pin.kind, "rect");
        assert_eq!(ai_pin.comment, "右下角描边断层");

        let diff_hydrated = engine.diff(&proj.id, Some("r1"), "r2", None).unwrap();
        assert_eq!(diff_hydrated.items[0].annotations.len(), 1);
        assert_eq!(diff_hydrated.items[0].annotations[0].author, "agent:agy");
    }

    #[test]
    fn spine_unity_atlas_txt_and_skel_bytes_detection() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        let dir = nas_dir.path().join("spine").join("Hei3fan");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("skeletons.atlas.txt"),
            "\nskeletons.png\nsize: 852,2004\nformat: RGBA8888\npart_a\n  xy: 2, 2\n",
        )
        .unwrap();
        // Simulated Spine 3.8 binary skel header containing version string "3.8.99"
        std::fs::write(
            dir.join("hei3fan.skel.bytes"),
            b"\x09abcdef123\x073.8.99\x00\x00\x00\x00",
        )
        .unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("UnitySpine检测", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();
        engine.ingest(&proj.id, "manual", "r1", &[], true, false).unwrap();

        let entries = engine.get_revision_entries(&proj.id, "r1").unwrap();
        let atlas = entries
            .iter()
            .find(|e| e.rel_path.ends_with("skeletons.atlas.txt"))
            .unwrap();
        assert_eq!(atlas.asset_kind, crate::models::AssetKind::Spine);
        assert_eq!(atlas.meta.spine.as_ref().unwrap().role, "atlas");
        assert_eq!(atlas.meta.spine.as_ref().unwrap().atlas_pages, vec!["skeletons.png"]);
        assert_eq!(atlas.meta.spine.as_ref().unwrap().region_count, 1);

        let skel = entries
            .iter()
            .find(|e| e.rel_path.ends_with("hei3fan.skel.bytes"))
            .unwrap();
        assert_eq!(skel.asset_kind, crate::models::AssetKind::Spine);
        assert_eq!(skel.meta.spine.as_ref().unwrap().role, "skeleton");
        assert_eq!(
            skel.meta.spine.as_ref().unwrap().spine_version.as_deref(),
            Some("3.8.99")
        );
    }

    #[test]
    fn directory_ignore_rules_take_effect_immediately_and_prevent_spurious_deletes() {
        let vault_dir = tempdir().unwrap();
        let nas_dir = tempdir().unwrap();

        let dir_active = nas_dir.path().join("UI").join("和风");
        let dir_deprecated = nas_dir.path().join("UI").join("废弃").join("段位升降");
        let dir_style = nas_dir.path().join("风格测试素材");
        std::fs::create_dir_all(&dir_active).unwrap();
        std::fs::create_dir_all(&dir_deprecated).unwrap();
        std::fs::create_dir_all(&dir_style).unwrap();

        // Active clean 64x64 image (no lint warning)
        let ok_img = image::RgbaImage::from_pixel(64, 64, image::Rgba([60, 180, 90, 255]));
        ok_img.save(dir_active.join("btn_ok.png")).unwrap();

        // Deprecated & style-test images with odd dimensions (trigger lint warnings before ignore)
        let odd_img = image::RgbaImage::from_pixel(63, 63, image::Rgba([200, 80, 40, 255]));
        odd_img.save(dir_deprecated.join("old_rank.png")).unwrap();
        odd_img.save(dir_style.join("style_probe.png")).unwrap();

        let mut engine = VaultEngine::open(vault_dir.path()).unwrap();
        let mut cfg = ProjectConfig::default();
        cfg.stability_window_secs = 0;
        let proj = engine
            .create_project("目录忽略集成测试", &nas_dir.path().to_string_lossy(), Some(cfg))
            .unwrap();

        // Initial ingest captures all 3 files
        engine
            .ingest(&proj.id, "manual", "r1", &[], true, false)
            .unwrap();
        assert_eq!(engine.get_revision_entries(&proj.id, "r1").unwrap().len(), 3);

        // User ignores UI/废弃/** and 风格测试素材/**
        let mut next_cfg = proj.config.clone();
        next_cfg.ignore_globs.push("UI/废弃/**".to_string());
        next_cfg.ignore_globs.push("风格测试素材/**".to_string());
        engine
            .update_project(&proj.id, &proj.name, &proj.source_path, next_cfg.clone())
            .unwrap();

        // 1. Existing r1 entries immediately exclude ignored dirs without rescanning
        let active_entries = engine.get_revision_entries(&proj.id, "r1").unwrap();
        assert_eq!(active_entries.len(), 1);
        assert_eq!(active_entries[0].rel_path, "UI/和风/btn_ok.png");
        assert!(!active_entries[0].ignored_by_rule);

        // 2. Temporary preview (`include_ignored = true`) returns all 3 with ignored_by_rule flagged & lint cleared
        let all_entries = engine
            .get_revision_entries_with_options(&proj.id, "r1", true)
            .unwrap();
        assert_eq!(all_entries.len(), 3);
        let ignored_items: Vec<_> = all_entries.iter().filter(|e| e.ignored_by_rule).collect();
        assert_eq!(ignored_items.len(), 2);
        assert!(ignored_items.iter().all(|e| e.lint_warnings.is_empty()));

        // 3. Diff, revision list, workspace overview, and governance immediately exclude ignored dirs
        let diff_r1 = engine.diff(&proj.id, None, "r1", None).unwrap();
        assert_eq!(diff_r1.items.len(), 1);
        assert_eq!(diff_r1.stats.review_progress.total, 1);

        let revs = engine.list_revisions(&proj.id).unwrap();
        assert_eq!(revs[0].review_progress.total, 1);
        assert_eq!(revs[0].stats.added, 1);

        let overview = engine.get_workspace_overview().unwrap();
        assert_eq!(overview[0].latest_total_files, 1);
        assert_eq!(overview[0].latest_lint_warnings, 0);

        let gov = engine.get_governance_report(&proj.id, "r1", 6).unwrap();
        assert_eq!(gov.total_files, 1);
        assert_eq!(gov.revision_trend[0].total_files, 1);

        // 4. Subsequent NAS changes inside ignored dir produce ZERO diff & ZERO fake deletes
        odd_img.save(dir_deprecated.join("more_junk.png")).unwrap();
        let preview_clean = engine.scan_preview(&proj.id, true).unwrap();
        assert_eq!(preview_clean.added, 0);
        assert_eq!(preview_clean.deleted, 0);
        assert_eq!(preview_clean.modified, 0);
        assert!(preview_clean.items.is_empty());
        assert!(preview_clean.skipped_ignored >= 2);

        // Adding a real active file ingests ONLY the active file (no spurious deletions)
        ok_img.save(dir_active.join("btn_new.png")).unwrap();
        let rev2 = engine
            .ingest(&proj.id, "manual", "r2", &[], true, false)
            .unwrap()
            .expect("should create r2");
        assert_eq!(rev2.stats.added, 1);
        assert_eq!(rev2.stats.deleted, 0);
        assert_eq!(engine.get_revision_entries(&proj.id, "r2").unwrap().len(), 2);

        // 5. Restoring UI/废弃/** brings r1's archived entry back immediately and next scan picks up new files
        next_cfg.ignore_globs.retain(|g| g != "UI/废弃/**");
        engine
            .update_project(&proj.id, &proj.name, &proj.source_path, next_cfg)
            .unwrap();
        let r1_restored = engine.get_revision_entries(&proj.id, "r1").unwrap();
        assert_eq!(r1_restored.len(), 2);
        assert!(r1_restored.iter().any(|e| e.rel_path == "UI/废弃/段位升降/old_rank.png"));

        let preview_after_restore = engine.scan_preview(&proj.id, true).unwrap();
        assert_eq!(preview_after_restore.added, 2);
        assert_eq!(preview_after_restore.deleted, 0);
    }
}
