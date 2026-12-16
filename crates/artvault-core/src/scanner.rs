use std::collections::HashMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use rayon::prelude::*;
use rusqlite::params;
use walkdir::WalkDir;

use crate::db::Database;
use crate::diff::{compute_raw_diff, RawDiffPair};
use crate::error::{Result, VaultError};
use crate::handler::{extension_lower, HandlerRegistry};
use crate::lint::{compile_globs, CompiledLintRules};
use crate::models::{
    AssetKind, AssetMeta, ChangeType, DetectMode, LargeFilePolicy, Project, ProjectConfig,
    Revision, RevisionEntry, RevisionStats, ScanPreviewItem, ScanPreviewResult, StorageState,
};
use crate::storage::{
    blob_path, ensure_vault_dirs, hash_file_sha256, normalize_source_path, preview_path,
    store_blob_if_missing, thumb_path, to_rel_path,
};
use crate::psd_handler::PsdHandler;

#[derive(Debug, Clone)]
pub struct ScannedFile {
    pub rel_path: String,
    pub abs_path: PathBuf,
    pub size: u64,
    pub mtime_ms: i64,
    pub storage_state: StorageState,
    pub sha256: String,
    pub reused_from_prev: bool,
}

pub struct ScanOutput {
    pub files: Vec<ScannedFile>,
    pub skipped_unstable: usize,
    pub skipped_ignored: usize,
    pub duration_ms: u64,
}

