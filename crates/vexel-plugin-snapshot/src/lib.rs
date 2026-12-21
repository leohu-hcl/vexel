use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use chrono::Utc;
use globset::{Glob, GlobSet, GlobSetBuilder};
use rayon::prelude::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use walkdir::WalkDir;

use vexel_kernel::{
    AssetEntry, AssetKind, AssetLocator, AssetRef, ChangeKind, DiffBundle, DiffEntry, KernelError,
    KernelResult, RevisionMeta, SnapshotAttachSettings, SnapshotIngestOutcome,
    SnapshotPreviewSummary, SnapshotRevisionBrief, SnapshotService, StorageContributor,
    StorageContributorAction, StorageContributorReport, StorageMetricCard, VersionProvider,
    WorkspaceConfig,
};
use vexel_media_core::{classify_asset, extension_lower, probe_dimensions_fast};

pub mod diff;
pub use diff::{compute_revision_diff, count_diff_stats};

const DEFAULT_IGNORE_GLOBS: &[&str] = &[
    "**/.git/**",
    "**/.svn/**",
    "**/.DS_Store",
    "**/Thumbs.db",
    "**/desktop.ini",
    "**/*.tmp",
    "**/*.part",
    "**/~$*",
    "**/*.meta",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasStorageHealth {
    pub referenced_blobs: usize,
    pub referenced_bytes: u64,
    #[serde(default)]
    pub snapshot_blobs: usize,
    #[serde(default)]
    pub snapshot_bytes: u64,
    pub disk_files: usize,
    pub disk_bytes: u64,
    pub orphan_files: usize,
    pub orphan_bytes: u64,
    pub missing_blobs: usize,
    #[serde(default)]
    pub large_cache_files: usize,
    #[serde(default)]
    pub large_cache_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFileCacheRecord {
    pub workspace_id: String,
    pub rel_path: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub modified_ms: i64,
    pub cached_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFileCacheResult {
    /// "downloaded" | "updated" | "up_to_date"
    pub status: String,
    pub entry: AssetEntry,
    pub old_sha_removed: bool,
    pub freed_bytes: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeCacheEvictReport {
    pub evicted_entries: usize,
    pub removed_blobs: usize,
    pub reclaimed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasVerifyReport {
    pub full_hash: bool,
    pub checked_blobs: usize,
    pub ok_blobs: usize,
    pub missing_blobs: Vec<String>,
    pub corrupted_blobs: Vec<String>,
    pub orphan_files: usize,
    pub orphan_bytes: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasGcReport {
    pub removed_files: usize,
    pub reclaimed_bytes: u64,
    pub remaining_files: usize,
    pub remaining_bytes: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotConfig {
    pub workspace_id: String,
    #[serde(default = "default_large_threshold_mb")]
    pub large_file_threshold_mb: u64,
    #[serde(default = "default_stability_secs")]
    pub stability_window_secs: u32,
    #[serde(default = "default_ignore_globs")]
    pub ignore_globs: Vec<String>,
    pub baseline_rev_id: Option<String>,
}

fn default_large_threshold_mb() -> u64 {
    50
}

fn default_stability_secs() -> u32 {
    3
}

pub fn default_ignore_globs() -> Vec<String> {
    DEFAULT_IGNORE_GLOBS.iter().map(|s| s.to_string()).collect()
}

impl SnapshotConfig {
    pub fn default_for(workspace_id: impl Into<String>) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            large_file_threshold_mb: default_large_threshold_mb(),
            stability_window_secs: default_stability_secs(),
            ignore_globs: default_ignore_globs(),
            baseline_rev_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionSummary {
    pub id: String,
    pub workspace_id: String,
    pub seq_no: i64,
    pub label: String,
    pub note: String,
    pub trigger_kind: String,
    pub created_ms: i64,
    pub is_baseline: bool,
    pub total_files: usize,
    pub total_bytes: u64,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotScanPreview {
    pub workspace_id: String,
    pub has_changes: bool,
    pub total_files: usize,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub skipped_unstable: usize,
    pub skipped_ignored: usize,
    pub estimated_ingest_bytes: u64,
    pub duration_ms: u64,
    pub items: Vec<DiffEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotCreateResult {
    pub created: bool,
    pub revision: Option<RevisionSummary>,
    pub skipped_unstable: usize,
    pub skipped_ignored: usize,
    pub new_blobs: usize,
    pub dedup_blobs: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDiffStats {
    pub total: usize,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub dimension_changed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDiffResult {
    pub workspace_id: String,
    pub from_rev: Option<RevisionSummary>,
    pub to_rev: RevisionSummary,
    pub stats: SnapshotDiffStats,
    pub items: Vec<DiffEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryPoint {
    pub revision_id: String,
    pub seq_no: i64,
    pub label: String,
    pub note: String,
    pub created_ms: i64,
    pub change: ChangeKind,
    pub asset: AssetEntry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotStats {
    pub workspace_id: String,
    pub revision_count: usize,
    pub baseline_rev_id: Option<String>,
    pub cas_blob_count: usize,
    pub cas_total_bytes: u64,
}

/// Generic, workspace-agnostic SQLite WAL + SHA-256 CAS snapshot engine.
/// Can be attached to any Local Folder, NAS Share, or custom SourceProvider.
pub struct SnapshotEngine {
    root_dir: PathBuf,
    objects_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl SnapshotEngine {
    pub fn open(snapshot_root: impl AsRef<Path>) -> KernelResult<Self> {
        let root_dir = snapshot_root.as_ref().to_path_buf();
        let objects_dir = root_dir.join("objects");
        fs::create_dir_all(&objects_dir)?;

        let db_path = root_dir.join("snapshots.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| KernelError::Internal(format!("open snapshots.db failed: {e}")))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;

             CREATE TABLE IF NOT EXISTS snapshot_workspaces (
                 workspace_id TEXT PRIMARY KEY,
                 baseline_rev_id TEXT,
                 large_file_threshold_mb INTEGER NOT NULL DEFAULT 50,
                 stability_window_secs INTEGER NOT NULL DEFAULT 3,
                 ignore_globs_json TEXT NOT NULL DEFAULT '[]',
                 created_ms INTEGER NOT NULL,
                 updated_ms INTEGER NOT NULL
             );

             CREATE TABLE IF NOT EXISTS revisions (
                 id TEXT NOT NULL,
                 workspace_id TEXT NOT NULL,
                 seq_no INTEGER NOT NULL,
                 label TEXT NOT NULL,
                 note TEXT NOT NULL DEFAULT '',
                 trigger_kind TEXT NOT NULL DEFAULT 'manual',
                 created_ms INTEGER NOT NULL,
                 total_files INTEGER NOT NULL DEFAULT 0,
                 total_bytes INTEGER NOT NULL DEFAULT 0,
                 added_count INTEGER NOT NULL DEFAULT 0,
                 modified_count INTEGER NOT NULL DEFAULT 0,
                 deleted_count INTEGER NOT NULL DEFAULT 0,
                 renamed_count INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY(workspace_id, id),
                 UNIQUE(workspace_id, seq_no)
             );

             CREATE TABLE IF NOT EXISTS revision_entries (
                 revision_id TEXT NOT NULL,
                 workspace_id TEXT NOT NULL,
                 rel_path TEXT NOT NULL,
                 sha256 TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 mime_type TEXT NOT NULL,
                 size_bytes INTEGER NOT NULL,
                 modified_ms INTEGER NOT NULL,
                 width INTEGER,
                 height INTEGER,
                 metadata_only INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY(workspace_id, revision_id, rel_path)
             );

             CREATE INDEX IF NOT EXISTS idx_rev_entries_ws_path
                 ON revision_entries(workspace_id, rel_path);
             CREATE INDEX IF NOT EXISTS idx_rev_entries_sha
                 ON revision_entries(sha256);
             CREATE INDEX IF NOT EXISTS idx_revisions_ws_seq
                 ON revisions(workspace_id, seq_no DESC);

             CREATE TABLE IF NOT EXISTS large_file_cache (
                 workspace_id TEXT NOT NULL,
                 rel_path TEXT NOT NULL,
                 sha256 TEXT NOT NULL,
                 size_bytes INTEGER NOT NULL,
                 modified_ms INTEGER NOT NULL,
                 cached_ms INTEGER NOT NULL,
                 PRIMARY KEY(workspace_id, rel_path)
             );

             CREATE INDEX IF NOT EXISTS idx_large_cache_sha
                 ON large_file_cache(sha256);",
        )
        .map_err(|e| KernelError::Internal(format!("init snapshots schema failed: {e}")))?;

        migrate_legacy_composite_pks(&conn)?;

        Ok(Self {
            root_dir,
            objects_dir,
            conn: Mutex::new(conn),
        })
    }

    /// Removes all snapshot metadata rows belonging to a deleted workspace.
    /// Shared CAS blobs in `objects/` are left intact to preserve cross-workspace deduplication.
    pub fn delete_workspace_data(&self, workspace_id: &str) -> KernelResult<()> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let tx = conn
            .transaction()
            .map_err(|e| KernelError::Internal(format!("begin cleanup tx failed: {e}")))?;
        tx.execute(
            "DELETE FROM revision_entries WHERE workspace_id = ?1",
            params![workspace_id],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        tx.execute(
            "DELETE FROM revisions WHERE workspace_id = ?1",
            params![workspace_id],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        tx.execute(
            "DELETE FROM snapshot_workspaces WHERE workspace_id = ?1",
            params![workspace_id],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        tx.execute(
            "DELETE FROM large_file_cache WHERE workspace_id = ?1",
            params![workspace_id],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        tx.commit()
            .map_err(|e| KernelError::Internal(format!("commit cleanup tx failed: {e}")))?;
        Ok(())
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn blob_path(&self, sha256: &str) -> KernelResult<PathBuf> {
        if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(KernelError::InvalidArgument(format!(
                "invalid CAS sha256 digest: '{sha256}'"
            )));
        }
        let lower = sha256.to_ascii_lowercase();
        Ok(self.objects_dir.join(&lower[0..2]).join(&lower))
    }

    pub fn resolve_cas_blob(&self, sha256: &str) -> KernelResult<PathBuf> {
        let p = self.blob_path(sha256)?;
        if !p.is_file() {
            return Err(KernelError::AssetNotFound(format!("cas:{sha256}")));
        }
        Ok(p)
    }

    fn store_blob_if_missing(&self, src: &Path, sha256: &str) -> KernelResult<bool> {
        let dest = self.blob_path(sha256)?;
        if dest.is_file() {
            return Ok(false);
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = dest.with_file_name(format!("{sha256}.{}.tmp", Uuid::new_v4().simple()));
        if let Err(e) = fs::copy(src, &tmp) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        match fs::rename(&tmp, &dest) {
            Ok(()) => Ok(true),
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                if dest.is_file() {
                    Ok(false)
                } else {
                    Err(e.into())
                }
            }
        }
    }

    pub fn attach_workspace(&self, cfg: SnapshotConfig) -> KernelResult<SnapshotConfig> {
        let now = Utc::now().timestamp_millis();
        let ignore_json = serde_json::to_string(&cfg.ignore_globs)
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        conn.execute(
            "INSERT INTO snapshot_workspaces
                (workspace_id, baseline_rev_id, large_file_threshold_mb, stability_window_secs, ignore_globs_json, created_ms, updated_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
             ON CONFLICT(workspace_id) DO UPDATE SET
                large_file_threshold_mb = excluded.large_file_threshold_mb,
                stability_window_secs = excluded.stability_window_secs,
                ignore_globs_json = excluded.ignore_globs_json,
                updated_ms = excluded.updated_ms",
            params![
                cfg.workspace_id,
                cfg.baseline_rev_id,
                cfg.large_file_threshold_mb as i64,
                cfg.stability_window_secs as i64,
                ignore_json,
                now
            ],
        )
        .map_err(|e| KernelError::Internal(format!("attach snapshot workspace failed: {e}")))?;
        drop(conn);
        self.get_config(&cfg.workspace_id)
    }

    pub fn get_config(&self, workspace_id: &str) -> KernelResult<SnapshotConfig> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let row = conn
            .query_row(
                "SELECT baseline_rev_id, large_file_threshold_mb, stability_window_secs, ignore_globs_json
                 FROM snapshot_workspaces WHERE workspace_id = ?1",
                params![workspace_id],
                |r| {
                    let baseline: Option<String> = r.get(0)?;
                    let threshold: i64 = r.get(1)?;
                    let stability: i64 = r.get(2)?;
                    let globs_raw: String = r.get(3)?;
                    let globs: Vec<String> =
                        serde_json::from_str(&globs_raw).unwrap_or_else(|_| default_ignore_globs());
                    Ok(SnapshotConfig {
                        workspace_id: workspace_id.to_string(),
                        large_file_threshold_mb: threshold.max(0) as u64,
                        stability_window_secs: stability.max(0) as u32,
                        ignore_globs: globs,
                        baseline_rev_id: baseline,
                    })
                },
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        Ok(row.unwrap_or_else(|| SnapshotConfig::default_for(workspace_id)))
    }

    pub fn get_baseline_sync(&self, workspace_id: &str) -> KernelResult<Option<String>> {
        Ok(self.get_config(workspace_id)?.baseline_rev_id)
    }

    pub fn set_baseline_sync(&self, workspace_id: &str, rev_id: &str) -> KernelResult<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM revisions WHERE workspace_id = ?1 AND id = ?2",
                params![workspace_id, rev_id],
                |_| Ok(true),
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?
            .unwrap_or(false);
        if !exists {
            return Err(KernelError::AssetNotFound(format!(
                "revision '{rev_id}' in workspace '{workspace_id}'"
            )));
        }
        conn.execute(
            "UPDATE snapshot_workspaces SET baseline_rev_id = ?1, updated_ms = ?2 WHERE workspace_id = ?3",
            params![rev_id, now, workspace_id],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        Ok(())
    }

    pub fn list_revisions_sync(&self, workspace_id: &str) -> KernelResult<Vec<RevisionSummary>> {
        let baseline = self.get_baseline_sync(workspace_id)?;
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, seq_no, label, note, trigger_kind, created_ms,
                        total_files, total_bytes, added_count, modified_count, deleted_count, renamed_count
                 FROM revisions
                 WHERE workspace_id = ?1
                 ORDER BY seq_no DESC",
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id], |r| {
                let id: String = r.get(0)?;
                Ok(RevisionSummary {
                    is_baseline: baseline.as_deref() == Some(id.as_str()),
                    id,
                    workspace_id: workspace_id.to_string(),
                    seq_no: r.get(1)?,
                    label: r.get(2)?,
                    note: r.get(3)?,
                    trigger_kind: r.get(4)?,
                    created_ms: r.get(5)?,
                    total_files: r.get::<_, i64>(6)?.max(0) as usize,
                    total_bytes: r.get::<_, i64>(7)?.max(0) as u64,
                    added: r.get::<_, i64>(8)?.max(0) as usize,
                    modified: r.get::<_, i64>(9)?.max(0) as usize,
                    deleted: r.get::<_, i64>(10)?.max(0) as usize,
                    renamed: r.get::<_, i64>(11)?.max(0) as usize,
                })
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let mut list = Vec::new();
        for item in rows {
            list.push(item.map_err(|e| KernelError::Internal(e.to_string()))?);
        }
        Ok(list)
    }

    pub fn list_revision_entries(
        &self,
        workspace_id: &str,
        rev_id: &str,
        source_root_hint: Option<&Path>,
    ) -> KernelResult<Vec<AssetEntry>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, sha256, kind, mime_type, size_bytes, modified_ms, width, height, metadata_only
                 FROM revision_entries
                 WHERE workspace_id = ?1 AND revision_id = ?2
                 ORDER BY rel_path ASC",
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        let rows = stmt
            .query_map(params![workspace_id, rev_id], |r| {
                let rel_path: String = r.get(0)?;
                let sha256: String = r.get(1)?;
                let kind_str: String = r.get(2)?;
                let mime_type: String = r.get(3)?;
                let size_bytes = r.get::<_, i64>(4)?.max(0) as u64;
                let modified_ms: i64 = r.get(5)?;
                let width: Option<u32> = r.get::<_, Option<i64>>(6)?.map(|v| v as u32);
                let height: Option<u32> = r.get::<_, Option<i64>>(7)?.map(|v| v as u32);
                let metadata_only = r.get::<_, i64>(8)? != 0;

                let locator = if metadata_only || sha256.starts_with("meta:") {
                    let abs_path = source_root_hint
                        .map(|root| root.join(&rel_path).to_string_lossy().to_string())
                        .unwrap_or_else(|| rel_path.clone());
                    AssetLocator::Disk { abs_path }
                } else {
                    AssetLocator::Cas {
                        vault_id: workspace_id.to_string(),
                        sha256: sha256.clone(),
                    }
                };

                Ok(AssetEntry {
                    asset_ref: AssetRef {
                        workspace_id: workspace_id.to_string(),
                        rel_path,
                        revision_id: Some(rev_id.to_string()),
                        content_hash: Some(sha256),
                        locator,
                    },
                    kind: parse_asset_kind(&kind_str),
                    mime_type,
                    size_bytes,
                    modified_ms,
                    width,
                    height,
                    metadata_only,
                    extra: BTreeMap::new(),
                })
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| KernelError::Internal(e.to_string()))?);
        }
        Ok(out)
    }

    fn resolve_selector(
        &self,
        _workspace_id: &str,
        selector: &str,
        revs: &[RevisionSummary],
    ) -> KernelResult<Option<RevisionSummary>> {
        if revs.is_empty() {
            return Ok(None);
        }
        match selector.trim().to_ascii_lowercase().as_str() {
            "" | "none" | "empty" => Ok(None),
            "latest" | "head" => Ok(revs.first().cloned()),
            "prev" | "previous" => Ok(revs.get(1).cloned()),
            "baseline" => {
                if let Some(b) = revs.iter().find(|r| r.is_baseline) {
                    Ok(Some(b.clone()))
                } else {
                    Ok(revs.last().cloned())
                }
            }
            other => {
                let hit = revs
                    .iter()
                    .find(|r| r.id.eq_ignore_ascii_case(other) || r.label.eq_ignore_ascii_case(other))
                    .cloned();
                if hit.is_none() {
                    return Err(KernelError::AssetNotFound(format!(
                        "revision selector '{selector}' not found"
                    )));
                }
                Ok(hit)
            }
        }
    }

    pub fn diff_revisions_sync(
        &self,
        workspace_id: &str,
        from_selector: &str,
        to_selector: &str,
        source_root_hint: Option<&Path>,
    ) -> KernelResult<SnapshotDiffResult> {
        let revs = self.list_revisions_sync(workspace_id)?;
        let to_rev = self
            .resolve_selector(workspace_id, to_selector, &revs)?
            .ok_or_else(|| {
                KernelError::AssetNotFound(format!("no revisions in workspace '{workspace_id}'"))
            })?;
        let from_rev = self.resolve_selector(workspace_id, from_selector, &revs)?;

        let old_entries = match &from_rev {
            Some(r) => self.list_revision_entries(workspace_id, &r.id, source_root_hint)?,
            None => Vec::new(),
        };
        let new_entries = self.list_revision_entries(workspace_id, &to_rev.id, source_root_hint)?;

        let items = compute_revision_diff(&old_entries, &new_entries);
        let counts = count_diff_stats(&items);
        let stats = SnapshotDiffStats {
            total: counts["total"],
            added: counts["added"],
            modified: counts["modified"],
            deleted: counts["deleted"],
            renamed: counts["renamed"],
            dimension_changed: counts["dimensionChanged"],
        };

        Ok(SnapshotDiffResult {
            workspace_id: workspace_id.to_string(),
            from_rev,
            to_rev,
            stats,
            items,
        })
    }

    pub fn file_history(
        &self,
        workspace_id: &str,
        rel_path: &str,
        source_root_hint: Option<&Path>,
    ) -> KernelResult<Vec<FileHistoryPoint>> {
        let norm = rel_path.replace('\\', "/");
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                "SELECT r.id, r.seq_no, r.label, r.note, r.created_ms,
                        e.sha256, e.kind, e.mime_type, e.size_bytes, e.modified_ms, e.width, e.height, e.metadata_only
                 FROM revision_entries e
                 JOIN revisions r ON r.workspace_id = e.workspace_id AND r.id = e.revision_id
                 WHERE e.workspace_id = ?1 AND e.rel_path = ?2
                 ORDER BY r.seq_no ASC",
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        let rows = stmt
            .query_map(params![workspace_id, norm], |r| {
                let rev_id: String = r.get(0)?;
                let seq_no: i64 = r.get(1)?;
                let label: String = r.get(2)?;
                let note: String = r.get(3)?;
                let created_ms: i64 = r.get(4)?;
                let sha256: String = r.get(5)?;
                let kind_str: String = r.get(6)?;
                let mime_type: String = r.get(7)?;
                let size_bytes = r.get::<_, i64>(8)?.max(0) as u64;
                let modified_ms: i64 = r.get(9)?;
                let width: Option<u32> = r.get::<_, Option<i64>>(10)?.map(|v| v as u32);
                let height: Option<u32> = r.get::<_, Option<i64>>(11)?.map(|v| v as u32);
                let metadata_only = r.get::<_, i64>(12)? != 0;

                let locator = if metadata_only || sha256.starts_with("meta:") {
                    let abs_path = source_root_hint
                        .map(|root| root.join(&norm).to_string_lossy().to_string())
                        .unwrap_or_else(|| norm.clone());
                    AssetLocator::Disk { abs_path }
                } else {
                    AssetLocator::Cas {
                        vault_id: workspace_id.to_string(),
                        sha256: sha256.clone(),
                    }
                };

                Ok((
                    rev_id.clone(),
                    seq_no,
                    label,
                    note,
                    created_ms,
                    sha256.clone(),
                    AssetEntry {
                        asset_ref: AssetRef {
                            workspace_id: workspace_id.to_string(),
                            rel_path: norm.clone(),
                            revision_id: Some(rev_id),
                            content_hash: Some(sha256),
                            locator,
                        },
                        kind: parse_asset_kind(&kind_str),
                        mime_type,
                        size_bytes,
                        modified_ms,
                        width,
                        height,
                        metadata_only,
                        extra: BTreeMap::new(),
                    },
                ))
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        let mut points: Vec<FileHistoryPoint> = Vec::new();
        let mut prev_sha: Option<String> = None;
        for row in rows {
            let (rev_id, seq_no, label, note, created_ms, sha, asset) =
                row.map_err(|e| KernelError::Internal(e.to_string()))?;
            if prev_sha.as_deref() == Some(sha.as_str()) {
                continue;
            }
            let change = if prev_sha.is_none() {
                ChangeKind::Added
            } else {
                ChangeKind::Modified
            };
            prev_sha = Some(sha);
            points.push(FileHistoryPoint {
                revision_id: rev_id,
                seq_no,
                label,
                note,
                created_ms,
                change,
                asset,
            });
        }
        points.reverse();
        Ok(points)
    }

    /// Scans `source_root` against the latest snapshot without writing blobs to disk.
    pub fn scan_preview(
        &self,
        workspace_id: &str,
        source_root: &Path,
        force_strict: bool,
    ) -> KernelResult<SnapshotScanPreview> {
        let start = Instant::now();
        let cfg = self.get_config(workspace_id)?;
        let revs = self.list_revisions_sync(workspace_id)?;
        let prev_entries = match revs.first() {
            Some(latest) => self.list_revision_entries(workspace_id, &latest.id, Some(source_root))?,
            None => Vec::new(),
        };

        let scanned = scan_directory_for_snapshot(
            workspace_id,
            source_root,
            &prev_entries,
            &cfg,
            force_strict,
            None,
            false,
        )?;
        let candidate_entries: Vec<AssetEntry> = scanned.files.iter().map(|f| f.to_asset_entry(workspace_id, None)).collect();
        let items = compute_revision_diff(&prev_entries, &candidate_entries);
        let counts = count_diff_stats(&items);

        let estimated_ingest_bytes: u64 = items
            .iter()
            .filter_map(|it| it.new_asset.as_ref())
            .filter(|a| !a.metadata_only)
            .map(|a| a.size_bytes)
            .sum();

        Ok(SnapshotScanPreview {
            workspace_id: workspace_id.to_string(),
            has_changes: !items.is_empty() || revs.is_empty(),
            total_files: scanned.files.len(),
            added: counts["added"],
            modified: counts["modified"],
            deleted: counts["deleted"],
            renamed: counts["renamed"],
            skipped_unstable: scanned.skipped_unstable,
            skipped_ignored: scanned.skipped_ignored,
            estimated_ingest_bytes,
            duration_ms: start.elapsed().as_millis() as u64,
            items,
        })
    }

    /// Captures a deduplicated CAS snapshot of `source_root` into SQLite WAL + `objects/`.
    pub fn create_snapshot(
        &self,
        workspace_id: &str,
        source_root: &Path,
        note: &str,
        trigger_kind: &str,
        force_strict: bool,
        allow_empty_diff: bool,
    ) -> KernelResult<SnapshotCreateResult> {
        let start = Instant::now();
        let cfg = self.get_config(workspace_id)?;
        // Ensure workspace row exists in snapshot_workspaces
        let _ = self.attach_workspace(cfg.clone())?;

        let revs = self.list_revisions_sync(workspace_id)?;
        let next_seq = revs.first().map(|r| r.seq_no + 1).unwrap_or(1);
        let prev_entries = match revs.first() {
            Some(latest) => self.list_revision_entries(workspace_id, &latest.id, Some(source_root))?,
            None => Vec::new(),
        };

        let scanned = scan_directory_for_snapshot(
            workspace_id,
            source_root,
            &prev_entries,
            &cfg,
            force_strict,
            Some(&self.objects_dir),
            true,
        )?;
        let rev_id = format!("r{next_seq:03}");
        let next_entries: Vec<AssetEntry> = scanned
            .files
            .iter()
            .map(|f| f.to_asset_entry(workspace_id, Some(&rev_id)))
            .collect();

        let diff_items = compute_revision_diff(&prev_entries, &next_entries);
        if !revs.is_empty() && diff_items.is_empty() && !allow_empty_diff {
            return Ok(SnapshotCreateResult {
                created: false,
                revision: None,
                skipped_unstable: scanned.skipped_unstable,
                skipped_ignored: scanned.skipped_ignored,
                new_blobs: 0,
                dedup_blobs: 0,
                duration_ms: start.elapsed().as_millis() as u64,
            });
        }

        // Single-pass ingest in `scan_directory_for_snapshot` already streamed new blobs to CAS in parallel;
        // verify any cached-hash files whose CAS blob may have been deleted externally, in parallel.
        let new_blobs_cnt = AtomicUsize::new(scanned.newly_stored_blobs);
        let dedup_blobs_cnt = AtomicUsize::new(scanned.dedup_stored_blobs);
        let missing_cached: Vec<&ScannedSnapFile> = scanned
            .files
            .iter()
            .filter(|f| !f.metadata_only && !f.ingested_this_pass)
            .collect();
        if !missing_cached.is_empty() {
            let mut need_copy: Vec<&ScannedSnapFile> = Vec::new();
            for f in missing_cached {
                if let Ok(dest) = self.blob_path(&f.sha256) {
                    if dest.is_file() {
                        dedup_blobs_cnt.fetch_add(1, Ordering::Relaxed);
                    } else {
                        need_copy.push(f);
                    }
                }
            }
            if !need_copy.is_empty() {
                let pool = rayon::ThreadPoolBuilder::new()
                    .num_threads(6)
                    .build()
                    .map_err(|e| KernelError::Internal(format!("thread pool error: {e}")))?;
                let copy_results: Vec<KernelResult<bool>> = pool.install(|| {
                    need_copy
                        .into_par_iter()
                        .map(|f| self.store_blob_if_missing(&f.abs_path, &f.sha256))
                        .collect()
                });
                for r in copy_results {
                    if r? {
                        new_blobs_cnt.fetch_add(1, Ordering::Relaxed);
                    } else {
                        dedup_blobs_cnt.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }
        let new_blobs = new_blobs_cnt.load(Ordering::Relaxed);
        let dedup_blobs = dedup_blobs_cnt.load(Ordering::Relaxed);

        let counts = count_diff_stats(&diff_items);
        let total_files = scanned.files.len();
        let total_bytes: u64 = scanned.files.iter().map(|f| f.size_bytes).sum();
        let now = Utc::now().timestamp_millis();
        let label = rev_id.clone();

        let mut conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let tx = conn
            .transaction()
            .map_err(|e| KernelError::Internal(format!("begin snapshot tx failed: {e}")))?;

        tx.execute(
            "INSERT INTO revisions
                (id, workspace_id, seq_no, label, note, trigger_kind, created_ms,
                 total_files, total_bytes, added_count, modified_count, deleted_count, renamed_count)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                rev_id,
                workspace_id,
                next_seq,
                label,
                note.trim(),
                trigger_kind,
                now,
                total_files as i64,
                total_bytes as i64,
                counts["added"] as i64,
                counts["modified"] as i64,
                counts["deleted"] as i64,
                counts["renamed"] as i64,
            ],
        )
        .map_err(|e| KernelError::Internal(format!("insert revision failed: {e}")))?;

        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO revision_entries
                        (revision_id, workspace_id, rel_path, sha256, kind, mime_type,
                         size_bytes, modified_ms, width, height, metadata_only)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                )
                .map_err(|e| KernelError::Internal(e.to_string()))?;

            for f in &scanned.files {
                stmt.execute(params![
                    rev_id,
                    workspace_id,
                    f.rel_path,
                    f.sha256,
                    asset_kind_str(f.kind),
                    f.mime_type,
                    f.size_bytes as i64,
                    f.modified_ms,
                    f.width.map(|v| v as i64),
                    f.height.map(|v| v as i64),
                    if f.metadata_only { 1i64 } else { 0i64 },
                ])
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            }
        }

        // Set initial baseline automatically on first snapshot
        let is_baseline = if cfg.baseline_rev_id.is_none() {
            tx.execute(
                "UPDATE snapshot_workspaces SET baseline_rev_id = ?1, updated_ms = ?2 WHERE workspace_id = ?3",
                params![rev_id, now, workspace_id],
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
            true
        } else {
            false
        };

        tx.commit()
            .map_err(|e| KernelError::Internal(format!("commit snapshot tx failed: {e}")))?;

        Ok(SnapshotCreateResult {
            created: true,
            revision: Some(RevisionSummary {
                id: rev_id,
                workspace_id: workspace_id.to_string(),
                seq_no: next_seq,
                label,
                note: note.trim().to_string(),
                trigger_kind: trigger_kind.to_string(),
                created_ms: now,
                is_baseline,
                total_files,
                total_bytes,
                added: counts["added"],
                modified: counts["modified"],
                deleted: counts["deleted"],
                renamed: counts["renamed"],
            }),
            skipped_unstable: scanned.skipped_unstable,
            skipped_ignored: scanned.skipped_ignored,
            new_blobs,
            dedup_blobs,
            duration_ms: start.elapsed().as_millis() as u64,
        })
    }

    /// Hydrates a `metadata_only` large file from `source_root` into CAS on demand.
    pub fn hydrate_entry(
        &self,
        workspace_id: &str,
        rev_id: &str,
        rel_path: &str,
        source_root: &Path,
    ) -> KernelResult<AssetEntry> {
        let norm = rel_path.replace('\\', "/");
        let full = source_root.join(&norm);
        if !full.is_file() {
            return Err(KernelError::AssetNotFound(format!(
                "源文件不存在，无法补拉实体: {}",
                full.display()
            )));
        }
        let sha256 = hash_file_sha256(&full)?;
        self.store_blob_if_missing(&full, &sha256)?;
        let meta = fs::metadata(&full)?;
        let size_bytes = meta.len();
        let modified_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
        let ext = extension_lower(&norm);
        let dims = probe_dimensions_fast(&full, &ext);
        let (kind, mime_type) = classify_asset(&norm);

        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        conn.execute(
            "UPDATE revision_entries
             SET sha256 = ?1, size_bytes = ?2, modified_ms = ?3, width = ?4, height = ?5, metadata_only = 0
             WHERE workspace_id = ?6 AND revision_id = ?7 AND rel_path = ?8",
            params![
                sha256,
                size_bytes as i64,
                modified_ms,
                dims.map(|d| d.0 as i64),
                dims.map(|d| d.1 as i64),
                workspace_id,
                rev_id,
                norm,
            ],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;

        Ok(AssetEntry {
            asset_ref: AssetRef {
                workspace_id: workspace_id.to_string(),
                rel_path: norm,
                revision_id: Some(rev_id.to_string()),
                content_hash: Some(sha256.clone()),
                locator: AssetLocator::Cas {
                    vault_id: workspace_id.to_string(),
                    sha256,
                },
            },
            kind,
            mime_type: mime_type.to_string(),
            size_bytes,
            modified_ms,
            width: dims.map(|d| d.0),
            height: dims.map(|d| d.1),
            metadata_only: false,
            extra: BTreeMap::new(),
        })
    }

    /// Lists single-slot CAS large-file cache records for a workspace keyed by normalized `rel_path`.
    pub fn list_large_cache_map(
        &self,
        workspace_id: &str,
    ) -> KernelResult<HashMap<String, LargeFileCacheRecord>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, sha256, size_bytes, modified_ms, cached_ms
                 FROM large_file_cache
                 WHERE workspace_id = ?1",
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id], |r| {
                Ok(LargeFileCacheRecord {
                    workspace_id: workspace_id.to_string(),
                    rel_path: r.get(0)?,
                    sha256: r.get(1)?,
                    size_bytes: r.get::<_, i64>(2)?.max(0) as u64,
                    modified_ms: r.get(3)?,
                    cached_ms: r.get(4)?,
                })
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let mut map = HashMap::new();
        for row in rows {
            let rec = row.map_err(|e| KernelError::Internal(e.to_string()))?;
            map.insert(rec.rel_path.clone(), rec);
        }
        Ok(map)
    }

    fn is_sha_referenced_locked(conn: &Connection, sha256: &str) -> KernelResult<bool> {
        let in_rev: bool = conn
            .query_row(
                "SELECT 1 FROM revision_entries WHERE metadata_only = 0 AND sha256 = ?1 LIMIT 1",
                params![sha256],
                |_| Ok(true),
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?
            .unwrap_or(false);
        if in_rev {
            return Ok(true);
        }
        let in_large: bool = conn
            .query_row(
                "SELECT 1 FROM large_file_cache WHERE sha256 = ?1 LIMIT 1",
                params![sha256],
                |_| Ok(true),
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?
            .unwrap_or(false);
        Ok(in_large)
    }

    /// Downloads or refreshes a large file into the single-slot CAS cache without creating historical versions.
    ///
    /// - If the source file's `(size_bytes, modified_ms)` matches the cached record and the CAS blob is present
    ///   (and `force == false`), returns immediately with `status = "up_to_date"` and zero copy.
    /// - Otherwise streams the source file into `objects/` while computing SHA-256 and emitting progress callbacks,
    ///   atomically updates the single slot for `(workspace_id, rel_path)`, and immediately deletes the previous
    ///   blob if no snapshot or other workspace still references it.
    pub fn cache_large_file_with_progress<F>(
        &self,
        workspace_id: &str,
        rel_path: &str,
        source_root: &Path,
        threshold_mb: u64,
        force: bool,
        mut on_progress: F,
    ) -> KernelResult<LargeFileCacheResult>
    where
        F: FnMut(u64, u64, &str),
    {
        let start = Instant::now();
        let norm = rel_path.replace('\\', "/");
        let full = source_root.join(&norm);
        if !full.is_file() {
            return Err(KernelError::AssetNotFound(format!(
                "源文件不存在或无法访问（如 NAS 离线）: {}",
                full.display()
            )));
        }

        let meta = fs::metadata(&full)?;
        let size_bytes = meta.len();
        let modified_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
        let ext = extension_lower(&norm);
        let (kind, mime_type) = classify_asset(&norm);

        let existing: Option<LargeFileCacheRecord> = {
            let conn = self
                .conn
                .lock()
                .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
            conn.query_row(
                "SELECT sha256, size_bytes, modified_ms, cached_ms
                 FROM large_file_cache
                 WHERE workspace_id = ?1 AND rel_path = ?2",
                params![workspace_id, norm],
                |r| {
                    Ok(LargeFileCacheRecord {
                        workspace_id: workspace_id.to_string(),
                        rel_path: norm.clone(),
                        sha256: r.get(0)?,
                        size_bytes: r.get::<_, i64>(1)?.max(0) as u64,
                        modified_ms: r.get(2)?,
                        cached_ms: r.get(3)?,
                    })
                },
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?
        };

        if !force {
            if let Some(ref cur) = existing {
                if cur.size_bytes == size_bytes && cur.modified_ms == modified_ms {
                    if let Ok(blob) = self.resolve_cas_blob(&cur.sha256) {
                        on_progress(size_bytes, size_bytes, "up_to_date");
                        let dims = probe_dimensions_fast(&blob, &ext);
                        let mut extra = BTreeMap::new();
                        extra.insert("largeCacheState".into(), serde_json::json!("cached"));
                        extra.insert("largeCacheSha256".into(), serde_json::json!(cur.sha256));
                        extra.insert("largeCacheThresholdMb".into(), serde_json::json!(threshold_mb));
                        extra.insert("largeCacheCachedMs".into(), serde_json::json!(cur.cached_ms));
                        return Ok(LargeFileCacheResult {
                            status: "up_to_date".into(),
                            entry: AssetEntry {
                                asset_ref: AssetRef {
                                    workspace_id: workspace_id.to_string(),
                                    rel_path: norm,
                                    revision_id: None,
                                    content_hash: Some(cur.sha256.clone()),
                                    locator: AssetLocator::Cas {
                                        vault_id: workspace_id.to_string(),
                                        sha256: cur.sha256.clone(),
                                    },
                                },
                                kind,
                                mime_type: mime_type.to_string(),
                                size_bytes,
                                modified_ms,
                                width: dims.map(|d| d.0),
                                height: dims.map(|d| d.1),
                                metadata_only: false,
                                extra,
                            },
                            old_sha_removed: false,
                            freed_bytes: 0,
                            duration_ms: start.elapsed().as_millis() as u64,
                        });
                    }
                }
            }
        }

        // Stream source -> temp file inside objects/ while hashing SHA-256 and reporting progress
        on_progress(0, size_bytes, "copying");
        fs::create_dir_all(&self.objects_dir)?;
        let tmp_path = self
            .objects_dir
            .join(format!("large_cache_{}.tmp", Uuid::new_v4().simple()));

        let copy_res: KernelResult<String> = (|| {
            let mut reader = BufReader::with_capacity(512 * 1024, File::open(&full)?);
            let out_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            let mut writer = BufWriter::with_capacity(512 * 1024, out_file);
            let mut hasher = Sha256::new();
            let mut buf = vec![0u8; 512 * 1024];
            let mut copied: u64 = 0;
            let mut last_emit = Instant::now();

            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                let slice = &buf[..n];
                hasher.update(slice);
                writer.write_all(slice)?;
                copied = copied.saturating_add(n as u64);
                if last_emit.elapsed() >= Duration::from_millis(75) || copied >= size_bytes {
                    on_progress(copied.min(size_bytes.max(copied)), size_bytes.max(copied), "copying");
                    last_emit = Instant::now();
                }
            }
            writer.flush()?;
            Ok(hex::encode(hasher.finalize()))
        })();

        let sha256 = match copy_res {
            Ok(h) => h,
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                on_progress(0, size_bytes, "error");
                return Err(e);
            }
        };

        on_progress(size_bytes, size_bytes, "finalizing");

        let dest = self.blob_path(&sha256)?;
        if dest.is_file() {
            let _ = fs::remove_file(&tmp_path);
        } else {
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)?;
            }
            if let Err(e) = fs::rename(&tmp_path, &dest) {
                let _ = fs::remove_file(&tmp_path);
                if !dest.is_file() {
                    return Err(e.into());
                }
            }
        }

        let now = Utc::now().timestamp_millis();
        let (prev_sha_to_maybe_remove, status): (Option<(String, u64)>, String) = {
            let conn = self
                .conn
                .lock()
                .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
            let prev: Option<(String, i64)> = conn
                .query_row(
                    "SELECT sha256, size_bytes FROM large_file_cache WHERE workspace_id = ?1 AND rel_path = ?2",
                    params![workspace_id, norm],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| KernelError::Internal(e.to_string()))?;

            conn.execute(
                "INSERT INTO large_file_cache
                    (workspace_id, rel_path, sha256, size_bytes, modified_ms, cached_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(workspace_id, rel_path) DO UPDATE SET
                    sha256 = excluded.sha256,
                    size_bytes = excluded.size_bytes,
                    modified_ms = excluded.modified_ms,
                    cached_ms = excluded.cached_ms",
                params![workspace_id, norm, sha256, size_bytes as i64, modified_ms, now],
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;

            let st = if prev.is_some() {
                "updated".to_string()
            } else {
                "downloaded".to_string()
            };

            let candidate = match prev {
                Some((old_sha, old_sz)) if old_sha != sha256 => {
                    if !Self::is_sha_referenced_locked(&conn, &old_sha)? {
                        Some((old_sha, old_sz.max(0) as u64))
                    } else {
                        None
                    }
                }
                _ => None,
            };
            (candidate, st)
        };

        let mut old_sha_removed = false;
        let mut freed_bytes = 0u64;
        if let Some((old_sha, old_sz)) = prev_sha_to_maybe_remove {
            if let Ok(old_path) = self.blob_path(&old_sha) {
                if old_path.is_file() && fs::remove_file(&old_path).is_ok() {
                    old_sha_removed = true;
                    freed_bytes = old_sz;
                }
            }
        }

        let dims = probe_dimensions_fast(&dest, &ext);
        let mut extra = BTreeMap::new();
        extra.insert("largeCacheState".into(), serde_json::json!("cached"));
        extra.insert("largeCacheSha256".into(), serde_json::json!(sha256));
        extra.insert("largeCacheThresholdMb".into(), serde_json::json!(threshold_mb));
        extra.insert("largeCacheCachedMs".into(), serde_json::json!(now));

        on_progress(size_bytes, size_bytes, "done");

        Ok(LargeFileCacheResult {
            status,
            entry: AssetEntry {
                asset_ref: AssetRef {
                    workspace_id: workspace_id.to_string(),
                    rel_path: norm,
                    revision_id: None,
                    content_hash: Some(sha256.clone()),
                    locator: AssetLocator::Cas {
                        vault_id: workspace_id.to_string(),
                        sha256,
                    },
                },
                kind,
                mime_type: mime_type.to_string(),
                size_bytes,
                modified_ms,
                width: dims.map(|d| d.0),
                height: dims.map(|d| d.1),
                metadata_only: false,
                extra,
            },
            old_sha_removed,
            freed_bytes,
            duration_ms: start.elapsed().as_millis() as u64,
        })
    }

    /// Removes entries from `large_file_cache` (single file, whole workspace, or all workspaces)
    /// and immediately deletes any CAS blobs that are no longer referenced by any snapshot or cache entry.
    pub fn evict_large_cache(
        &self,
        workspace_id: Option<&str>,
        rel_path: Option<&str>,
    ) -> KernelResult<LargeCacheEvictReport> {
        let (evicted_entries, unreferenced_shas): (usize, Vec<String>) = {
            let conn = self
                .conn
                .lock()
                .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
            let candidates: Vec<String> = match (workspace_id, rel_path) {
                (Some(ws), Some(rel)) => {
                    let norm = rel.replace('\\', "/");
                    let mut stmt = conn
                        .prepare("SELECT sha256 FROM large_file_cache WHERE workspace_id = ?1 AND rel_path = ?2")
                        .map_err(|e| KernelError::Internal(e.to_string()))?;
                    let rows = stmt
                        .query_map(params![ws, norm], |r| r.get::<_, String>(0))
                        .map_err(|e| KernelError::Internal(e.to_string()))?;
                    rows.filter_map(|r| r.ok()).collect()
                }
                (Some(ws), None) => {
                    let mut stmt = conn
                        .prepare("SELECT DISTINCT sha256 FROM large_file_cache WHERE workspace_id = ?1")
                        .map_err(|e| KernelError::Internal(e.to_string()))?;
                    let rows = stmt
                        .query_map(params![ws], |r| r.get::<_, String>(0))
                        .map_err(|e| KernelError::Internal(e.to_string()))?;
                    rows.filter_map(|r| r.ok()).collect()
                }
                (None, _) => {
                    let mut stmt = conn
                        .prepare("SELECT DISTINCT sha256 FROM large_file_cache")
                        .map_err(|e| KernelError::Internal(e.to_string()))?;
                    let rows = stmt
                        .query_map([], |r| r.get::<_, String>(0))
                        .map_err(|e| KernelError::Internal(e.to_string()))?;
                    rows.filter_map(|r| r.ok()).collect()
                }
            };

            let evicted = match (workspace_id, rel_path) {
                (Some(ws), Some(rel)) => {
                    let norm = rel.replace('\\', "/");
                    conn.execute(
                        "DELETE FROM large_file_cache WHERE workspace_id = ?1 AND rel_path = ?2",
                        params![ws, norm],
                    )
                    .map_err(|e| KernelError::Internal(e.to_string()))?
                }
                (Some(ws), None) => conn
                    .execute(
                        "DELETE FROM large_file_cache WHERE workspace_id = ?1",
                        params![ws],
                    )
                    .map_err(|e| KernelError::Internal(e.to_string()))?,
                (None, _) => conn
                    .execute("DELETE FROM large_file_cache", [])
                    .map_err(|e| KernelError::Internal(e.to_string()))?,
            };

            let mut to_remove = Vec::new();
            for sha in candidates {
                if !Self::is_sha_referenced_locked(&conn, &sha)? {
                    to_remove.push(sha);
                }
            }
            (evicted, to_remove)
        };

        let mut removed_blobs = 0usize;
        let mut reclaimed_bytes = 0u64;
        for sha in unreferenced_shas {
            if let Ok(p) = self.blob_path(&sha) {
                if p.is_file() {
                    let sz = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    if fs::remove_file(&p).is_ok() {
                        removed_blobs += 1;
                        reclaimed_bytes += sz;
                    }
                }
            }
        }

        Ok(LargeCacheEvictReport {
            evicted_entries,
            removed_blobs,
            reclaimed_bytes,
        })
    }

    pub fn storage_stats(&self, workspace_id: &str) -> KernelResult<SnapshotStats> {
        let revs = self.list_revisions_sync(workspace_id)?;
        let baseline_rev_id = self.get_baseline_sync(workspace_id)?;
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let (cas_blob_count, cas_total_bytes): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0)
                 FROM (
                     SELECT DISTINCT sha256, size_bytes
                     FROM revision_entries
                     WHERE workspace_id = ?1 AND metadata_only = 0
                 )",
                params![workspace_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        Ok(SnapshotStats {
            workspace_id: workspace_id.to_string(),
            revision_count: revs.len(),
            baseline_rev_id,
            cas_blob_count: cas_blob_count.max(0) as usize,
            cas_total_bytes: cas_total_bytes.max(0) as u64,
        })
    }

    pub fn checkpoint_wal(&self) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }

    fn referenced_blobs_map(&self) -> KernelResult<HashMap<String, u64>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                "SELECT sha256, MAX(size_bytes) FROM (
                     SELECT sha256, size_bytes
                     FROM revision_entries
                     WHERE metadata_only = 0 AND sha256 NOT LIKE 'meta:%' AND length(sha256) >= 4
                     UNION ALL
                     SELECT sha256, size_bytes
                     FROM large_file_cache
                     WHERE sha256 NOT LIKE 'meta:%' AND length(sha256) >= 4
                 )
                 GROUP BY sha256",
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                let sha: String = r.get(0)?;
                let sz: i64 = r.get(1)?;
                Ok((sha, sz.max(0) as u64))
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let mut map = HashMap::new();
        for row in rows {
            let (sha, sz) = row.map_err(|e| KernelError::Internal(e.to_string()))?;
            map.insert(sha, sz);
        }
        Ok(map)
    }

    /// Scans `objects/` on disk vs referenced `revision_entries` and `large_file_cache` across all workspaces.
    pub fn inspect_storage_health(&self) -> KernelResult<CasStorageHealth> {
        let referenced = self.referenced_blobs_map()?;
        let (snapshot_blobs, snapshot_bytes, large_cache_files, large_cache_bytes): (
            usize,
            u64,
            usize,
            u64,
        ) = {
            let conn = self
                .conn
                .lock()
                .map_err(|_| KernelError::Internal("snapshot db lock poisoned".into()))?;
            let (snap_cnt, snap_bytes): (i64, i64) = conn
                .query_row(
                    "SELECT COUNT(*), COALESCE(SUM(sz), 0) FROM (
                         SELECT sha256, MAX(size_bytes) AS sz
                         FROM revision_entries
                         WHERE metadata_only = 0 AND sha256 NOT LIKE 'meta:%' AND length(sha256) >= 4
                         GROUP BY sha256
                     )",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap_or((0, 0));
            let (cnt, bytes): (i64, i64) = conn
                .query_row(
                    "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM large_file_cache",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap_or((0, 0));
            (
                snap_cnt.max(0) as usize,
                snap_bytes.max(0) as u64,
                cnt.max(0) as usize,
                bytes.max(0) as u64,
            )
        };
        let referenced_blobs = referenced.len();
        let referenced_bytes: u64 = referenced.values().copied().sum();

        let mut present: HashSet<String> = HashSet::with_capacity(referenced_blobs);
        let mut disk_files = 0usize;
        let mut disk_bytes = 0u64;
        let mut orphan_files = 0usize;
        let mut orphan_bytes = 0u64;

        let obj_root = &self.objects_dir;
        if obj_root.exists() {
            for entry in WalkDir::new(obj_root).into_iter().flatten() {
                if !entry.file_type().is_file() {
                    continue;
                }
                let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                disk_files += 1;
                disk_bytes += sz;
                let fname = entry.file_name().to_string_lossy().to_string();
                if referenced.contains_key(&fname) {
                    present.insert(fname);
                } else {
                    orphan_files += 1;
                    orphan_bytes += sz;
                }
            }
        }

        let missing_blobs = referenced
            .keys()
            .filter(|sha| !present.contains(*sha))
            .count();

        Ok(CasStorageHealth {
            referenced_blobs,
            referenced_bytes,
            snapshot_blobs,
            snapshot_bytes,
            disk_files,
            disk_bytes,
            orphan_files,
            orphan_bytes,
            missing_blobs,
            large_cache_files,
            large_cache_bytes,
        })
    }

    /// Verifies CAS object integrity (presence + byte size, and optionally full SHA-256 re-hash).
    pub fn verify_cas(&self, full_hash: bool) -> KernelResult<CasVerifyReport> {
        let start = Instant::now();
        let referenced = self.referenced_blobs_map()?;
        let checked_blobs = referenced.len();
        let mut ok_blobs = 0usize;
        let mut missing_blobs = Vec::new();
        let mut corrupted_blobs = Vec::new();

        for (sha, expected_size) in &referenced {
            let Ok(path) = self.blob_path(sha) else {
                corrupted_blobs.push(sha.clone());
                continue;
            };
            let Ok(meta) = fs::metadata(&path) else {
                missing_blobs.push(sha.clone());
                continue;
            };
            if !meta.is_file() {
                missing_blobs.push(sha.clone());
                continue;
            }
            if meta.len() != *expected_size {
                corrupted_blobs.push(sha.clone());
                continue;
            }
            if full_hash {
                match hash_file_sha256(&path) {
                    Ok(actual) if actual == *sha => ok_blobs += 1,
                    _ => corrupted_blobs.push(sha.clone()),
                }
            } else {
                ok_blobs += 1;
            }
        }

        let mut orphan_files = 0usize;
        let mut orphan_bytes = 0u64;
        let obj_root = &self.objects_dir;
        if obj_root.exists() {
            for entry in WalkDir::new(obj_root).into_iter().flatten() {
                if !entry.file_type().is_file() {
                    continue;
                }
                let fname = entry.file_name().to_string_lossy();
                if !referenced.contains_key(fname.as_ref()) {
                    orphan_files += 1;
                    orphan_bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
                }
            }
        }

        missing_blobs.sort();
        corrupted_blobs.sort();

        Ok(CasVerifyReport {
            full_hash,
            checked_blobs,
            ok_blobs,
            missing_blobs,
            corrupted_blobs,
            orphan_files,
            orphan_bytes,
            duration_ms: start.elapsed().as_millis() as u64,
        })
    }

    /// Removes unreferenced orphan blobs and leftover `.tmp` files from `objects/` safely.
    pub fn gc_orphans(&self) -> KernelResult<CasGcReport> {
        let start = Instant::now();
        let referenced = self.referenced_blobs_map()?;
        let mut removed_files = 0usize;
        let mut reclaimed_bytes = 0u64;
        let mut remaining_files = 0usize;
        let mut remaining_bytes = 0u64;
        let mut dirs: Vec<PathBuf> = Vec::new();

        let obj_root = &self.objects_dir;
        if obj_root.exists() {
            for entry in WalkDir::new(obj_root).into_iter().flatten() {
                let p = entry.path().to_path_buf();
                if entry.file_type().is_dir() {
                    if p != *obj_root {
                        dirs.push(p);
                    }
                    continue;
                }
                if !entry.file_type().is_file() {
                    continue;
                }
                let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                let fname = entry.file_name().to_string_lossy();
                if referenced.contains_key(fname.as_ref()) {
                    remaining_files += 1;
                    remaining_bytes += sz;
                } else if fs::remove_file(&p).is_ok() {
                    removed_files += 1;
                    reclaimed_bytes += sz;
                } else {
                    remaining_files += 1;
                    remaining_bytes += sz;
                }
            }
            // Remove empty shard directories deepest-first
            dirs.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
            for d in dirs {
                let _ = fs::remove_dir(&d);
            }
        }

        let _ = self.checkpoint_wal();

        Ok(CasGcReport {
            removed_files,
            reclaimed_bytes,
            remaining_files,
            remaining_bytes,
            duration_ms: start.elapsed().as_millis() as u64,
        })
    }
}

impl From<RevisionSummary> for SnapshotRevisionBrief {
    fn from(r: RevisionSummary) -> Self {
        Self {
            id: r.id,
            workspace_id: r.workspace_id,
            seq_no: r.seq_no,
            label: r.label,
            note: r.note,
            trigger_kind: r.trigger_kind,
            created_ms: r.created_ms,
            is_baseline: r.is_baseline,
            total_files: r.total_files,
            total_bytes: r.total_bytes,
            added: r.added,
            modified: r.modified,
            deleted: r.deleted,
            renamed: r.renamed,
        }
    }
}

impl SnapshotService for SnapshotEngine {
    fn sync_workspace_settings(
        &self,
        workspace_id: &str,
        settings: SnapshotAttachSettings,
    ) -> KernelResult<()> {
        let mut cfg = self.get_config(workspace_id)?;
        cfg.large_file_threshold_mb = settings.large_file_threshold_mb;
        cfg.stability_window_secs = settings.stability_window_secs;
        if !settings.ignore_globs.is_empty() {
            cfg.ignore_globs = settings.ignore_globs;
        }
        self.attach_workspace(cfg)?;
        Ok(())
    }

    fn preview_changes(
        &self,
        workspace_id: &str,
        root: &Path,
        force_strict: bool,
    ) -> KernelResult<SnapshotPreviewSummary> {
        let p = self.scan_preview(workspace_id, root, force_strict)?;
        Ok(SnapshotPreviewSummary {
            has_changes: p.has_changes,
            added: p.added,
            modified: p.modified,
            deleted: p.deleted,
            renamed: p.renamed,
            skipped_unstable: p.skipped_unstable,
        })
    }

    fn ingest_snapshot(
        &self,
        workspace_id: &str,
        root: &Path,
        note: &str,
        trigger_kind: &str,
        force_strict: bool,
        allow_empty_diff: bool,
    ) -> KernelResult<SnapshotIngestOutcome> {
        let res = self.create_snapshot(
            workspace_id,
            root,
            note,
            trigger_kind,
            force_strict,
            allow_empty_diff,
        )?;
        Ok(SnapshotIngestOutcome {
            created: res.created,
            revision: res.revision.map(SnapshotRevisionBrief::from),
            skipped_unstable: res.skipped_unstable,
        })
    }

    fn resolve_cas_blob(&self, sha256: &str) -> KernelResult<PathBuf> {
        SnapshotEngine::resolve_cas_blob(self, sha256)
    }

    fn list_revision_ids(&self, workspace_id: &str) -> KernelResult<Vec<(String, String)>> {
        let revs = self.list_revisions_sync(workspace_id)?;
        Ok(revs.into_iter().map(|r| (r.id, r.label)).collect())
    }

    fn list_revision_entries(
        &self,
        workspace_id: &str,
        rev_id: &str,
        root_hint: Option<&Path>,
    ) -> KernelResult<Vec<AssetEntry>> {
        SnapshotEngine::list_revision_entries(self, workspace_id, rev_id, root_hint)
    }

    fn diff_revisions(
        &self,
        workspace_id: &str,
        from_rev: &str,
        to_rev: &str,
        root_hint: Option<&Path>,
    ) -> KernelResult<(Option<String>, String, Vec<DiffEntry>)> {
        let d = self.diff_revisions_sync(workspace_id, from_rev, to_rev, root_hint)?;
        Ok((d.from_rev.map(|r| r.id), d.to_rev.id, d.items))
    }

    fn effective_large_threshold_mb(&self, ws: &WorkspaceConfig) -> u64 {
        if let Some(mb) = ws
            .settings
            .get("largeFileThresholdMb")
            .and_then(|v| v.as_u64())
        {
            if mb > 0 {
                return mb;
            }
        }
        if ws.version_provider.is_some() {
            if let Ok(cfg) = self.get_config(&ws.id) {
                if cfg.large_file_threshold_mb > 0 {
                    return cfg.large_file_threshold_mb;
                }
            }
        }
        50
    }

    fn annotate_large_cache(&self, ws: &WorkspaceConfig, entries: &mut [AssetEntry]) {
        let threshold_mb = self.effective_large_threshold_mb(ws);
        let threshold_bytes = threshold_mb.saturating_mul(1024 * 1024);
        let cached_map = self.list_large_cache_map(&ws.id).unwrap_or_default();

        for entry in entries.iter_mut() {
            let rel = &entry.asset_ref.rel_path;
            let is_large = threshold_bytes > 0 && entry.size_bytes >= threshold_bytes;
            if let Some(rec) = cached_map.get(rel) {
                let blob_ok = self
                    .resolve_cas_blob(&rec.sha256)
                    .map(|p| p.is_file())
                    .unwrap_or(false);
                if blob_ok
                    && rec.size_bytes == entry.size_bytes
                    && rec.modified_ms == entry.modified_ms
                {
                    entry.asset_ref.locator = AssetLocator::Cas {
                        vault_id: ws.id.clone(),
                        sha256: rec.sha256.clone(),
                    };
                    entry.asset_ref.content_hash = Some(rec.sha256.clone());
                    entry
                        .extra
                        .insert("largeCacheState".into(), serde_json::json!("cached"));
                    entry
                        .extra
                        .insert("largeCacheSha256".into(), serde_json::json!(rec.sha256));
                    entry
                        .extra
                        .insert("largeCacheThresholdMb".into(), serde_json::json!(threshold_mb));
                    entry
                        .extra
                        .insert("largeCacheCachedMs".into(), serde_json::json!(rec.cached_ms));
                } else if blob_ok {
                    entry
                        .extra
                        .insert("largeCacheState".into(), serde_json::json!("stale"));
                    entry
                        .extra
                        .insert("largeCacheSha256".into(), serde_json::json!(rec.sha256));
                    entry
                        .extra
                        .insert("largeCacheThresholdMb".into(), serde_json::json!(threshold_mb));
                    entry
                        .extra
                        .insert("largeCacheCachedMs".into(), serde_json::json!(rec.cached_ms));
                } else if is_large {
                    entry
                        .extra
                        .insert("largeCacheState".into(), serde_json::json!("uncached"));
                    entry
                        .extra
                        .insert("largeCacheThresholdMb".into(), serde_json::json!(threshold_mb));
                }
            } else if is_large {
                entry
                    .extra
                    .insert("largeCacheState".into(), serde_json::json!("uncached"));
                entry
                    .extra
                    .insert("largeCacheThresholdMb".into(), serde_json::json!(threshold_mb));
            }
        }
    }

    fn cache_large_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
        source_root: &Path,
        threshold_mb: u64,
        force: bool,
        on_progress: &(dyn Fn(u64, u64, &str) + Send + Sync),
    ) -> KernelResult<serde_json::Value> {
        let res = self.cache_large_file_with_progress(
            workspace_id,
            rel_path,
            source_root,
            threshold_mb,
            force,
            |copied, total, phase| on_progress(copied, total, phase),
        )?;
        serde_json::to_value(res).map_err(|e| KernelError::Internal(e.to_string()))
    }

    fn evict_large_cache(
        &self,
        workspace_id: Option<&str>,
        rel_path: Option<&str>,
    ) -> KernelResult<serde_json::Value> {
        let report = SnapshotEngine::evict_large_cache(self, workspace_id, rel_path)?;
        serde_json::to_value(report).map_err(|e| KernelError::Internal(e.to_string()))
    }

    fn delete_workspace_data(&self, workspace_id: &str) -> KernelResult<()> {
        SnapshotEngine::delete_workspace_data(self, workspace_id)
    }
}

fn format_bytes_human(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

impl StorageContributor for SnapshotEngine {
    fn contributor_id(&self) -> &'static str {
        "cas-snapshots"
    }

    fn plugin_id(&self) -> &'static str {
        "vexel.versioning"
    }

    fn checkpoint_wal(&self) -> KernelResult<()> {
        SnapshotEngine::checkpoint_wal(self)
    }

    fn inspect_storage(&self) -> KernelResult<StorageContributorReport> {
        let health = self.inspect_storage_health()?;
        let db_bytes = fs::metadata(self.root_dir().join("snapshots.db"))
            .map(|m| m.len())
            .unwrap_or(0);
        let orphan_suffix = if health.orphan_files > 0 {
            format!("，含 {} 个孤立文件", health.orphan_files)
        } else {
            String::new()
        };
        let residual_summary = format!("{} 个快照对象{}", health.snapshot_blobs, orphan_suffix);
        let residual_detail = "检测到数据目录的 snapshots/objects 中仍保留此前创建的历史快照文件。如需查看版本时间轴或执行完整校验，可在插件管理器重新启用版本插件。".to_string();

        let metrics = vec![StorageMetricCard {
            id: "large-cache".into(),
            label: "大文件本地缓存".into(),
            bytes: health.large_cache_bytes,
            subtitle: format!(
                "{} 项单槽缓存 · 大 PSD / 远端大文件本地副本",
                health.large_cache_files
            ),
            action_id: Some("clear_large_cache".into()),
            action_label: Some("清理缓存".into()),
            action_disabled: health.large_cache_files == 0,
        }];

        let mut residual_actions = Vec::new();
        if health.orphan_files > 0 {
            let orphan_fmt = format_bytes_human(health.orphan_bytes);
            residual_actions.push(StorageContributorAction {
                id: "gc_orphans".into(),
                label: format!("回收孤立历史对象 ({} · {})", health.orphan_files, orphan_fmt),
                danger: true,
                confirm_title: Some("确认回收孤立历史对象".into()),
                confirm_description: Some(format!(
                    "即将删除 {} 个未被任何历史快照引用的孤立对象文件，预计释放 {}。现有大文件本地缓存不受影响。",
                    health.orphan_files, orphan_fmt
                )),
            });
        }

        let details = serde_json::to_value(&health).unwrap_or(serde_json::Value::Null);

        Ok(StorageContributorReport {
            id: self.contributor_id().into(),
            plugin_id: self.plugin_id().into(),
            label: "已停用版本插件的历史快照数据".into(),
            disk_bytes: health.disk_bytes,
            db_bytes,
            has_residual_data: health.snapshot_blobs > 0
                || health.snapshot_bytes > 0
                || health.orphan_files > 0,
            residual_bytes: health.snapshot_bytes + health.orphan_bytes,
            residual_summary,
            residual_detail,
            metrics,
            residual_actions,
            details,
        })
    }

    fn run_storage_action(
        &self,
        action: &str,
        _payload: serde_json::Value,
    ) -> KernelResult<serde_json::Value> {
        match action {
            "clear_large_cache" => {
                let rep = self.evict_large_cache(None, None)?;
                let message = format!(
                    "已清理 {} 项大文件本地缓存（删除 {} 个未引用对象，释放 {}）",
                    rep.evicted_entries,
                    rep.removed_blobs,
                    format_bytes_human(rep.reclaimed_bytes)
                );
                Ok(serde_json::json!({
                    "message": message,
                    "tone": "success",
                    "report": rep,
                }))
            }
            "gc_orphans" => {
                let rep = self.gc_orphans()?;
                let (tone, message) = if rep.removed_files > 0 {
                    (
                        "success",
                        format!(
                            "已回收 {} 个未引用历史对象，释放 {}",
                            rep.removed_files,
                            format_bytes_human(rep.reclaimed_bytes)
                        ),
                    )
                } else {
                    ("info", "暂无可回收的孤立历史对象".to_string())
                };
                Ok(serde_json::json!({
                    "message": message,
                    "tone": tone,
                    "report": rep,
                }))
            }
            other => Err(KernelError::InvalidArgument(format!(
                "unknown storage action 'cas-snapshots.{other}'"
            ))),
        }
    }

    fn on_workspace_removed(&self, workspace_id: &str) -> KernelResult<()> {
        SnapshotEngine::delete_workspace_data(self, workspace_id)
    }
}

#[async_trait]
impl VersionProvider for SnapshotEngine {
    fn provider_id(&self) -> &'static str {
        "snapshot"
    }

    async fn list_revisions(&self, workspace_id: &str) -> KernelResult<Vec<RevisionMeta>> {
        let list = self.list_revisions_sync(workspace_id)?;
        Ok(list
            .into_iter()
            .map(|r| RevisionMeta {
                id: r.id,
                seq_no: Some(r.seq_no),
                label: r.label,
                created_ms: r.created_ms,
                note: r.note,
                is_baseline: r.is_baseline,
            })
            .collect())
    }

    async fn get_baseline(&self, workspace_id: &str) -> KernelResult<Option<String>> {
        self.get_baseline_sync(workspace_id)
    }

    async fn set_baseline(&self, workspace_id: &str, rev_id: &str) -> KernelResult<()> {
        self.set_baseline_sync(workspace_id, rev_id)
    }

    async fn diff(
        &self,
        workspace_id: &str,
        from_selector: &str,
        to_selector: &str,
    ) -> KernelResult<DiffBundle> {
        let res = self.diff_revisions_sync(workspace_id, from_selector, to_selector, None)?;
        Ok(DiffBundle {
            workspace_id: workspace_id.to_string(),
            from_rev: res.from_rev.map(|r| r.id).unwrap_or_else(|| "empty".into()),
            to_rev: res.to_rev.id,
            items: res.items,
        })
    }
}

// ---------------------------------------------------------------------------
// Scanning, Stability Window, and Hashing Helpers
// ---------------------------------------------------------------------------

struct ScannedSnapFile {
    rel_path: String,
    abs_path: PathBuf,
    sha256: String,
    kind: AssetKind,
    mime_type: String,
    size_bytes: u64,
    modified_ms: i64,
    width: Option<u32>,
    height: Option<u32>,
    metadata_only: bool,
    ingested_this_pass: bool,
}

impl ScannedSnapFile {
    fn to_asset_entry(&self, workspace_id: &str, rev_id: Option<&str>) -> AssetEntry {
        let locator = if self.metadata_only || self.sha256.starts_with("meta:") {
            AssetLocator::Disk {
                abs_path: self.abs_path.to_string_lossy().to_string(),
            }
        } else {
            AssetLocator::Cas {
                vault_id: workspace_id.to_string(),
                sha256: self.sha256.clone(),
            }
        };
        AssetEntry {
            asset_ref: AssetRef {
                workspace_id: workspace_id.to_string(),
                rel_path: self.rel_path.clone(),
                revision_id: rev_id.map(|s| s.to_string()),
                content_hash: Some(self.sha256.clone()),
                locator,
            },
            kind: self.kind,
            mime_type: self.mime_type.clone(),
            size_bytes: self.size_bytes,
            modified_ms: self.modified_ms,
            width: self.width,
            height: self.height,
            metadata_only: self.metadata_only,
            extra: BTreeMap::new(),
        }
    }
}

struct ScanBatch {
    files: Vec<ScannedSnapFile>,
    skipped_unstable: usize,
    skipped_ignored: usize,
    newly_stored_blobs: usize,
    dedup_stored_blobs: usize,
}

/// Automatically upgrades legacy `snapshots.db` tables that had single-column `PRIMARY KEY(id)`
/// on `revisions` or `(revision_id, rel_path)` on `revision_entries` to workspace-scoped composite PKs.
fn migrate_legacy_composite_pks(conn: &Connection) -> KernelResult<()> {
    let mut rev_pk_cols = 0usize;
    {
        let mut stmt = conn
            .prepare("PRAGMA table_info(revisions)")
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, i64>(5))
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        for pk in rows.flatten() {
            if pk > 0 {
                rev_pk_cols += 1;
            }
        }
    }

    let mut entry_pk_cols = 0usize;
    {
        let mut stmt = conn
            .prepare("PRAGMA table_info(revision_entries)")
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, i64>(5))
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        for pk in rows.flatten() {
            if pk > 0 {
                entry_pk_cols += 1;
            }
        }
    }

    if rev_pk_cols >= 2 && entry_pk_cols >= 3 {
        return Ok(());
    }

    conn.execute_batch(
        "BEGIN IMMEDIATE;
         CREATE TABLE revisions_v2 (
             id TEXT NOT NULL,
             workspace_id TEXT NOT NULL,
             seq_no INTEGER NOT NULL,
             label TEXT NOT NULL,
             note TEXT NOT NULL DEFAULT '',
             trigger_kind TEXT NOT NULL DEFAULT 'manual',
             created_ms INTEGER NOT NULL,
             total_files INTEGER NOT NULL DEFAULT 0,
             total_bytes INTEGER NOT NULL DEFAULT 0,
             added_count INTEGER NOT NULL DEFAULT 0,
             modified_count INTEGER NOT NULL DEFAULT 0,
             deleted_count INTEGER NOT NULL DEFAULT 0,
             renamed_count INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY(workspace_id, id),
             UNIQUE(workspace_id, seq_no)
         );
         INSERT OR IGNORE INTO revisions_v2 (
             id, workspace_id, seq_no, label, note, trigger_kind, created_ms,
             total_files, total_bytes, added_count, modified_count, deleted_count, renamed_count
         )
         SELECT
             id, workspace_id, seq_no, label, note, trigger_kind, created_ms,
             total_files, total_bytes, added_count, modified_count, deleted_count, renamed_count
         FROM revisions;
         DROP TABLE revisions;
         ALTER TABLE revisions_v2 RENAME TO revisions;

         CREATE TABLE revision_entries_v2 (
             revision_id TEXT NOT NULL,
             workspace_id TEXT NOT NULL,
             rel_path TEXT NOT NULL,
             sha256 TEXT NOT NULL,
             kind TEXT NOT NULL,
             mime_type TEXT NOT NULL,
             size_bytes INTEGER NOT NULL,
             modified_ms INTEGER NOT NULL,
             width INTEGER,
             height INTEGER,
             metadata_only INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY(workspace_id, revision_id, rel_path)
         );
         INSERT OR IGNORE INTO revision_entries_v2 (
             revision_id, workspace_id, rel_path, sha256, kind, mime_type,
             size_bytes, modified_ms, width, height, metadata_only
         )
         SELECT
             revision_id, workspace_id, rel_path, sha256, kind, mime_type,
             size_bytes, modified_ms, width, height, metadata_only
         FROM revision_entries;
         DROP TABLE revision_entries;
         ALTER TABLE revision_entries_v2 RENAME TO revision_entries;

         CREATE INDEX IF NOT EXISTS idx_rev_entries_ws_path
             ON revision_entries(workspace_id, rel_path);
         CREATE INDEX IF NOT EXISTS idx_rev_entries_sha
             ON revision_entries(sha256);
         CREATE INDEX IF NOT EXISTS idx_revisions_ws_seq
             ON revisions(workspace_id, seq_no DESC);
         COMMIT;",
    )
    .map_err(|e| KernelError::Internal(format!("migrate snapshots schema failed: {e}")))?;
    Ok(())
}

/// Streams a source file ONCE: computes SHA-256 while writing a temp file into `objects_dir`,
/// then atomically commits it to `objects/{sha[0..2]}/{sha}` (or removes temp on dedup hit).
/// Returns `(sha256, local_cas_path, newly_stored)`.
fn hash_and_store_blob_single_pass(
    src: &Path,
    objects_dir: &Path,
) -> KernelResult<(String, PathBuf, bool)> {
    let staging_dir = objects_dir.join(".staging");
    fs::create_dir_all(&staging_dir)?;
    let tmp_path = staging_dir.join(format!("{}.tmp", Uuid::new_v4().simple()));

    let src_file = File::open(src)?;
    let mut reader = BufReader::with_capacity(128 * 1024, src_file);
    let tmp_file = File::create(&tmp_path)?;
    let mut writer = BufWriter::with_capacity(128 * 1024, tmp_file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 128 * 1024];

    let read_res: std::io::Result<()> = (|| {
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            writer.write_all(&buf[..n])?;
        }
        writer.flush()?;
        Ok(())
    })();

    drop(writer);
    if let Err(e) = read_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e.into());
    }

    let sha256 = hex::encode(hasher.finalize());
    let dest = objects_dir.join(&sha256[0..2]).join(&sha256);
    if dest.is_file() {
        let _ = fs::remove_file(&tmp_path);
        return Ok((sha256, dest, false));
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::rename(&tmp_path, &dest) {
        Ok(()) => Ok((sha256, dest, true)),
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            if dest.is_file() {
                Ok((sha256, dest, false))
            } else {
                Err(e.into())
            }
        }
    }
}

fn compile_ignore_globs(globs: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for raw in globs {
        let s = raw.trim();
        if s.is_empty() {
            continue;
        }
        if let Ok(g) = Glob::new(s) {
            builder.add(g);
        }
    }
    builder.build().unwrap_or_else(|_| GlobSet::empty())
}

fn make_metadata_fingerprint(rel_path: &str, size: u64, mtime_ms: i64) -> String {
    let mut h = Sha256::new();
    h.update(rel_path.as_bytes());
    let digest = hex::encode(h.finalize());
    format!("meta:{}:{size}:{mtime_ms}", &digest[..12])
}

fn hash_file_sha256(path: &Path) -> KernelResult<String> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn system_time_to_ms(st: SystemTime) -> i64 {
    st.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn scan_directory_for_snapshot(
    _workspace_id: &str,
    source_root: &Path,
    prev_entries: &[AssetEntry],
    cfg: &SnapshotConfig,
    force_strict: bool,
    ingest_objects_dir: Option<&Path>,
    probe_dims: bool,
) -> KernelResult<ScanBatch> {
    if !source_root.is_dir() {
        return Err(KernelError::AssetNotFound(format!(
            "源目录不可访问或不存在: {}",
            source_root.display()
        )));
    }

    let ignore_set = compile_ignore_globs(&cfg.ignore_globs);
    let prev_map: HashMap<&str, &AssetEntry> = prev_entries
        .iter()
        .map(|e| (e.asset_ref.rel_path.as_str(), e))
        .collect();

    let now_ms = Utc::now().timestamp_millis();
    let stability_ms = (cfg.stability_window_secs as i64) * 1000;
    let threshold_bytes = cfg.large_file_threshold_mb.saturating_mul(1024 * 1024);

    struct Candidate {
        rel_path: String,
        abs_path: PathBuf,
        size_bytes: u64,
        modified_ms: i64,
        metadata_only: bool,
        cached_sha: Option<String>,
        cached_dims: Option<(u32, u32)>,
        needs_recheck: bool,
    }

    let mut candidates: Vec<Candidate> = Vec::new();
    let mut skipped_unstable = 0usize;
    let mut skipped_ignored = 0usize;

    let mut walker = WalkDir::new(source_root).follow_links(false).into_iter();
    while let Some(res) = walker.next() {
        let entry = match res {
            Ok(e) => e,
            Err(_) => {
                skipped_unstable += 1;
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        let abs_path = entry.path().to_path_buf();
        let rel_path = match abs_path.strip_prefix(source_root) {
            Ok(r) => r
                .components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/"),
            Err(_) => continue,
        };
        if entry.file_type().is_dir() {
            let name = entry.file_name().to_string_lossy();
            if name.starts_with('.') || name == "node_modules" || ignore_set.is_match(&rel_path) {
                skipped_ignored += 1;
                walker.skip_current_dir();
            }
            continue;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        if ignore_set.is_match(&rel_path) {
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
        let size_bytes = meta.len();
        let modified_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);

        let unchanged_prev = prev_map
            .get(rel_path.as_str())
            .copied()
            .filter(|pe| pe.size_bytes == size_bytes && pe.modified_ms == modified_ms);

        let needs_recheck = stability_ms > 0
            && unchanged_prev.is_none()
            && (modified_ms > now_ms || now_ms.saturating_sub(modified_ms) < stability_ms);

        let metadata_only = threshold_bytes > 0 && size_bytes >= threshold_bytes;
        let cached_sha = if metadata_only {
            Some(
                unchanged_prev
                    .filter(|pe| pe.metadata_only)
                    .and_then(|pe| pe.asset_ref.content_hash.clone())
                    .unwrap_or_else(|| make_metadata_fingerprint(&rel_path, size_bytes, modified_ms)),
            )
        } else if !force_strict {
            unchanged_prev
                .filter(|pe| !pe.metadata_only)
                .and_then(|pe| pe.asset_ref.content_hash.clone())
        } else {
            None
        };
        let cached_dims = unchanged_prev.and_then(|pe| match (pe.width, pe.height) {
            (Some(w), Some(h)) => Some((w, h)),
            _ => None,
        });

        candidates.push(Candidate {
            rel_path,
            abs_path,
            size_bytes,
            modified_ms,
            metadata_only,
            cached_sha,
            cached_dims,
            needs_recheck,
        });
    }

    // Clock-skew-safe settle pass for recently modified files (guards against half-written NAS images)
    if candidates.iter().any(|c| c.needs_recheck) {
        let settle_ms = ((cfg.stability_window_secs as u64) * 1000).clamp(120, 400);
        std::thread::sleep(Duration::from_millis(settle_ms));
        let mut stable = Vec::with_capacity(candidates.len());
        for c in candidates {
            if !c.needs_recheck {
                stable.push(c);
                continue;
            }
            let ok = match fs::metadata(&c.abs_path) {
                Ok(m2) => {
                    let s2 = m2.len();
                    let t2 = m2.modified().map(system_time_to_ms).unwrap_or(0);
                    s2 == c.size_bytes
                        && t2 == c.modified_ms
                        && OpenOptions::new().read(true).open(&c.abs_path).is_ok()
                }
                Err(_) => false,
            };
            if ok {
                stable.push(c);
            } else {
                skipped_unstable += 1;
            }
        }
        candidates = stable;
    }

    let newly_stored_blobs = AtomicUsize::new(0);
    let dedup_stored_blobs = AtomicUsize::new(0);

    // Fast path: when every candidate already has a cached hash and no IO probing is needed
    // (typical incremental NAS poll with zero changed files), skip spawning any thread pool!
    let needs_io_work = candidates.iter().any(|c| {
        c.cached_sha.is_none() || (probe_dims && c.cached_dims.is_none())
    });

    let process_candidate = |c: Candidate| -> Option<ScannedSnapFile> {
        let ext = extension_lower(&c.rel_path);
        let (kind, mime_type) = classify_asset(&c.rel_path);
        let (sha256, local_probe_path, ingested_this_pass) = match c.cached_sha {
            Some(s) => {
                let local_cas = if !c.metadata_only {
                    ingest_objects_dir.and_then(|dir| {
                        if s.len() == 64 {
                            let p = dir.join(&s[0..2]).join(&s);
                            if p.is_file() {
                                return Some(p);
                            }
                        }
                        None
                    })
                } else {
                    None
                };
                (s, local_cas, false)
            }
            None => {
                if let Some(obj_dir) = ingest_objects_dir.filter(|_| !c.metadata_only) {
                    let (sha, cas_path, newly_stored) =
                        hash_and_store_blob_single_pass(&c.abs_path, obj_dir).ok()?;
                    if newly_stored {
                        newly_stored_blobs.fetch_add(1, Ordering::Relaxed);
                    } else {
                        dedup_stored_blobs.fetch_add(1, Ordering::Relaxed);
                    }
                    (sha, Some(cas_path), true)
                } else {
                    let sha = hash_file_sha256(&c.abs_path).ok()?;
                    (sha, None, false)
                }
            }
        };

        let dims = if let Some(d) = c.cached_dims {
            Some(d)
        } else if probe_dims && matches!(kind, AssetKind::Image | AssetKind::Psd) {
            let probe_target = local_probe_path.as_deref().unwrap_or(&c.abs_path);
            probe_dimensions_fast(probe_target, &ext)
        } else {
            None
        };

        Some(ScannedSnapFile {
            rel_path: c.rel_path,
            abs_path: c.abs_path,
            sha256,
            kind,
            mime_type: mime_type.to_string(),
            size_bytes: c.size_bytes,
            modified_ms: c.modified_ms,
            width: dims.map(|d| d.0),
            height: dims.map(|d| d.1),
            metadata_only: c.metadata_only,
            ingested_this_pass,
        })
    };

    let results: Vec<Option<ScannedSnapFile>> = if !needs_io_work {
        candidates.into_iter().map(process_candidate).collect()
    } else {
        // Parallel SHA-256 hashing + single-pass CAS staging bounded to 6 threads so SMB/NAS stays responsive
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(6)
            .build()
            .map_err(|e| KernelError::Internal(format!("thread pool error: {e}")))?;
        pool.install(|| candidates.into_par_iter().map(process_candidate).collect())
    };

    let mut files = Vec::with_capacity(results.len());
    for item in results {
        match item {
            Some(f) => files.push(f),
            None => skipped_unstable += 1,
        }
    }
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    Ok(ScanBatch {
        files,
        skipped_unstable,
        skipped_ignored,
        newly_stored_blobs: newly_stored_blobs.load(Ordering::Relaxed),
        dedup_stored_blobs: dedup_stored_blobs.load(Ordering::Relaxed),
    })
}

fn asset_kind_str(kind: AssetKind) -> &'static str {
    match kind {
        AssetKind::Image => "image",
        AssetKind::Psd => "psd",
        AssetKind::Spine => "spine",
        AssetKind::Font => "font",
        AssetKind::Audio => "audio",
        AssetKind::Video => "video",
        AssetKind::Text => "text",
        AssetKind::Model3d => "model3d",
        AssetKind::Other => "other",
    }
}

fn parse_asset_kind(s: &str) -> AssetKind {
    match s {
        "image" => AssetKind::Image,
        "psd" => AssetKind::Psd,
        "spine" => AssetKind::Spine,
        "font" => AssetKind::Font,
        "audio" => AssetKind::Audio,
        "video" => AssetKind::Video,
        "text" => AssetKind::Text,
        "model3d" => AssetKind::Model3d,
        _ => AssetKind::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_lifecycle_rename_pairing_baseline_history_and_hydrate() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_snapshot_test_{}",
            Uuid::new_v4().simple()
        ));
        let src = tmp.join("art_src");
        let snap_root = tmp.join("snapshots");
        fs::create_dir_all(src.join("UI")).unwrap();

        fs::write(src.join("UI/btn_ok.txt"), b"v1_button_pixels").unwrap();
        fs::write(src.join("UI/icon_old.txt"), b"unique_icon_content_12345").unwrap();
        fs::write(src.join("UI/remove_me.txt"), b"will_be_deleted").unwrap();

        let engine = SnapshotEngine::open(&snap_root).unwrap();
        let mut cfg = SnapshotConfig::default_for("local_1");
        cfg.stability_window_secs = 0; // disable sleep in unit test
        cfg.large_file_threshold_mb = 50;
        engine.attach_workspace(cfg).unwrap();

        // 1. Initial snapshot r001
        let r1 = engine
            .create_snapshot("local_1", &src, "初始交付", "manual", false, false)
            .unwrap();
        assert!(r1.created);
        let rev1 = r1.revision.unwrap();
        assert_eq!(rev1.id, "r001");
        assert!(rev1.is_baseline);
        assert_eq!(rev1.added, 3);
        assert_eq!(r1.new_blobs, 3);

        // 2. No-op snapshot skipped cleanly
        let noop = engine
            .create_snapshot("local_1", &src, "无变化", "manual", false, false)
            .unwrap();
        assert!(!noop.created);

        // 3. Mutate directory: modify btn_ok, rename icon_old -> icon_new, delete remove_me, add banner
        fs::write(src.join("UI/btn_ok.txt"), b"v2_button_pixels_updated").unwrap();
        fs::rename(src.join("UI/icon_old.txt"), src.join("UI/icon_new.txt")).unwrap();
        fs::remove_file(src.join("UI/remove_me.txt")).unwrap();
        fs::write(src.join("UI/banner.txt"), b"new_banner_bytes").unwrap();

        let preview = engine.scan_preview("local_1", &src, true).unwrap();
        assert!(preview.has_changes);
        assert_eq!(preview.modified, 1);
        assert_eq!(preview.renamed, 1);
        assert_eq!(preview.deleted, 1);
        assert_eq!(preview.added, 1);

        let r2 = engine
            .create_snapshot("local_1", &src, "二轮迭代", "manual", true, false)
            .unwrap();
        assert!(r2.created);
        let rev2 = r2.revision.unwrap();
        assert_eq!(rev2.id, "r002");
        assert_eq!(rev2.renamed, 1);

        // 4. Diff baseline (r001) -> latest (r002)
        let diff = engine
            .diff_revisions_sync("local_1", "baseline", "latest", Some(&src))
            .unwrap();
        assert_eq!(diff.stats.total, 4);
        assert_eq!(diff.stats.renamed, 1);
        let renamed_item = diff
            .items
            .iter()
            .find(|i| i.change == ChangeKind::Renamed)
            .unwrap();
        assert_eq!(renamed_item.rel_path, "UI/icon_new.txt");
        assert_eq!(renamed_item.prev_rel_path.as_deref(), Some("UI/icon_old.txt"));

        // 5. File history for UI/btn_ok.txt has 2 entries (r002 modified, r001 added)
        let hist = engine
            .file_history("local_1", "UI/btn_ok.txt", Some(&src))
            .unwrap();
        assert_eq!(hist.len(), 2);
        assert_eq!(hist[0].revision_id, "r002");
        assert_eq!(hist[0].change, ChangeKind::Modified);
        assert_eq!(hist[1].revision_id, "r001");
        assert_eq!(hist[1].change, ChangeKind::Added);

        // 6. Switch baseline to r002
        engine.set_baseline_sync("local_1", "r002").unwrap();
        assert_eq!(
            engine.get_baseline_sync("local_1").unwrap().as_deref(),
            Some("r002")
        );

        // 7. Large-file metadata_only + on-demand hydrate
        let mut small_thresh = engine.get_config("local_1").unwrap();
        small_thresh.large_file_threshold_mb = 1; // 1 MB threshold
        engine.attach_workspace(small_thresh).unwrap();
        fs::write(src.join("UI/huge.bin"), vec![7u8; 1024 * 1024 + 64]).unwrap();

        let r3 = engine
            .create_snapshot("local_1", &src, "大文件仅元数据", "manual", false, false)
            .unwrap();
        assert!(r3.created);
        let entries_r3 = engine
            .list_revision_entries("local_1", "r003", Some(&src))
            .unwrap();
        let huge = entries_r3
            .iter()
            .find(|e| e.asset_ref.rel_path == "UI/huge.bin")
            .unwrap();
        assert!(huge.metadata_only);
        assert!(matches!(huge.asset_ref.locator, AssetLocator::Disk { .. }));

        let hydrated = engine
            .hydrate_entry("local_1", "r003", "UI/huge.bin", &src)
            .unwrap();
        assert!(!hydrated.metadata_only);
        assert!(matches!(hydrated.asset_ref.locator, AssetLocator::Cas { .. }));
        if let AssetLocator::Cas { sha256, .. } = hydrated.asset_ref.locator {
            assert!(engine.resolve_cas_blob(&sha256).unwrap().is_file());
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn multi_workspace_r001_isolation_and_legacy_db_migration() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_snapshot_mig_test_{}",
            Uuid::new_v4().simple()
        ));
        let src_a = tmp.join("ws_a");
        let src_b = tmp.join("ws_b");
        let snap_root = tmp.join("snapshots");
        fs::create_dir_all(&src_a).unwrap();
        fs::create_dir_all(&src_b).unwrap();
        fs::create_dir_all(&snap_root).unwrap();
        fs::write(src_a.join("a.txt"), b"hello_a").unwrap();
        fs::write(src_b.join("b.txt"), b"hello_b").unwrap();

        // Simulate legacy snapshots.db with global `id TEXT PRIMARY KEY` containing ws_old/r001
        let db_path = snap_root.join("snapshots.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE snapshot_workspaces (
                     workspace_id TEXT PRIMARY KEY,
                     baseline_rev_id TEXT,
                     large_file_threshold_mb INTEGER NOT NULL DEFAULT 50,
                     stability_window_secs INTEGER NOT NULL DEFAULT 3,
                     ignore_globs_json TEXT NOT NULL DEFAULT '[]',
                     created_ms INTEGER NOT NULL,
                     updated_ms INTEGER NOT NULL
                 );
                 CREATE TABLE revisions (
                     id TEXT PRIMARY KEY,
                     workspace_id TEXT NOT NULL,
                     seq_no INTEGER NOT NULL,
                     label TEXT NOT NULL,
                     note TEXT NOT NULL DEFAULT '',
                     trigger_kind TEXT NOT NULL DEFAULT 'manual',
                     created_ms INTEGER NOT NULL,
                     total_files INTEGER NOT NULL DEFAULT 0,
                     total_bytes INTEGER NOT NULL DEFAULT 0,
                     added_count INTEGER NOT NULL DEFAULT 0,
                     modified_count INTEGER NOT NULL DEFAULT 0,
                     deleted_count INTEGER NOT NULL DEFAULT 0,
                     renamed_count INTEGER NOT NULL DEFAULT 0,
                     UNIQUE(workspace_id, seq_no)
                 );
                 CREATE TABLE revision_entries (
                     revision_id TEXT NOT NULL,
                     workspace_id TEXT NOT NULL,
                     rel_path TEXT NOT NULL,
                     sha256 TEXT NOT NULL,
                     kind TEXT NOT NULL,
                     mime_type TEXT NOT NULL,
                     size_bytes INTEGER NOT NULL,
                     modified_ms INTEGER NOT NULL,
                     width INTEGER,
                     height INTEGER,
                     metadata_only INTEGER NOT NULL DEFAULT 0,
                     PRIMARY KEY(revision_id, rel_path)
                 );
                 INSERT INTO revisions (id, workspace_id, seq_no, label, created_ms, total_files)
                 VALUES ('r001', 'ws_legacy', 1, 'r001', 1000, 1);
                 INSERT INTO revision_entries (revision_id, workspace_id, rel_path, sha256, kind, mime_type, size_bytes, modified_ms)
                 VALUES ('r001', 'ws_legacy', 'a.txt', 'deadbeef', 'text', 'text/plain', 7, 1000);",
            )
            .unwrap();
        }

        // Opening engine should auto-migrate without losing ws_legacy and allow ws_a & ws_b to create r001
        let engine = SnapshotEngine::open(&snap_root).unwrap();
        assert_eq!(engine.list_revisions_sync("ws_legacy").unwrap().len(), 1);

        let mut cfg_a = SnapshotConfig::default_for("ws_a");
        cfg_a.stability_window_secs = 0;
        engine.attach_workspace(cfg_a).unwrap();
        let res_a = engine
            .create_snapshot("ws_a", &src_a, "A init", "manual", false, true)
            .unwrap();
        assert_eq!(res_a.revision.unwrap().id, "r001");

        let mut cfg_b = SnapshotConfig::default_for("ws_b");
        cfg_b.stability_window_secs = 0;
        engine.attach_workspace(cfg_b).unwrap();
        let res_b = engine
            .create_snapshot("ws_b", &src_b, "B init", "manual", false, true)
            .unwrap();
        assert_eq!(res_b.revision.unwrap().id, "r001");

        // File history must stay isolated by workspace_id
        let hist_a = engine.file_history("ws_a", "a.txt", Some(&src_a)).unwrap();
        assert_eq!(hist_a.len(), 1);
        assert_eq!(hist_a[0].asset.asset_ref.workspace_id, "ws_a");

        // Storage stats must reflect workspace blobs cleanly
        let st = engine.storage_stats("ws_a").unwrap();
        assert_eq!(st.revision_count, 1);
        assert_eq!(st.cas_blob_count, 1);
        assert_eq!(st.cas_total_bytes, 7);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cas_verify_and_gc_orphans_work() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_snapshot_gc_test_{}",
            Uuid::new_v4().simple()
        ));
        let src = tmp.join("src");
        let snap_root = tmp.join("snapshots");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("hero.txt"), b"vexel-cas-payload").unwrap();

        let engine = SnapshotEngine::open(&snap_root).unwrap();
        let mut cfg = SnapshotConfig::default_for("ws_gc");
        cfg.stability_window_secs = 0;
        engine.attach_workspace(cfg).unwrap();
        engine
            .create_snapshot("ws_gc", &src, "init", "manual", false, true)
            .unwrap();

        // Plant an orphan blob in objects/ff/
        let orphan_dir = engine.objects_dir.join("ff");
        fs::create_dir_all(&orphan_dir).unwrap();
        let orphan_file = orphan_dir.join("ff00deadbeeforphan");
        fs::write(&orphan_file, b"unused-orphan-bytes").unwrap();

        let health = engine.inspect_storage_health().unwrap();
        assert_eq!(health.referenced_blobs, 1);
        assert_eq!(health.orphan_files, 1);
        assert_eq!(health.missing_blobs, 0);

        let verify_ok = engine.verify_cas(true).unwrap();
        assert_eq!(verify_ok.ok_blobs, 1);
        assert!(verify_ok.missing_blobs.is_empty());
        assert!(verify_ok.corrupted_blobs.is_empty());
        assert_eq!(verify_ok.orphan_files, 1);

        let gc = engine.gc_orphans().unwrap();
        assert_eq!(gc.removed_files, 1);
        assert_eq!(gc.reclaimed_bytes, 19);
        assert_eq!(gc.remaining_files, 1);
        assert!(!orphan_file.exists());

        // Corrupt the remaining valid blob and confirm full-hash verify catches it
        let entries = engine.list_revision_entries("ws_gc", "r001", None).unwrap();
        let sha = entries[0].asset_ref.content_hash.clone().unwrap();
        let blob_path = engine.resolve_cas_blob(&sha).unwrap();
        fs::write(&blob_path, b"corrupted-payload").unwrap(); // same 17-byte length, different hash
        let verify_bad = engine.verify_cas(true).unwrap();
        assert_eq!(verify_bad.corrupted_blobs, vec![sha]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn large_file_single_slot_cache_replaces_and_cleans_old_blob() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_large_cache_test_{}",
            Uuid::new_v4().simple()
        ));
        let src = tmp.join("nas");
        let snap_root = tmp.join("snapshots");
        fs::create_dir_all(&src).unwrap();
        let psd_path = src.join("hero.psd");
        fs::write(&psd_path, b"version-1-large-psd-payload-0001").unwrap();

        let engine = SnapshotEngine::open(&snap_root).unwrap();

        // 1. Initial download into single-slot CAS cache
        let mut ticks = 0usize;
        let r1 = engine
            .cache_large_file_with_progress("ws_nas", "hero.psd", &src, 50, false, |_, _, _| {
                ticks += 1;
            })
            .unwrap();
        assert_eq!(r1.status, "downloaded");
        assert!(!r1.old_sha_removed);
        assert!(ticks >= 2);
        let sha1 = r1.entry.asset_ref.content_hash.clone().unwrap();
        let blob1 = engine.resolve_cas_blob(&sha1).unwrap();
        assert!(blob1.is_file());

        // 2. Unchanged source -> instant up_to_date
        let r2 = engine
            .cache_large_file_with_progress("ws_nas", "hero.psd", &src, 50, false, |_, _, _| {})
            .unwrap();
        assert_eq!(r2.status, "up_to_date");
        assert_eq!(r2.entry.asset_ref.content_hash.as_deref(), Some(sha1.as_str()));

        // 3. GC must keep the cached large blob
        let gc = engine.gc_orphans().unwrap();
        assert_eq!(gc.removed_files, 0);
        assert!(blob1.is_file());

        // 4. Modify source -> updates slot and immediately removes unreferenced old blob
        std::thread::sleep(Duration::from_millis(20));
        fs::write(&psd_path, b"version-2-updated-large-psd-payload-0002-extra").unwrap();
        let r3 = engine
            .cache_large_file_with_progress("ws_nas", "hero.psd", &src, 50, false, |_, _, _| {})
            .unwrap();
        assert_eq!(r3.status, "updated");
        assert!(r3.old_sha_removed);
        assert!(!blob1.exists());
        let sha2 = r3.entry.asset_ref.content_hash.clone().unwrap();
        assert_ne!(sha1, sha2);
        assert!(engine.resolve_cas_blob(&sha2).unwrap().is_file());

        let health = engine.inspect_storage_health().unwrap();
        assert_eq!(health.large_cache_files, 1);
        assert_eq!(health.snapshot_blobs, 0);
        assert_eq!(health.snapshot_bytes, 0);
        assert_eq!(health.referenced_blobs, 1);
        assert_eq!(health.orphan_files, 0);

        // 5. Evict removes entry and deletes blob
        let evict = engine.evict_large_cache(Some("ws_nas"), Some("hero.psd")).unwrap();
        assert_eq!(evict.evicted_entries, 1);
        assert_eq!(evict.removed_blobs, 1);
        assert!(!engine.blob_path(&sha2).unwrap().exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn storage_health_separates_snapshot_blobs_and_large_cache() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_storage_health_split_{}",
            Uuid::new_v4().simple()
        ));
        let src = tmp.join("src");
        let snap_root = tmp.join("snapshots");
        fs::create_dir_all(&src).unwrap();
        let snap_payload = b"snapshot-asset-bytes-1234";
        let cache_payload = b"large-psd-single-slot-cache-payload-999999";
        fs::write(src.join("icon.txt"), snap_payload).unwrap();
        fs::write(src.join("scene.psd"), cache_payload).unwrap();

        let engine = SnapshotEngine::open(&snap_root).unwrap();

        // 1. Only large cache (no snapshots created yet)
        engine
            .cache_large_file_with_progress("ws_split", "scene.psd", &src, 50, false, |_, _, _| {})
            .unwrap();
        let h1 = engine.inspect_storage_health().unwrap();
        assert_eq!(h1.snapshot_blobs, 0);
        assert_eq!(h1.snapshot_bytes, 0);
        assert_eq!(h1.large_cache_files, 1);
        assert_eq!(h1.large_cache_bytes, cache_payload.len() as u64);
        assert_eq!(h1.referenced_blobs, 1);

        // 2. Now create a snapshot that ingests icon.txt (and treats scene.psd as metadata-only via 1-byte threshold? No, threshold is MB;
        //    use a separate folder for snapshot so snapshot_blobs and large_cache_files hold disjoint blobs).
        let snap_src = tmp.join("snap_only");
        fs::create_dir_all(&snap_src).unwrap();
        fs::write(snap_src.join("icon.txt"), snap_payload).unwrap();
        let mut cfg = SnapshotConfig::default_for("ws_snap");
        cfg.stability_window_secs = 0;
        engine.attach_workspace(cfg).unwrap();
        engine
            .create_snapshot("ws_snap", &snap_src, "init", "manual", false, true)
            .unwrap();

        let h2 = engine.inspect_storage_health().unwrap();
        assert_eq!(h2.snapshot_blobs, 1);
        assert_eq!(h2.snapshot_bytes, snap_payload.len() as u64);
        assert_eq!(h2.large_cache_files, 1);
        assert_eq!(h2.large_cache_bytes, cache_payload.len() as u64);
        assert_eq!(h2.referenced_blobs, 2);
        assert_eq!(
            h2.referenced_bytes,
            (snap_payload.len() + cache_payload.len()) as u64
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
