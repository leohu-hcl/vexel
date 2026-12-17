use std::collections::HashMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use rayon::prelude::*;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::db::Database;
use crate::diff::{compute_raw_diff, content_fingerprint_for_pair, RawDiffPair};
use crate::error::{Result, VaultError};
use crate::handler::{extension_lower, HandlerRegistry};
use crate::lint::{compile_globs, CompiledLintRules, PathIgnoreMatcher};
use crate::models::{
    AssetKind, AssetMeta, ChangeType, DetectMode, LargeFilePolicy, Project, ProjectConfig,
    Revision, RevisionEntry, RevisionStats, ScanPreviewItem, ScanPreviewResult, ScanProgressEvent,
    StorageState,
};
use crate::storage::{
    blob_path, ensure_vault_dirs, existing_preview_path, hash_file_sha256, normalize_source_path,
    preview_path, store_blob_if_missing, thumb_path, to_rel_path,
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

/// Produce a collision-free synthetic fingerprint for `metadata_only` entries by binding `rel_path` hash + size + mtime.
pub fn make_metadata_fingerprint(rel_path: &str, size: u64, mtime_ms: i64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(rel_path.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("meta:{}:{}:{}", &digest[..12], size, mtime_ms)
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

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false)
}

/// Scan the NAS / source directory according to project rules, reusing previous hashes in Fast mode.
pub fn scan_source_directory(
    project: &Project,
    prev_entries: &[RevisionEntry],
    force_strict: bool,
) -> Result<ScanOutput> {
    scan_source_directory_with_hooks(project, prev_entries, force_strict, None, None)
}

/// Scan the NAS / source directory with optional cooperative cancellation and progress callbacks.
/// Includes clock-skew-safe stability protection: files with very recent or future mtimes are
/// verified via a brief settle re-stat + readability check instead of relying solely on absolute clock math.
pub fn scan_source_directory_with_hooks(
    project: &Project,
    prev_entries: &[RevisionEntry],
    force_strict: bool,
    cancel: Option<&AtomicBool>,
    on_progress: Option<&(dyn Fn(ScanProgressEvent) + Sync)>,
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
    let ignore_matcher = PathIgnoreMatcher::new(&cfg.ignore_globs);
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
        needs_stability_recheck: bool,
    }

    let mut candidates: Vec<Candidate> = Vec::new();
    let mut walked_count = 0usize;
    let mut last_walk_emit = Instant::now() - Duration::from_secs(1);

    let mut walker = WalkDir::new(&root).follow_links(false).into_iter();
    while let Some(entry_res) = walker.next() {
        if walked_count % 32 == 0 && is_cancelled(cancel) {
            return Err(VaultError::Internal("已取消扫描操作".into()));
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                skipped_unstable += 1;
                continue;
            }
        };
        if entry.file_type().is_dir() {
            if entry.depth() > 0 {
                if let Ok(rel_dir) = to_rel_path(&root, entry.path()) {
                    if ignore_matcher.is_dir_ignored(&rel_dir) {
                        skipped_ignored += 1;
                        walker.skip_current_dir();
                    }
                }
            }
            continue;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        walked_count += 1;
        let abs_path = entry.path().to_path_buf();
        let rel_path = match to_rel_path(&root, &abs_path) {
            Ok(p) => p,
            Err(_) => continue,
        };

        if let Some(cb) = on_progress {
            if walked_count == 1 || last_walk_emit.elapsed() >= Duration::from_millis(120) {
                last_walk_emit = Instant::now();
                cb(ScanProgressEvent {
                    phase: "walking".into(),
                    current: walked_count,
                    total: 0,
                    current_path: rel_path.clone(),
                });
            }
        }

        if ignore_matcher.is_ignored(&rel_path) {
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

        let unchanged_prev = prev_map
            .get(rel_path.as_str())
            .filter(|pe| pe.size == size && pe.source_mtime_ms == mtime_ms);

        // Clock-skew-safe stability protection:
        // Only check files that are new or changed relative to previous snapshot.
        // Both recent mtimes (`now - mtime < stability_ms`) and future mtimes (`mtime > now`, NAS clock ahead)
        // are flagged for a short re-stat settle pass rather than blindly accepting future writes or permanently dropping skewed files.
        let needs_stability_recheck = stability_ms > 0
            && unchanged_prev.is_none()
            && (mtime_ms > now_ms || now_ms.saturating_sub(mtime_ms) < stability_ms);

        let policy = effective_large_policy(&rel_path, size, cfg);
        match policy {
            LargeFilePolicy::Ignore => {
                skipped_ignored += 1;
                continue;
            }
            LargeFilePolicy::MetadataOnly => {
                // Preserve legacy `meta:size:mtime` fingerprint for unchanged entries so upgrading doesn't cause
                // spurious diffs, while all new/changed entries get collision-free path-scoped fingerprints.
                let synthetic = unchanged_prev
                    .filter(|pe| pe.storage_state == StorageState::MetadataOnly)
                    .map(|pe| pe.sha256.clone())
                    .unwrap_or_else(|| make_metadata_fingerprint(&rel_path, size, mtime_ms));
                candidates.push(Candidate {
                    rel_path,
                    abs_path,
                    size,
                    mtime_ms,
                    storage_state: StorageState::MetadataOnly,
                    cached_sha: Some(synthetic),
                    needs_stability_recheck,
                });
            }
            LargeFilePolicy::StoreFull => {
                let cached = if !use_strict {
                    unchanged_prev
                        .filter(|pe| pe.storage_state == StorageState::Stored)
                        .map(|pe| pe.sha256.clone())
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
                    needs_stability_recheck,
                });
            }
        }
    }

    // Settle pass for recently written or clock-skewed files: wait briefly and verify size/mtime/handle stability
    let suspect_count = candidates
        .iter()
        .filter(|c| c.needs_stability_recheck)
        .count();
    if suspect_count > 0 {
        if let Some(cb) = on_progress {
            cb(ScanProgressEvent {
                phase: "settling".into(),
                current: 0,
                total: suspect_count,
                current_path: format!("正在复核 {} 个近期写入文件的稳定性...", suspect_count),
            });
        }
        let settle_ms = (cfg.stability_window_secs * 1000).min(450).max(120);
        let steps = (settle_ms / 50).max(1);
        for _ in 0..steps {
            if is_cancelled(cancel) {
                return Err(VaultError::Internal("已取消扫描操作".into()));
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let mut stable_candidates = Vec::with_capacity(candidates.len());
        for c in candidates {
            if !c.needs_stability_recheck {
                stable_candidates.push(c);
                continue;
            }
            let recheck_ok = match std::fs::metadata(&c.abs_path) {
                Ok(m2) => {
                    let s2 = m2.len();
                    let t2 = m2.modified().map(system_time_to_ms).unwrap_or(0);
                    s2 == c.size
                        && t2 == c.mtime_ms
                        && OpenOptions::new().read(true).open(&c.abs_path).is_ok()
                }
                Err(_) => false,
            };
            if recheck_ok {
                stable_candidates.push(c);
            } else {
                skipped_unstable += 1;
            }
        }
        candidates = stable_candidates;
    }

    if is_cancelled(cancel) {
        return Err(VaultError::Internal("已取消扫描操作".into()));
    }

    // Parallel SHA-256 hashing bounded to 6 threads so SMB NAS stays responsive
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(6)
        .build()
        .map_err(|e| VaultError::Internal(format!("Thread pool error: {}", e)))?;

    let total_to_hash = candidates.len();
    let done_counter = AtomicUsize::new(0);
    let last_emit = Mutex::new(Instant::now() - Duration::from_secs(1));

    let hashed: Vec<std::result::Result<ScannedFile, bool>> = pool.install(|| {
        candidates
            .into_par_iter()
            .map(|c| {
                if is_cancelled(cancel) {
                    return Err(true);
                }
                let res = if let Some(sha) = c.cached_sha {
                    Ok(ScannedFile {
                        rel_path: c.rel_path.clone(),
                        abs_path: c.abs_path,
                        size: c.size,
                        mtime_ms: c.mtime_ms,
                        storage_state: c.storage_state,
                        sha256: sha,
                        reused_from_prev: true,
                    })
                } else if OpenOptions::new().read(true).open(&c.abs_path).is_err() {
                    Err(false)
                } else {
                    match hash_file_sha256(&c.abs_path) {
                        Ok(sha) => Ok(ScannedFile {
                            rel_path: c.rel_path.clone(),
                            abs_path: c.abs_path,
                            size: c.size,
                            mtime_ms: c.mtime_ms,
                            storage_state: c.storage_state,
                            sha256: sha,
                            reused_from_prev: false,
                        }),
                        Err(_) => Err(false),
                    }
                };
                let done = done_counter.fetch_add(1, Ordering::Relaxed) + 1;
                if let Some(cb) = on_progress {
                    let should_emit = done == total_to_hash || {
                        if let Ok(mut guard) = last_emit.try_lock() {
                            if guard.elapsed() >= Duration::from_millis(100) {
                                *guard = Instant::now();
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if should_emit {
                        cb(ScanProgressEvent {
                            phase: "hashing".into(),
                            current: done,
                            total: total_to_hash,
                            current_path: c.rel_path,
                        });
                    }
                }
                res
            })
            .collect()
    });

    if is_cancelled(cancel) {
        return Err(VaultError::Internal("已取消扫描操作".into()));
    }

    let mut files = Vec::with_capacity(hashed.len());
    for res in hashed {
        match res {
            Ok(sf) => files.push(sf),
            Err(true) => return Err(VaultError::Internal("已取消扫描操作".into())),
            Err(false) => skipped_unstable += 1,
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
                tags: Vec::new(),
                ignored_by_rule: false,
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
    dry_run_scan_with_hooks(db, vault_root, project, force_strict, None, None)
}

pub fn dry_run_scan_with_hooks(
    db: &Database,
    vault_root: &Path,
    project: &Project,
    force_strict: bool,
    cancel: Option<&AtomicBool>,
    on_progress: Option<&(dyn Fn(ScanProgressEvent) + Sync)>,
) -> Result<ScanPreviewResult> {
    let ignore_matcher = PathIgnoreMatcher::new(&project.config.ignore_globs);
    let mut prev_entries = match &project.latest_revision_id {
        Some(rid) => db.get_revision_entries(rid)?,
        None => Vec::new(),
    };
    if !ignore_matcher.is_empty() {
        prev_entries.retain(|e| !ignore_matcher.is_ignored(&e.rel_path));
    }

    let scan =
        scan_source_directory_with_hooks(project, &prev_entries, force_strict, cancel, on_progress)?;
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
    ingest_snapshot_with_hooks(
        db,
        vault_root,
        project,
        trigger_mode,
        note,
        tags,
        force_strict,
        allow_empty,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn ingest_snapshot_with_hooks(
    db: &mut Database,
    vault_root: &Path,
    project: &Project,
    trigger_mode: &str,
    note: &str,
    tags: &[String],
    force_strict: bool,
    allow_empty: bool,
    cancel: Option<&AtomicBool>,
    on_progress: Option<&(dyn Fn(ScanProgressEvent) + Sync)>,
) -> Result<Option<Revision>> {
    ensure_vault_dirs(vault_root)?;
    let ignore_matcher = PathIgnoreMatcher::new(&project.config.ignore_globs);
    let mut prev_entries = match &project.latest_revision_id {
        Some(rid) => db.get_revision_entries(rid)?,
        None => Vec::new(),
    };
    if !ignore_matcher.is_empty() {
        prev_entries.retain(|e| !ignore_matcher.is_ignored(&e.rel_path));
    }

    let scan =
        scan_source_directory_with_hooks(project, &prev_entries, force_strict, cancel, on_progress)?;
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

    let total_store = to_process.len();
    let store_counter = AtomicUsize::new(0);
    let last_store_emit = Mutex::new(Instant::now() - Duration::from_secs(1));

    let prepared: Vec<Result<PreparedBlob>> = pool.install(|| {
        to_process
            .into_par_iter()
            .map(|sf| {
                if is_cancelled(cancel) {
                    return Err(VaultError::Internal("已取消入库操作".into()));
                }
                let t_out = thumb_path(vault_root, &sf.sha256);
                let p_out = preview_path(vault_root, &sf.sha256);
                let res = if sf.storage_state == StorageState::MetadataOnly {
                    let out = registry.inspect_metadata_only(&sf.rel_path, &sf.abs_path, &t_out, &p_out);
                    Ok(PreparedBlob {
                        sha256: sf.sha256.clone(),
                        size: sf.size,
                        storage_state: StorageState::MetadataOnly,
                        asset_kind: out.asset_kind,
                        mime_type: out.mime_type,
                        meta: out.meta,
                        has_thumb: out.has_thumb,
                        newly_stored_bytes: 0,
                    })
                } else {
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
                };
                let done = store_counter.fetch_add(1, Ordering::Relaxed) + 1;
                if let Some(cb) = on_progress {
                    let should_emit = done == total_store || {
                        if let Ok(mut guard) = last_store_emit.try_lock() {
                            if guard.elapsed() >= Duration::from_millis(100) {
                                *guard = Instant::now();
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if should_emit {
                        cb(ScanProgressEvent {
                            phase: "storing".into(),
                            current: done,
                            total: total_store,
                            current_path: sf.rel_path.clone(),
                        });
                    }
                }
                res
            })
            .collect()
    });

    if is_cancelled(cancel) {
        return Err(VaultError::Internal("已取消入库操作".into()));
    }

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

    if let Some(cb) = on_progress {
        cb(ScanProgressEvent {
            phase: "committing".into(),
            current: 1,
            total: 1,
            current_path: "正在提交快照到 SQLite 数据库...".into(),
        });
    }

    // Persist transactionally in SQLite (BEGIN IMMEDIATE serializes concurrent ingests and computes seq_no safely)
    let rev_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now().timestamp_millis();
    let tags_json = serde_json::to_string(tags)?;
    let stats_json = serde_json::to_string(&stats)?;

    let tx = db
        .conn_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;

    let next_seq: i64 = tx.query_row(
        "SELECT COALESCE(MAX(seq_no), 0) + 1 FROM revisions WHERE project_id = ?1",
        params![project.id],
        |r| r.get(0),
    )?;
    let current_baseline: Option<String> = tx
        .query_row(
            "SELECT baseline_revision_id FROM projects WHERE id = ?1",
            params![project.id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();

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
        "INSERT INTO revisions (id, project_id, seq_no, trigger_mode, note, tags_json, stats_json, created_at, deltas_populated)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)",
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

    {
        let mut dstmt = tx.prepare(
            "INSERT INTO revision_deltas (revision_id, rel_path, old_path, change_type, content_fingerprint, dimension_changed)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for p in &raw_pairs {
            let fp = content_fingerprint_for_pair(p);
            let dim_chg = if p.change_type == ChangeType::Modified {
                let old_img = p.old_entry.as_ref().and_then(|e| e.meta.image.as_ref());
                let new_img = p
                    .new_entry
                    .as_ref()
                    .and_then(|ne| meta_cache.get(&ne.sha256))
                    .and_then(|(_, m)| m.image.as_ref());
                matches!((old_img, new_img), (Some(o), Some(n)) if o.width != n.width || o.height != n.height)
            } else {
                false
            };
            dstmt.execute(params![
                rev_id,
                p.rel_path,
                p.old_path.as_deref(),
                p.change_type.as_str(),
                fp,
                if dim_chg { 1 } else { 0 }
            ])?;
        }
    }

    // Auto-set first revision as baseline if project has no baseline yet
    if current_baseline.is_none() && next_seq == 1 {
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
/// Protects historical snapshot immutability by verifying NAS size/mtime against the recorded snapshot
/// unless `force` is explicitly set, and migrates linked review/AI states to the real SHA-256 fingerprint.
pub fn pull_metadata_only_entry(
    db: &mut Database,
    vault_root: &Path,
    project: &Project,
    revision_id: &str,
    rel_path: &str,
) -> Result<String> {
    pull_metadata_only_entry_checked(db, vault_root, project, revision_id, rel_path, false)
}

pub fn pull_metadata_only_entry_checked(
    db: &mut Database,
    vault_root: &Path,
    project: &Project,
    revision_id: &str,
    rel_path: &str,
    force: bool,
) -> Result<String> {
    let existing: Option<(String, u64, i64, String)> = db
        .conn()
        .query_row(
            "SELECT sha256, size, source_mtime_ms, storage_state
             FROM revision_entries
             WHERE revision_id = ?1 AND rel_path = ?2",
            params![revision_id, rel_path],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?, r.get(3)?)),
        )
        .optional()?;

    let (old_sha256, old_size, old_mtime_ms, _old_state) = existing.ok_or_else(|| {
        VaultError::NotFound(format!("该快照中不存在路径: {}", rel_path))
    })?;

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

    // Protect historical snapshot integrity: reject silent overwrite if NAS file changed since snapshot
    let mtime_drift_ms = (mtime_ms - old_mtime_ms).abs();
    if !force && (size != old_size || mtime_drift_ms > 2000) {
        return Err(VaultError::InvalidArgument(format!(
            "NAS 源文件自该快照后已发生变更（快照记录 {} B，当前 NAS {} B）。为避免污染历史快照已拦截补拉，请先执行「扫描 NAS 变更」入库获取最新版本。",
            old_size, size
        )));
    }

    let sha256 = hash_file_sha256(&full)?;
    store_blob_if_missing(vault_root, &full, &sha256)?;

    let registry = HandlerRegistry::default_registry();
    let cas_file = blob_path(vault_root, &sha256);
    let t_out = thumb_path(vault_root, &sha256);
    let p_out = preview_path(vault_root, &sha256);
    let out = registry.inspect(rel_path, &cas_file, &t_out, &p_out);

    let meta_json = serde_json::to_string(&out.meta)?;
    let now = Utc::now().timestamp_millis();

    let tx = db
        .conn_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;

    tx.execute(
        "INSERT INTO blobs (sha256, size, storage_state, asset_kind, mime_type, meta_json, lint_json, has_thumb, created_at)
         VALUES (?1, ?2, 'stored', ?3, ?4, ?5, '[]', ?6, ?7)
         ON CONFLICT(sha256) DO UPDATE SET
            storage_state = 'stored',
            asset_kind = excluded.asset_kind,
            mime_type = excluded.mime_type,
            meta_json = excluded.meta_json,
            has_thumb = CASE WHEN excluded.has_thumb = 1 THEN 1 ELSE blobs.has_thumb END",
        params![
            sha256,
            size as i64,
            out.asset_kind.as_str(),
            out.mime_type,
            meta_json,
            if out.has_thumb { 1 } else { 0 },
            now
        ],
    )?;

    tx.execute(
        "UPDATE revision_entries SET sha256 = ?1, size = ?2, source_mtime_ms = ?3, storage_state = 'stored'
         WHERE revision_id = ?4 AND rel_path = ?5",
        params![sha256, size as i64, mtime_ms, revision_id, rel_path],
    )?;

    // Migrate review_states and agent_reviews attached to the previous synthetic `meta:...` fingerprint
    if old_sha256 != sha256 && old_sha256.starts_with("meta:") {
        let target_exists: bool = tx.query_row(
            "SELECT COUNT(*) > 0 FROM review_states WHERE project_id = ?1 AND rel_path = ?2 AND content_fingerprint = ?3",
            params![project.id, rel_path, sha256],
            |r| r.get(0),
        )?;
        if !target_exists {
            tx.execute(
                "UPDATE review_states SET content_fingerprint = ?1
                 WHERE project_id = ?2 AND rel_path = ?3 AND content_fingerprint = ?4",
                params![sha256, project.id, rel_path, old_sha256],
            )?;
        }
        tx.execute(
            "UPDATE agent_reviews SET content_fingerprint = ?1
             WHERE project_id = ?2 AND rel_path = ?3 AND content_fingerprint = ?4",
            params![sha256, project.id, rel_path, old_sha256],
        )?;
        tx.execute(
            "UPDATE asset_annotations SET content_fingerprint = ?1
             WHERE project_id = ?2 AND rel_path = ?3 AND content_fingerprint = ?4",
            params![sha256, project.id, rel_path, old_sha256],
        )?;
    }

    tx.commit()?;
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
            let p_exists = existing_preview_path(vault_root, &e.sha256).is_some();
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