fn system_time_to_ms(st: SystemTime) -> i64 {
    st.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn effective_large_policy(rel_path: &str, size: u64, cfg: &ProjectConfig) -> LargeFilePolicy {
    let ext_dot = format!(".{}", extension_lower(rel_path));
    let is_large_ext = cfg
        .large_file_extensions
        .iter()
        .any(|e| e.trim().eq_ignore_ascii_case(&ext_dot));
    if is_large_ext {
        return cfg.large_ext_policy;
    }
    let threshold_bytes = cfg.large_file_threshold_mb.saturating_mul(1024 * 1024);
    if threshold_bytes > 0 && size >= threshold_bytes {
        return cfg.large_file_policy;
    }
    LargeFilePolicy::StoreFull
}

/// Scan the NAS / source directory according to project rules, reusing previous hashes in Fast mode.
pub fn scan_source_directory(
    project: &Project,
    prev_entries: &[RevisionEntry],
    force_strict: bool,
) -> Result<ScanOutput> {
    let start = Instant::now();
    let root = normalize_source_path(&project.source_path);
    if !root.exists() || !root.is_dir() {
        return Err(VaultError::SourceUnavailable(format!(
            "源目录不可访问或不存在: {}",
            project.source_path
        )));
    }

    let cfg = &project.config;
    let ignore_set = compile_globs(&cfg.ignore_globs);
    let include_set = compile_globs(&cfg.include_globs);
    let has_includes = !cfg.include_globs.iter().all(|s| s.trim().is_empty());

    let prev_map: HashMap<&str, &RevisionEntry> = prev_entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();

    let now_ms = Utc::now().timestamp_millis();
    let stability_ms = (cfg.stability_window_secs as i64) * 1000;
    let use_strict = force_strict || cfg.detect_mode == DetectMode::Strict;

    let mut skipped_unstable = 0usize;
    let mut skipped_ignored = 0usize;

    struct Candidate {
        rel_path: String,
        abs_path: PathBuf,
        size: u64,
        mtime_ms: i64,
        storage_state: StorageState,
        cached_sha: Option<String>,
    }

    let mut candidates: Vec<Candidate> = Vec::new();

    for entry_res in WalkDir::new(&root).follow_links(false) {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                skipped_unstable += 1;
                continue;
            }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let abs_path = entry.path().to_path_buf();
        let rel_path = match to_rel_path(&root, &abs_path) {
            Ok(p) => p,
            Err(_) => continue,
        };

        if ignore_set.is_match(&rel_path) {
            skipped_ignored += 1;
            continue;
        }
        if has_includes && !include_set.is_match(&rel_path) {
            skipped_ignored += 1;
            continue;
        }

        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => {
                skipped_unstable += 1;
                continue;
            }
        };
        let size = meta.len();
        let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);

        // Half-copy stability protection: skip recently written or exclusively locked files
        if stability_ms > 0 && now_ms.saturating_sub(mtime_ms) < stability_ms && mtime_ms <= now_ms
        {
            skipped_unstable += 1;
            continue;
        }

        let policy = effective_large_policy(&rel_path, size, cfg);
        match policy {
            LargeFilePolicy::Ignore => {
                skipped_ignored += 1;
                continue;
            }
            LargeFilePolicy::MetadataOnly => {
                let synthetic = format!("meta:{}:{}", size, mtime_ms);
                candidates.push(Candidate {
                    rel_path,
                    abs_path,
                    size,
                    mtime_ms,
                    storage_state: StorageState::MetadataOnly,
                    cached_sha: Some(synthetic),
                });
            }
            LargeFilePolicy::StoreFull => {
                let cached = if !use_strict {
                    prev_map.get(rel_path.as_str()).and_then(|pe| {
                        if pe.storage_state == StorageState::Stored
                            && pe.size == size
                            && pe.source_mtime_ms == mtime_ms
                        {
                            Some(pe.sha256.clone())
                        } else {
                            None
                        }
                    })
                } else {
                    None
                };
                candidates.push(Candidate {
                    rel_path,
                    abs_path,
                    size,
                    mtime_ms,
                    storage_state: StorageState::Stored,
                    cached_sha: cached,
                });
            }
        }
    }

    // Parallel SHA-256 hashing bounded to 6 threads so SMB NAS stays responsive
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(6)
        .build()
        .map_err(|e| VaultError::Internal(format!("Thread pool error: {}", e)))?;

    let hashed: Vec<std::result::Result<ScannedFile, ()>> = pool.install(|| {
        candidates
            .into_par_iter()
            .map(|c| {
                if let Some(sha) = c.cached_sha {
                    return Ok(ScannedFile {
                        rel_path: c.rel_path,
                        abs_path: c.abs_path,
                        size: c.size,
                        mtime_ms: c.mtime_ms,
                        storage_state: c.storage_state,
                        sha256: sha,
                        reused_from_prev: true,
                    });
                }
                // Verify file is readable & not exclusively locked before hashing
                if OpenOptions::new().read(true).open(&c.abs_path).is_err() {
                    return Err(());
                }
                match hash_file_sha256(&c.abs_path) {
                    Ok(sha) => Ok(ScannedFile {
                        rel_path: c.rel_path,
                        abs_path: c.abs_path,
                        size: c.size,
                        mtime_ms: c.mtime_ms,
                        storage_state: c.storage_state,
                        sha256: sha,
                        reused_from_prev: false,
                    }),
                    Err(_) => Err(()),
                }
            })
            .collect()
    });

    let mut files = Vec::with_capacity(hashed.len());
    for res in hashed {
        match res {
            Ok(sf) => files.push(sf),
            Err(_) => skipped_unstable += 1,
        }
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    Ok(ScanOutput {
        files,
        skipped_unstable,
        skipped_ignored,
        duration_ms: start.elapsed().as_millis() as u64,
    })
}

fn scanned_to_pseudo_entries(files: &[ScannedFile], registry: &HandlerRegistry) -> Vec<RevisionEntry> {
    files
        .iter()
        .map(|f| {
            let (kind, mime) = registry.classify(&f.rel_path);
            RevisionEntry {
                revision_id: String::new(),
                rel_path: f.rel_path.clone(),
                sha256: f.sha256.clone(),
                size: f.size,
                source_mtime_ms: f.mtime_ms,
                storage_state: f.storage_state,
                asset_kind: kind,
                mime_type: mime,
                meta: AssetMeta::default(),
                lint_warnings: Vec::new(),
                thumb_key: None,
                preview_key: None,
                review_status: None,
                human_note: String::new(),
                consumer_note: String::new(),
                last_consumer_note: None,
                agent_review: None,
            }
        })
        .collect()
}

