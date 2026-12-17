use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use vexel_kernel::{KernelError, KernelResult, WorkspaceConfig};
use vexel_plugin_snapshot::{
    default_ignore_globs, RevisionSummary, SnapshotConfig, SnapshotEngine, SnapshotScanPreview,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NasTriggerMode {
    Manual,
    #[default]
    WatchNotify,
    AutoIngest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NasWorkspaceSettings {
    pub root_path: String,
    #[serde(default)]
    pub trigger_mode: NasTriggerMode,
    #[serde(default = "default_poll_interval_minutes")]
    pub poll_interval_minutes: u32,
    #[serde(default = "default_stability_window_secs")]
    pub stability_window_secs: u32,
    #[serde(default = "default_large_file_threshold_mb")]
    pub large_file_threshold_mb: u64,
    #[serde(default = "default_ignore_globs")]
    pub ignore_globs: Vec<String>,
}

fn default_poll_interval_minutes() -> u32 {
    10
}

fn default_stability_window_secs() -> u32 {
    5
}

fn default_large_file_threshold_mb() -> u64 {
    50
}

impl NasWorkspaceSettings {
    pub fn from_workspace(ws: &WorkspaceConfig) -> KernelResult<Self> {
        serde_json::from_value::<Self>(ws.settings.clone()).map_err(|e| {
            KernelError::InvalidArgument(format!(
                "invalid NAS settings on workspace '{}': {e}",
                ws.id
            ))
        })
    }

    pub fn to_snapshot_config(&self, workspace_id: &str) -> SnapshotConfig {
        SnapshotConfig {
            workspace_id: workspace_id.to_string(),
            large_file_threshold_mb: self.large_file_threshold_mb,
            stability_window_secs: self.stability_window_secs,
            ignore_globs: if self.ignore_globs.is_empty() {
                default_ignore_globs()
            } else {
                self.ignore_globs.clone()
            },
            baseline_rev_id: None,
        }
    }

    pub fn to_json(&self) -> KernelResult<Value> {
        serde_json::to_value(self).map_err(|e| KernelError::Internal(e.to_string()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NasHealthResult {
    pub online: bool,
    pub is_dir: bool,
    pub latency_ms: u64,
    pub normalized_path: String,
    pub sample_entries: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NasPollResult {
    pub workspace_id: String,
    pub workspace_name: String,
    pub online: bool,
    pub trigger_mode: NasTriggerMode,
    pub has_changes: bool,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub skipped_unstable: usize,
    pub auto_ingested_revision: Option<RevisionSummary>,
    pub checked_ms: i64,
    pub error: Option<String>,
}

/// Normalizes a user-supplied NAS / SMB path into an OS-safe path.
/// On Windows, translates UNC paths (`\\Server\Share\...`) into extended-length UNC
/// (`\\?\UNC\Server\Share\...`) so long paths and Chinese folder names never fail.
pub fn normalize_nas_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim().trim_matches('"');
    #[cfg(windows)]
    {
        let replaced = trimmed.replace('/', "\\");
        if replaced.starts_with(r"\\?\") {
            return PathBuf::from(replaced);
        }
        if let Some(unc_rest) = replaced.strip_prefix(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{unc_rest}"));
        }
        if replaced.len() >= 2 && replaced.as_bytes()[1] == b':' && replaced.len() > 220 {
            return PathBuf::from(format!(r"\\?\{replaced}"));
        }
        PathBuf::from(replaced)
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(trimmed)
    }
}

/// Strips Windows `\\?\` / `\\?\UNC\` prefixes back to clean display strings for UI/JSON.
pub fn display_clean_nas_path(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    s
}

/// Probes whether a NAS / shared folder path is online and readable, measuring response latency.
pub fn check_nas_health(raw_path: &str) -> NasHealthResult {
    let start = Instant::now();
    let norm = normalize_nas_path(raw_path);
    let clean = display_clean_nas_path(&norm);

    if raw_path.trim().is_empty() {
        return NasHealthResult {
            online: false,
            is_dir: false,
            latency_ms: 0,
            normalized_path: clean,
            sample_entries: 0,
            error: Some("NAS 路径不能为空".into()),
        };
    }

    match fs::metadata(&norm) {
        Ok(meta) => {
            if !meta.is_dir() {
                return NasHealthResult {
                    online: false,
                    is_dir: false,
                    latency_ms: start.elapsed().as_millis() as u64,
                    normalized_path: clean,
                    sample_entries: 0,
                    error: Some("目标路径存在，但不是目录".into()),
                };
            }
            match fs::read_dir(&norm) {
                Ok(rd) => {
                    let count = rd.take(50).count();
                    NasHealthResult {
                        online: true,
                        is_dir: true,
                        latency_ms: start.elapsed().as_millis() as u64,
                        normalized_path: clean,
                        sample_entries: count,
                        error: None,
                    }
                }
                Err(e) => NasHealthResult {
                    online: false,
                    is_dir: true,
                    latency_ms: start.elapsed().as_millis() as u64,
                    normalized_path: clean,
                    sample_entries: 0,
                    error: Some(format!("无法读取 NAS 目录内容: {e}")),
                },
            }
        }
        Err(e) => NasHealthResult {
            online: false,
            is_dir: false,
            latency_ms: start.elapsed().as_millis() as u64,
            normalized_path: clean,
            sample_entries: 0,
            error: Some(format!("NAS 源目录离线或不可访问: {e}")),
        },
    }
}

/// Polls a single NAS workspace by composing `SnapshotEngine` (stability-guarded scan preview or auto-ingest).
pub fn poll_nas_workspace(
    ws: &WorkspaceConfig,
    snapshots: &SnapshotEngine,
    force_ingest: bool,
) -> KernelResult<NasPollResult> {
    let settings = NasWorkspaceSettings::from_workspace(ws)?;
    let health = check_nas_health(&settings.root_path);
    let now = Utc::now().timestamp_millis();

    if !health.online {
        return Ok(NasPollResult {
            workspace_id: ws.id.clone(),
            workspace_name: ws.name.clone(),
            online: false,
            trigger_mode: settings.trigger_mode,
            has_changes: false,
            added: 0,
            modified: 0,
            deleted: 0,
            renamed: 0,
            skipped_unstable: 0,
            auto_ingested_revision: None,
            checked_ms: now,
            error: health.error,
        });
    }

    // Keep snapshot workspace settings synchronized with NAS settings
    let mut snap_cfg = snapshots.get_config(&ws.id)?;
    snap_cfg.large_file_threshold_mb = settings.large_file_threshold_mb;
    snap_cfg.stability_window_secs = settings.stability_window_secs;
    if !settings.ignore_globs.is_empty() {
        snap_cfg.ignore_globs = settings.ignore_globs.clone();
    }
    snapshots.attach_workspace(snap_cfg)?;

    let norm_root = normalize_nas_path(&settings.root_path);

    if force_ingest || settings.trigger_mode == NasTriggerMode::AutoIngest {
        let created = snapshots.create_snapshot(
            &ws.id,
            &norm_root,
            if force_ingest {
                "手动入库 NAS 快照"
            } else {
                "NAS 定时自动入库"
            },
            if force_ingest { "manual" } else { "auto_ingest" },
            false,
            false,
        )?;
        let (has_changes, added, modified, deleted, renamed) = match &created.revision {
            Some(rev) => (true, rev.added, rev.modified, rev.deleted, rev.renamed),
            None => (false, 0, 0, 0, 0),
        };
        Ok(NasPollResult {
            workspace_id: ws.id.clone(),
            workspace_name: ws.name.clone(),
            online: true,
            trigger_mode: settings.trigger_mode,
            has_changes,
            added,
            modified,
            deleted,
            renamed,
            skipped_unstable: created.skipped_unstable,
            auto_ingested_revision: created.revision,
            checked_ms: now,
            error: None,
        })
    } else {
        let preview: SnapshotScanPreview = snapshots.scan_preview(&ws.id, &norm_root, false)?;
        Ok(NasPollResult {
            workspace_id: ws.id.clone(),
            workspace_name: ws.name.clone(),
            online: true,
            trigger_mode: settings.trigger_mode,
            has_changes: preview.has_changes,
            added: preview.added,
            modified: preview.modified,
            deleted: preview.deleted,
            renamed: preview.renamed,
            skipped_unstable: preview.skipped_unstable,
            auto_ingested_revision: None,
            checked_ms: now,
            error: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unc_normalization_and_nas_poll_watch_and_auto_ingest_work() {
        #[cfg(windows)]
        {
            let norm = normalize_nas_path(r"\\192.168.1.9\美术库\UI交付");
            assert_eq!(norm.to_string_lossy(), r"\\?\UNC\192.168.1.9\美术库\UI交付");
            assert_eq!(display_clean_nas_path(&norm), r"\\192.168.1.9\美术库\UI交付");
        }

        let tmp = std::env::temp_dir().join("vexel_nas_plugin_test");
        let _ = fs::remove_dir_all(&tmp);
        let nas_dir = tmp.join("mock_nas_share");
        let snap_dir = tmp.join("snapshots");
        fs::create_dir_all(&nas_dir).unwrap();
        fs::write(nas_dir.join("hero.png"), b"fake_png_v1").unwrap();

        let health = check_nas_health(&nas_dir.to_string_lossy());
        assert!(health.online);
        assert!(health.is_dir);
        assert_eq!(health.sample_entries, 1);

        let offline = check_nas_health(&tmp.join("does_not_exist").to_string_lossy());
        assert!(!offline.online);

        let snapshots = SnapshotEngine::open(&snap_dir).unwrap();
        let ws = WorkspaceConfig {
            id: "nas_01".into(),
            name: "测试 NAS".into(),
            source_kind: "nas".into(),
            version_provider: Some("snapshot".into()),
            settings: json!({
                "rootPath": nas_dir.to_string_lossy(),
                "triggerMode": "watch_notify",
                "pollIntervalMinutes": 5,
                "stabilityWindowSecs": 0,
                "largeFileThresholdMb": 50
            }),
        };

        // WatchNotify detects 1 pending file without ingesting
        let p1 = poll_nas_workspace(&ws, &snapshots, false).unwrap();
        assert!(p1.online);
        assert!(p1.has_changes);
        assert_eq!(p1.added, 1);
        assert!(p1.auto_ingested_revision.is_none());

        // AutoIngest automatically creates r001
        let mut ws_auto = ws.clone();
        ws_auto.settings["triggerMode"] = json!("auto_ingest");
        let p2 = poll_nas_workspace(&ws_auto, &snapshots, false).unwrap();
        assert!(p2.online);
        assert!(p2.has_changes);
        assert_eq!(p2.auto_ingested_revision.unwrap().id, "r001");

        // Next poll with no changes creates nothing
        let p3 = poll_nas_workspace(&ws_auto, &snapshots, false).unwrap();
        assert!(!p3.has_changes);
        assert!(p3.auto_ingested_revision.is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}
