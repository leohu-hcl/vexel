use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};

use crate::asset::{AssetEntry, WorkspaceConfig};
use crate::error::KernelResult;
use crate::traits::{DiffEntry, ReviewStatus};

/// Default ignore globs shared by snapshot and source plugins (L0 convention).
pub fn default_snapshot_ignore_globs() -> Vec<String> {
    vec![
        "**/.git/**".into(),
        "**/.svn/**".into(),
        "**/.DS_Store".into(),
        "**/Thumbs.db".into(),
        "**/desktop.ini".into(),
        "**/*.tmp".into(),
        "**/*.crdownload".into(),
        "**/*.part".into(),
        "**/~$*".into(),
        "**/node_modules/**".into(),
    ]
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotAttachSettings {
    pub large_file_threshold_mb: u64,
    pub stability_window_secs: u32,
    pub ignore_globs: Vec<String>,
}

/// Wire-compatible revision summary shared across kernel services (matches `RevisionSummary` JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRevisionBrief {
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
pub struct SnapshotPreviewSummary {
    pub has_changes: bool,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub skipped_unstable: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotIngestOutcome {
    pub created: bool,
    pub revision: Option<SnapshotRevisionBrief>,
    pub skipped_unstable: usize,
}

/// Decoupled kernel service contract implemented by `vexel-plugin-snapshot`.
/// Allows `vexel-plugin-nas`, `vexel-plugin-local`, `review`, `agent`, and `vexel://`
/// to compose with CAS snapshots without compile-time coupling to `SnapshotEngine`.
pub trait SnapshotService: Send + Sync {
    fn sync_workspace_settings(
        &self,
        workspace_id: &str,
        settings: SnapshotAttachSettings,
    ) -> KernelResult<()>;

    fn preview_changes(
        &self,
        workspace_id: &str,
        root: &Path,
        force_strict: bool,
    ) -> KernelResult<SnapshotPreviewSummary>;

    fn ingest_snapshot(
        &self,
        workspace_id: &str,
        root: &Path,
        note: &str,
        trigger_kind: &str,
        force_strict: bool,
        allow_empty_diff: bool,
    ) -> KernelResult<SnapshotIngestOutcome>;

    fn resolve_cas_blob(&self, sha256: &str) -> KernelResult<PathBuf>;

    fn list_revision_ids(&self, workspace_id: &str) -> KernelResult<Vec<(String, String)>>;

    fn list_revision_entries(
        &self,
        workspace_id: &str,
        rev_id: &str,
        root_hint: Option<&Path>,
    ) -> KernelResult<Vec<AssetEntry>>;

    fn diff_revisions(
        &self,
        workspace_id: &str,
        from_rev: &str,
        to_rev: &str,
        root_hint: Option<&Path>,
    ) -> KernelResult<(Option<String>, String, Vec<DiffEntry>)>;

    fn effective_large_threshold_mb(&self, ws: &WorkspaceConfig) -> u64;

    fn annotate_large_cache(&self, ws: &WorkspaceConfig, entries: &mut [AssetEntry]);

    fn cache_large_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
        source_root: &Path,
        threshold_mb: u64,
        force: bool,
        on_progress: &(dyn Fn(u64, u64, &str) + Send + Sync),
    ) -> KernelResult<serde_json::Value>;

    fn evict_large_cache(
        &self,
        workspace_id: Option<&str>,
        rel_path: Option<&str>,
    ) -> KernelResult<serde_json::Value>;

    fn delete_workspace_data(&self, workspace_id: &str) -> KernelResult<()>;
}

/// Decoupled review gate service contract implemented by `vexel-plugin-review`.
/// Allows `agent` (or future plugins) to read notes and write back verdicts without
/// compile-time coupling to `ReviewEngine`.
pub trait ReviewService: Send + Sync {
    fn get_human_note(
        &self,
        workspace_id: &str,
        rel_path: &str,
        content_hash: &str,
    ) -> Option<String>;

    fn writeback_verdict(
        &self,
        workspace_id: &str,
        rel_path: &str,
        content_hash: &str,
        status: ReviewStatus,
        note: String,
        actor: &str,
    ) -> KernelResult<()>;
}

/// Optional contributor that attaches per-asset verdict metadata (e.g. AI review verdict)
/// into review reports without coupling `review` to `agent`.
pub trait AssetVerdictEnricher: Send + Sync {
    fn plugin_id(&self) -> &'static str;
    fn workspace_verdicts(&self, workspace_id: &str) -> HashMap<String, String>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageMetricCard {
    pub id: String,
    pub label: String,
    pub bytes: u64,
    pub subtitle: String,
    pub action_id: Option<String>,
    pub action_label: Option<String>,
    pub action_disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageContributorAction {
    pub id: String,
    pub label: String,
    pub danger: bool,
    pub confirm_title: Option<String>,
    pub confirm_description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageContributorReport {
    pub id: String,
    pub plugin_id: String,
    pub label: String,
    pub disk_bytes: u64,
    pub db_bytes: u64,
    pub has_residual_data: bool,
    pub residual_bytes: u64,
    pub residual_summary: String,
    pub residual_detail: String,
    pub metrics: Vec<StorageMetricCard>,
    pub residual_actions: Vec<StorageContributorAction>,
    pub details: serde_json::Value,
}

/// Generic persistence & lifecycle contributor registered by plugins that own SQLite DBs
/// or disk vaults inside `data_dir`.
pub trait StorageContributor: Send + Sync {
    fn contributor_id(&self) -> &'static str;
    fn plugin_id(&self) -> &'static str;
    fn checkpoint_wal(&self) -> KernelResult<()> {
        Ok(())
    }
    fn inspect_storage(&self) -> KernelResult<StorageContributorReport>;
    fn run_storage_action(
        &self,
        action: &str,
        _payload: serde_json::Value,
    ) -> KernelResult<serde_json::Value> {
        Err(crate::error::KernelError::InvalidArgument(format!(
            "storage contributor '{}' does not support action '{action}'",
            self.contributor_id()
        )))
    }
    fn on_workspace_removed(&self, _workspace_id: &str) -> KernelResult<()> {
        Ok(())
    }
}

/// Thread-safe kernel service locator for decoupled inter-plugin composition.
#[derive(Default)]
pub struct ServiceRegistry {
    snapshot: RwLock<Option<Arc<dyn SnapshotService>>>,
    review: RwLock<Option<Arc<dyn ReviewService>>>,
    verdict_enrichers: RwLock<Vec<Arc<dyn AssetVerdictEnricher>>>,
    storage_contributors: RwLock<Vec<Arc<dyn StorageContributor>>>,
}

impl ServiceRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_snapshot_service(&self, svc: Arc<dyn SnapshotService>) {
        if let Ok(mut g) = self.snapshot.write() {
            *g = Some(svc);
        }
    }

    pub fn snapshot_service(&self) -> Option<Arc<dyn SnapshotService>> {
        self.snapshot.read().ok().and_then(|g| g.clone())
    }

    pub fn register_review_service(&self, svc: Arc<dyn ReviewService>) {
        if let Ok(mut g) = self.review.write() {
            *g = Some(svc);
        }
    }

    pub fn review_service(&self) -> Option<Arc<dyn ReviewService>> {
        self.review.read().ok().and_then(|g| g.clone())
    }

    pub fn register_verdict_enricher(&self, enricher: Arc<dyn AssetVerdictEnricher>) {
        if let Ok(mut g) = self.verdict_enrichers.write() {
            g.push(enricher);
        }
    }

    pub fn verdict_enrichers(&self) -> Vec<Arc<dyn AssetVerdictEnricher>> {
        self.verdict_enrichers
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn register_storage_contributor(&self, contributor: Arc<dyn StorageContributor>) {
        if let Ok(mut g) = self.storage_contributors.write() {
            g.push(contributor);
        }
    }

    pub fn storage_contributors(&self) -> Vec<Arc<dyn StorageContributor>> {
        self.storage_contributors
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}