pub fn dry_run_scan(
    db: &Database,
    vault_root: &Path,
    project: &Project,
    force_strict: bool,
) -> Result<ScanPreviewResult> {
    let prev_entries = match &project.latest_revision_id {
        Some(rid) => db.get_revision_entries(rid)?,
        None => Vec::new(),
    };

    let scan = scan_source_directory(project, &prev_entries, force_strict)?;
    let registry = HandlerRegistry::default_registry();
    let new_pseudo = scanned_to_pseudo_entries(&scan.files, &registry);
    let pairs = compute_raw_diff(&prev_entries, &new_pseudo);

    let mut added = 0;
    let mut modified = 0;
    let mut deleted = 0;
    let mut renamed = 0;
    let mut metadata_only = 0;
    let mut estimated_ingest_bytes = 0u64;
    let mut items = Vec::with_capacity(pairs.len());

    for p in pairs {
        match p.change_type {
            ChangeType::Added => added += 1,
            ChangeType::Modified => modified += 1,
            ChangeType::Deleted => deleted += 1,
            ChangeType::Renamed => renamed += 1,
        }
        let (storage_state, size, sha_opt) = match &p.new_entry {
            Some(ne) => (ne.storage_state, ne.size, Some(ne.sha256.as_str())),
            None => (
                p.old_entry
                    .as_ref()
                    .map(|e| e.storage_state)
                    .unwrap_or(StorageState::Stored),
                p.old_entry.as_ref().map(|e| e.size).unwrap_or(0),
                None,
            ),
        };
        if storage_state == StorageState::MetadataOnly && p.change_type != ChangeType::Deleted {
            metadata_only += 1;
        } else if let Some(sha) = sha_opt {
            if !blob_path(vault_root, sha).exists() {
                estimated_ingest_bytes = estimated_ingest_bytes.saturating_add(size);
            }
        }
        items.push(ScanPreviewItem {
            rel_path: p.rel_path,
            old_path: p.old_path,
            change_type: p.change_type,
            storage_state,
            size,
            old_size: p.old_entry.as_ref().map(|e| e.size),
        });
    }

    Ok(ScanPreviewResult {
        project_id: project.id.clone(),
        source_path: project.source_path.clone(),
        scanned_files: scan.files.len(),
        skipped_unstable: scan.skipped_unstable,
        skipped_ignored: scan.skipped_ignored,
        duration_ms: scan.duration_ms,
        has_changes: !items.is_empty(),
        added,
        modified,
        deleted,
        renamed,
        metadata_only,
        estimated_ingest_bytes,
        items,
    })
}

pub fn ingest_snapshot(
    db: &mut Database,
    vault_root: &Path,
    project: &Project,
    trigger_mode: &str,
    note: &str,
    tags: &[String],
    force_strict: bool,
    allow_empty: bool,
) -> Result<Option<Revision>> {
    ensure_vault_dirs(vault_root)?;
    let prev_entries = match &project.latest_revision_id {
        Some(rid) => db.get_revision_entries(rid)?,
        None => Vec::new(),
    };

    let scan = scan_source_directory(project, &prev_entries, force_strict)?;
    let registry = HandlerRegistry::default_registry();
    let new_pseudo = scanned_to_pseudo_entries(&scan.files, &registry);
    let raw_pairs: Vec<RawDiffPair> = compute_raw_diff(&prev_entries, &new_pseudo);

    if raw_pairs.is_empty() && !allow_empty && project.latest_revision_id.is_some() {
        return Ok(None);
    }

    // Deduplicate unique blobs to store & inspect
    let mut unique_files: HashMap<String, &ScannedFile> = HashMap::new();
    for f in &scan.files {
        unique_files.entry(f.sha256.clone()).or_insert(f);
    }

    // Determine which blobs are brand new in DB or missing on disk
    let mut to_process: Vec<&ScannedFile> = Vec::new();
    for (sha, sf) in &unique_files {
        let in_db = db.blob_exists(sha)?;
        let on_disk = sf.storage_state == StorageState::MetadataOnly || blob_path(vault_root, sha).exists();
        if !in_db || !on_disk {
            to_process.push(*sf);
        }
    }

    struct PreparedBlob {
        sha256: String,
        size: u64,
        storage_state: StorageState,
        asset_kind: AssetKind,
        mime_type: String,
        meta: AssetMeta,
        has_thumb: bool,
        newly_stored_bytes: u64,
    }

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(6)
        .build()
        .map_err(|e| VaultError::Internal(format!("Thread pool error: {}", e)))?;

    let prepared: Vec<Result<PreparedBlob>> = pool.install(|| {
        to_process
            .into_par_iter()
            .map(|sf| {
                let t_out = thumb_path(vault_root, &sf.sha256);
                let p_out = preview_path(vault_root, &sf.sha256);
                if sf.storage_state == StorageState::MetadataOnly {
                    let out = registry.inspect_metadata_only(&sf.rel_path, &sf.abs_path, &t_out, &p_out);
                    return Ok(PreparedBlob {
                        sha256: sf.sha256.clone(),
                        size: sf.size,
                        storage_state: StorageState::MetadataOnly,
                        asset_kind: out.asset_kind,
                        mime_type: out.mime_type,
                        meta: out.meta,
                        has_thumb: out.has_thumb,
                        newly_stored_bytes: 0,
                    });
                }

                let newly_written = store_blob_if_missing(vault_root, &sf.abs_path, &sf.sha256)?;
                let cas_file = blob_path(vault_root, &sf.sha256);
                let out = registry.inspect(&sf.rel_path, &cas_file, &t_out, &p_out);
                Ok(PreparedBlob {
                    sha256: sf.sha256.clone(),
                    size: sf.size,
                    storage_state: StorageState::Stored,
                    asset_kind: out.asset_kind,
                    mime_type: out.mime_type,
                    meta: out.meta,
                    has_thumb: out.has_thumb,
                    newly_stored_bytes: if newly_written { sf.size } else { 0 },
                })
            })
            .collect()
    });

    let mut ingested_bytes = 0u64;
    let mut prepared_ok = Vec::with_capacity(prepared.len());
    for item in prepared {
        let p = item?;
        ingested_bytes = ingested_bytes.saturating_add(p.newly_stored_bytes);
        prepared_ok.push(p);
    }

    // Build lookup of blob metadata for lint & dimension stats
    let mut meta_cache: HashMap<String, (AssetKind, AssetMeta)> = HashMap::new();
    for p in &prepared_ok {
        meta_cache.insert(p.sha256.clone(), (p.asset_kind, p.meta.clone()));
    }
    for sf in &scan.files {
        if !meta_cache.contains_key(&sf.sha256) {
            if let Some((k, _, m, _, _)) = db.get_blob_meta(&sf.sha256)? {
                meta_cache.insert(sf.sha256.clone(), (k, m));
            }
        }
    }

    // Compute stats
    let mut stats = RevisionStats {
        total_files: scan.files.len(),
        ingested_bytes,
        ..Default::default()
    };
    let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);
    for sf in &scan.files {
        stats.total_bytes = stats.total_bytes.saturating_add(sf.size);
        if sf.storage_state == StorageState::MetadataOnly {
            stats.metadata_only += 1;
        }
        if let Some((kind, meta)) = meta_cache.get(&sf.sha256) {
            let warns = compiled_lint.evaluate(&sf.rel_path, sf.size, *kind, meta);
            if !warns.is_empty() {
                stats.lint_warnings += 1;
            }
        }
    }
    for p in &raw_pairs {
        match p.change_type {
            ChangeType::Added => stats.added += 1,
            ChangeType::Modified => {
                stats.modified += 1;
                if project.config.lint_rules.check_dimension_change
                    && !compiled_lint.is_skipped(&p.rel_path)
                {
                    let old_img = p.old_entry.as_ref().and_then(|e| e.meta.image.as_ref());
                    let new_img = p
                        .new_entry
                        .as_ref()
                        .and_then(|ne| meta_cache.get(&ne.sha256))
                        .and_then(|(_, m)| m.image.as_ref());
                    if let (Some(o), Some(n)) = (old_img, new_img) {
                        if o.width != n.width || o.height != n.height {
                            stats.dimension_changed += 1;
                        }
                    }
                }
            }
            ChangeType::Deleted => stats.deleted += 1,
            ChangeType::Renamed => stats.renamed += 1,
        }
    }

    // Persist transactionally in SQLite
    let next_seq = project.latest_seq.unwrap_or(0) + 1;
    let rev_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now().timestamp_millis();
    let tags_json = serde_json::to_string(tags)?;
    let stats_json = serde_json::to_string(&stats)?;

    let tx = db.conn_mut().transaction()?;
    for b in &prepared_ok {
        let meta_json = serde_json::to_string(&b.meta)?;
        tx.execute(
            "INSERT INTO blobs (sha256, size, storage_state, asset_kind, mime_type, meta_json, lint_json, has_thumb, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, '[]', ?7, ?8)
             ON CONFLICT(sha256) DO UPDATE SET
                storage_state = CASE WHEN excluded.storage_state = 'stored' THEN 'stored' ELSE blobs.storage_state END,
                asset_kind = excluded.asset_kind,
                mime_type = excluded.mime_type,
                meta_json = excluded.meta_json,
                has_thumb = CASE WHEN excluded.has_thumb = 1 THEN 1 ELSE blobs.has_thumb END",
            params![
                b.sha256,
                b.size as i64,
                b.storage_state.as_str(),
                b.asset_kind.as_str(),
                b.mime_type,
                meta_json,
                if b.has_thumb { 1 } else { 0 },
                now
            ],
        )?;
    }

    tx.execute(
        "INSERT INTO revisions (id, project_id, seq_no, trigger_mode, note, tags_json, stats_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            rev_id,
            project.id,
            next_seq,
            trigger_mode,
            note,
            tags_json,
            stats_json,
            now
        ],
    )?;

    {
        let mut stmt = tx.prepare(
            "INSERT INTO revision_entries (revision_id, rel_path, sha256, size, source_mtime_ms, storage_state)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for sf in &scan.files {
            stmt.execute(params![
                rev_id,
                sf.rel_path,
                sf.sha256,
                sf.size as i64,
                sf.mtime_ms,
                sf.storage_state.as_str()
            ])?;
        }
    }

    // Auto-set first revision as baseline if project has no baseline yet
    if project.baseline_revision_id.is_none() && next_seq == 1 {
        tx.execute(
            "UPDATE projects SET baseline_revision_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![rev_id, now, project.id],
        )?;
    } else {
        tx.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, project.id],
        )?;
    }

    tx.commit()?;

    let created = db.resolve_revision(&project.id, &rev_id)?;
    Ok(Some(created))
}

/// On-demand pull a single metadata-only large file from NAS into CAS and update that revision entry.
pub fn pull_metadata_only_entry(
    db: &mut Database,
    vault_root: &Path,
    project: &Project,
    revision_id: &str,
    rel_path: &str,
) -> Result<String> {
    let root = normalize_source_path(&project.source_path);
    let mut full = root.clone();
    for part in rel_path.split('/') {
        full.push(part);
    }
    if !full.exists() {
        return Err(VaultError::SourceUnavailable(format!(
            "NAS 源文件不存在，无法补拉实体: {}",
            rel_path
        )));
    }
    let meta = std::fs::metadata(&full)?;
    let size = meta.len();
    let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
    let sha256 = hash_file_sha256(&full)?;
    store_blob_if_missing(vault_root, &full, &sha256)?;

    let registry = HandlerRegistry::default_registry();
    let cas_file = blob_path(vault_root, &sha256);
    let t_out = thumb_path(vault_root, &sha256);
    let p_out = preview_path(vault_root, &sha256);
    let out = registry.inspect(rel_path, &cas_file, &t_out, &p_out);

    db.upsert_blob(
        &sha256,
        size,
        StorageState::Stored,
        out.asset_kind,
        &out.mime_type,
        &out.meta,
        &[],
        out.has_thumb,
    )?;

    db.conn().execute(
        "UPDATE revision_entries SET sha256 = ?1, size = ?2, source_mtime_ms = ?3, storage_state = 'stored'
         WHERE revision_id = ?4 AND rel_path = ?5",
        params![sha256, size as i64, mtime_ms, revision_id, rel_path],
    )?;

    Ok(sha256)
}

/// Backfill PSD/PSB previews, thumbnails, dimensions, and layer lists for an already-ingested revision
/// (works for both Stored blobs in CAS and MetadataOnly PSDs still present on NAS).
pub fn refresh_psd_previews_for_revision(
    db: &Database,
    vault_root: &Path,
    project: &Project,
    revision_id: &str,
    force_regenerate: bool,
) -> Result<(usize, usize, usize)> {
    ensure_vault_dirs(vault_root)?;
    let entries = db.get_revision_entries(revision_id)?;
    let root = normalize_source_path(&project.source_path);

    let targets: Vec<RevisionEntry> = entries
        .into_iter()
        .filter(|e| PsdHandler::is_supported_ext(&extension_lower(&e.rel_path)))
        .filter(|e| {
            if force_regenerate {
                return true;
            }
            let has_meta = e.meta.psd.as_ref().map(|p| p.has_preview).unwrap_or(false);
            let p_exists = preview_path(vault_root, &e.sha256).exists();
            let t_exists = thumb_path(vault_root, &e.sha256).exists();
            !(has_meta && p_exists && t_exists)
        })
        .collect();

    let total = targets.len();
    if total == 0 {
        return Ok((0, 0, 0));
    }

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .map_err(|e| VaultError::Internal(format!("Thread pool error: {}", e)))?;

    let results: Vec<(RevisionEntry, Option<crate::handler::HandlerOutput>)> = pool.install(|| {
        targets
            .into_par_iter()
            .map(|e| {
                let t_out = thumb_path(vault_root, &e.sha256);
                let p_out = preview_path(vault_root, &e.sha256);
                let (file_path, is_local_cas) = if e.storage_state == StorageState::Stored {
                    (blob_path(vault_root, &e.sha256), true)
                } else {
                    let mut full = root.clone();
                    for part in e.rel_path.split('/') {
                        full.push(part);
                    }
                    (full, false)
                };
                if !file_path.exists() {
                    return (e, None);
                }
                let out = PsdHandler
                    .inspect_with_preview(&e.rel_path, &file_path, &t_out, &p_out, is_local_cas)
                    .ok();
                (e, out)
            })
            .collect()
    });

    let mut upgraded = 0usize;
    let mut failed = 0usize;
    for (entry, out_opt) in results {
        match out_opt {
            Some(out) => {
                db.upsert_blob(
                    &entry.sha256,
                    entry.size,
                    entry.storage_state,
                    out.asset_kind,
                    &out.mime_type,
                    &out.meta,
                    &[],
                    out.has_thumb,
                )?;
                upgraded += 1;
            }
            None => failed += 1,
        }
    }

    Ok((total, upgraded, failed))
}
