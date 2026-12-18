use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use uuid::Uuid;

use vexel_kernel::{Capability, CapabilityGatekeeper, WorkspaceConfig, WorkspaceStore};
use vexel_plugin_nas::{
    check_nas_health, display_clean_nas_path, normalize_nas_path, poll_nas_workspace,
    NasTriggerMode, NasWorkspaceSettings,
};
use vexel_plugin_snapshot::{SnapshotConfig, SnapshotEngine};

use crate::HostState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotAttachReq {
    workspace_id: String,
    large_file_threshold_mb: Option<u64>,
    stability_window_secs: Option<u32>,
    ignore_globs: Option<Vec<String>>,
    #[serde(default)]
    create_initial_snapshot: bool,
    initial_note: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceOnlyReq {
    workspace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotPreviewReq {
    workspace_id: String,
    #[serde(default)]
    force_strict: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotCreateReq {
    workspace_id: String,
    #[serde(default)]
    note: String,
    trigger_kind: Option<String>,
    #[serde(default)]
    force_strict: bool,
    #[serde(default)]
    allow_empty_diff: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetBaselineReq {
    workspace_id: String,
    rev_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListEntriesReq {
    workspace_id: String,
    rev_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotDiffReq {
    workspace_id: String,
    from_rev: String,
    to_rev: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileHistoryReq {
    workspace_id: String,
    rel_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HydrateReq {
    workspace_id: String,
    rev_id: String,
    rel_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotVerifyCasReq {
    #[serde(default)]
    full_hash: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NasCheckHealthReq {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NasAddWorkspaceReq {
    name: Option<String>,
    root_path: String,
    #[serde(default)]
    trigger_mode: NasTriggerMode,
    poll_interval_minutes: Option<u32>,
    stability_window_secs: Option<u32>,
    large_file_threshold_mb: Option<u64>,
    #[serde(default = "default_true")]
    create_initial_snapshot: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NasUpdateSettingsReq {
    workspace_id: String,
    name: Option<String>,
    root_path: Option<String>,
    trigger_mode: Option<NasTriggerMode>,
    poll_interval_minutes: Option<u32>,
    stability_window_secs: Option<u32>,
    large_file_threshold_mb: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NasPollReq {
    workspace_id: String,
    #[serde(default)]
    force_ingest: bool,
}

fn resolve_workspace_source_root(ws: &WorkspaceConfig) -> Result<PathBuf, String> {
    let raw = ws
        .settings
        .get("rootPath")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("工作区 '{}' 缺少 rootPath 配置", ws.id))?;
    Ok(normalize_nas_path(raw))
}

/// Handles `snapshot.*` and `nas.*` capability-checked plugin calls.
/// Returns `Some(result)` when matched, or `None` to fall through.
pub fn try_dispatch_m4(
    gatekeeper: &Arc<CapabilityGatekeeper>,
    workspaces: &Arc<WorkspaceStore>,
    snapshots: &Arc<SnapshotEngine>,
    plugin_id: &str,
    namespace: &str,
    action: &str,
    payload: &Value,
) -> Option<Result<Value, String>> {
    if namespace == "snapshot" {
        if let Err(e) = gatekeeper.require_enabled("vexel.versioning") {
            return Some(Err(format!(
                "版本插件（vexel.versioning）已停用，无法执行 snapshot.{action}: {e}"
            )));
        }
    } else if namespace == "nas" {
        if let Err(e) = gatekeeper.require_enabled("vexel.workspace.nas") {
            return Some(Err(format!(
                "NAS 插件（vexel.workspace.nas）已停用，无法执行 nas.{action}: {e}"
            )));
        }
    }

    match (namespace, action) {
        ("snapshot", "attach") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: SnapshotAttachReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let mut ws = workspaces.get(&req.workspace_id).map_err(|e| e.to_string())?;
            let mut cfg = snapshots.get_config(&ws.id).map_err(|e| e.to_string())?;
            if let Some(t) = req.large_file_threshold_mb {
                cfg.large_file_threshold_mb = t;
            }
            if let Some(s) = req.stability_window_secs {
                cfg.stability_window_secs = s;
            }
            if let Some(globs) = req.ignore_globs {
                if !globs.is_empty() {
                    cfg.ignore_globs = globs;
                }
            }
            let saved_cfg = snapshots.attach_workspace(cfg).map_err(|e| e.to_string())?;
            ws.version_provider = Some("snapshot".into());
            let updated_ws = workspaces.upsert(ws).map_err(|e| e.to_string())?;

            let mut initial_result = None;
            if req.create_initial_snapshot {
                let root = resolve_workspace_source_root(&updated_ws)?;
                let note = req
                    .initial_note
                    .unwrap_or_else(|| "启用本地 CAS 快照（初始基线）".into());
                let created = snapshots
                    .create_snapshot(&updated_ws.id, &root, &note, "manual", false, true)
                    .map_err(|e| e.to_string())?;
                initial_result = Some(created);
            }

            Ok(json!({
                "workspace": updated_ws,
                "config": saved_cfg,
                "initialSnapshot": initial_result,
            }))
        })()),

        ("snapshot", "config") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: WorkspaceOnlyReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let cfg = snapshots
                .get_config(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(cfg).map_err(|e| e.to_string())
        })()),

        ("snapshot", "preview") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: SnapshotPreviewReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces.get(&req.workspace_id).map_err(|e| e.to_string())?;
            let root = resolve_workspace_source_root(&ws)?;
            let preview = snapshots
                .scan_preview(&ws.id, &root, req.force_strict)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(preview).map_err(|e| e.to_string())
        })()),

        ("snapshot", "create") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: SnapshotCreateReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let mut ws = workspaces.get(&req.workspace_id).map_err(|e| e.to_string())?;
            let root = resolve_workspace_source_root(&ws)?;
            if ws.version_provider.is_none() {
                ws.version_provider = Some("snapshot".into());
                let _ = workspaces.upsert(ws.clone());
            }
            let trigger = req.trigger_kind.as_deref().unwrap_or("manual");
            let created = snapshots
                .create_snapshot(
                    &ws.id,
                    &root,
                    &req.note,
                    trigger,
                    req.force_strict,
                    req.allow_empty_diff,
                )
                .map_err(|e| e.to_string())?;
            serde_json::to_value(created).map_err(|e| e.to_string())
        })()),

        ("snapshot", "listRevisions") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: WorkspaceOnlyReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let revs = snapshots
                .list_revisions_sync(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(revs).map_err(|e| e.to_string())
        })()),

        ("snapshot", "getBaseline") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: WorkspaceOnlyReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let baseline = snapshots
                .get_baseline_sync(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            Ok(json!({ "baselineRevId": baseline }))
        })()),

        ("snapshot", "setBaseline") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: SetBaselineReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            snapshots
                .set_baseline_sync(&req.workspace_id, &req.rev_id)
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "baselineRevId": req.rev_id }))
        })()),

        ("snapshot", "listEntries") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: ListEntriesReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let root = workspaces
                .get(&req.workspace_id)
                .ok()
                .and_then(|w| resolve_workspace_source_root(&w).ok());
            let entries = snapshots
                .list_revision_entries(&req.workspace_id, &req.rev_id, root.as_deref())
                .map_err(|e| e.to_string())?;
            serde_json::to_value(entries).map_err(|e| e.to_string())
        })()),

        ("snapshot", "diff") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: SnapshotDiffReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let root = workspaces
                .get(&req.workspace_id)
                .ok()
                .and_then(|w| resolve_workspace_source_root(&w).ok());
            let diff = snapshots
                .diff_revisions_sync(
                    &req.workspace_id,
                    &req.from_rev,
                    &req.to_rev,
                    root.as_deref(),
                )
                .map_err(|e| e.to_string())?;
            serde_json::to_value(diff).map_err(|e| e.to_string())
        })()),

        ("snapshot", "fileHistory") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: FileHistoryReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let root = workspaces
                .get(&req.workspace_id)
                .ok()
                .and_then(|w| resolve_workspace_source_root(&w).ok());
            let history = snapshots
                .file_history(&req.workspace_id, &req.rel_path, root.as_deref())
                .map_err(|e| e.to_string())?;
            serde_json::to_value(history).map_err(|e| e.to_string())
        })()),

        ("snapshot", "hydrate") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: HydrateReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces.get(&req.workspace_id).map_err(|e| e.to_string())?;
            let root = resolve_workspace_source_root(&ws)?;
            let updated = snapshots
                .hydrate_entry(&ws.id, &req.rev_id, &req.rel_path, &root)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(updated).map_err(|e| e.to_string())
        })()),

        ("snapshot", "stats") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: WorkspaceOnlyReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let stats = snapshots
                .storage_stats(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(stats).map_err(|e| e.to_string())
        })()),

        ("snapshot", "verifyCas") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: SnapshotVerifyCasReq = if payload.is_null() {
                SnapshotVerifyCasReq { full_hash: false }
            } else {
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?
            };
            let report = snapshots
                .verify_cas(req.full_hash)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(report).map_err(|e| e.to_string())
        })()),

        ("snapshot", "gcCas") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let report = snapshots.gc_orphans().map_err(|e| e.to_string())?;
            serde_json::to_value(report).map_err(|e| e.to_string())
        })()),

        ("nas", "checkHealth") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: NasCheckHealthReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let health = check_nas_health(&req.path);
            serde_json::to_value(health).map_err(|e| e.to_string())
        })()),

        ("nas", "addWorkspace") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: NasAddWorkspaceReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let norm = normalize_nas_path(&req.root_path);
            let clean = display_clean_nas_path(&norm);
            let health = check_nas_health(&clean);

            let ws_name = req
                .name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| {
                    norm.file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| clean.clone())
                });
            let id = format!("nas_{}", &Uuid::new_v4().simple().to_string()[..8]);
            let settings = NasWorkspaceSettings {
                root_path: clean,
                trigger_mode: req.trigger_mode,
                poll_interval_minutes: req.poll_interval_minutes.unwrap_or(10).max(1),
                stability_window_secs: req.stability_window_secs.unwrap_or(5),
                large_file_threshold_mb: req.large_file_threshold_mb.unwrap_or(50),
                ignore_globs: vexel_plugin_snapshot::default_ignore_globs(),
            };

            let ws = workspaces
                .upsert(WorkspaceConfig {
                    id: id.clone(),
                    name: ws_name,
                    source_kind: "nas".into(),
                    version_provider: Some("snapshot".into()),
                    settings: settings.to_json().map_err(|e| e.to_string())?,
                })
                .map_err(|e| e.to_string())?;

            // Automatically compose vexel-plugin-snapshot onto the new NAS workspace
            snapshots
                .attach_workspace(settings.to_snapshot_config(&ws.id))
                .map_err(|e| e.to_string())?;

            let mut initial_snapshot = None;
            let mut initial_snapshot_error: Option<String> = None;
            if req.create_initial_snapshot && health.online {
                match snapshots.create_snapshot(
                    &ws.id,
                    &norm,
                    "NAS 初始入库基线",
                    "manual",
                    false,
                    true,
                ) {
                    Ok(res) => initial_snapshot = Some(res),
                    Err(e) => initial_snapshot_error = Some(e.to_string()),
                }
            }

            Ok(json!({
                "workspace": ws,
                "health": health,
                "initialSnapshot": initial_snapshot,
                "initialSnapshotError": initial_snapshot_error,
            }))
        })()),

        ("nas", "updateSettings") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: NasUpdateSettingsReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let mut ws = workspaces.get(&req.workspace_id).map_err(|e| e.to_string())?;
            if ws.source_kind != "nas" {
                return Err(format!("工作区 '{}' 不是 NAS 数据源", ws.id));
            }
            let mut settings = NasWorkspaceSettings::from_workspace(&ws).map_err(|e| e.to_string())?;
            if let Some(n) = req.name {
                if !n.trim().is_empty() {
                    ws.name = n.trim().to_string();
                }
            }
            if let Some(p) = req.root_path {
                if !p.trim().is_empty() {
                    settings.root_path = display_clean_nas_path(&normalize_nas_path(&p));
                }
            }
            if let Some(m) = req.trigger_mode {
                settings.trigger_mode = m;
            }
            if let Some(i) = req.poll_interval_minutes {
                settings.poll_interval_minutes = i.max(1);
            }
            if let Some(s) = req.stability_window_secs {
                settings.stability_window_secs = s;
            }
            if let Some(t) = req.large_file_threshold_mb {
                settings.large_file_threshold_mb = t;
            }

            ws.settings = settings.to_json().map_err(|e| e.to_string())?;
            let updated = workspaces.upsert(ws).map_err(|e| e.to_string())?;

            let mut snap_cfg: SnapshotConfig = snapshots
                .get_config(&updated.id)
                .map_err(|e| e.to_string())?;
            snap_cfg.large_file_threshold_mb = settings.large_file_threshold_mb;
            snap_cfg.stability_window_secs = settings.stability_window_secs;
            snapshots
                .attach_workspace(snap_cfg)
                .map_err(|e| e.to_string())?;

            serde_json::to_value(updated).map_err(|e| e.to_string())
        })()),

        ("nas", "pollNow") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: NasPollReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces.get(&req.workspace_id).map_err(|e| e.to_string())?;
            let res = poll_nas_workspace(&ws, snapshots, req.force_ingest)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        })()),

        ("nas", "pollAll") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let list = workspaces.list().map_err(|e| e.to_string())?;
            let mut results = Vec::new();
            for ws in list.into_iter().filter(|w| w.source_kind == "nas") {
                if let Ok(r) = poll_nas_workspace(&ws, snapshots, false) {
                    results.push(r);
                }
            }
            serde_json::to_value(results).map_err(|e| e.to_string())
        })()),

        _ => None,
    }
}

/// Spawns a lightweight background NAS poller that only runs when `vexel.workspace.nas` plugin is enabled.
pub fn start_nas_background_poller(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last_poll: HashMap<String, Instant> = HashMap::new();
        let mut last_sig: HashMap<String, String> = HashMap::new();
        let mut ticker = tokio::time::interval(Duration::from_secs(30));
        // Skip the immediate t=0 tick so launching Vexel never triggers a background SMB scan storm on startup
        ticker.tick().await;

        loop {
            ticker.tick().await;

            let (gatekeeper, workspaces, snapshots) = {
                let state = app.state::<HostState>();
                (
                    state.gatekeeper.clone(),
                    state.workspaces.clone(),
                    state.snapshots.clone(),
                )
            };

            // Respect plugin enabled state: if user disabled vexel.workspace.nas, stay completely idle
            if gatekeeper
                .require("vexel.workspace.nas", Capability::FsWorkspaceRead)
                .is_err()
            {
                continue;
            }

            let nas_workspaces: Vec<WorkspaceConfig> = workspaces
                .list()
                .unwrap_or_default()
                .into_iter()
                .filter(|w| w.source_kind == "nas")
                .collect();

            for ws in nas_workspaces {
                let Ok(settings) = NasWorkspaceSettings::from_workspace(&ws) else {
                    continue;
                };
                if settings.trigger_mode == NasTriggerMode::Manual {
                    continue;
                }
                let interval_secs = (settings.poll_interval_minutes.max(1) as u64) * 60;
                if let Some(prev) = last_poll.get(&ws.id) {
                    if prev.elapsed() < Duration::from_secs(interval_secs) {
                        continue;
                    }
                }
                last_poll.insert(ws.id.clone(), Instant::now());

                let ws_clone = ws.clone();
                let snaps_clone = snapshots.clone();
                let poll_res = tokio::task::spawn_blocking(move || {
                    poll_nas_workspace(&ws_clone, &snaps_clone, false).ok()
                })
                .await
                .ok()
                .flatten();

                let Some(res) = poll_res else { continue };
                if !res.online {
                    continue;
                }

                if let Some(rev) = &res.auto_ingested_revision {
                    let _ = app.emit("vexel:nas-poll-event", &res);
                    let _ = app
                        .notification()
                        .builder()
                        .title(format!("Vexel — {} 已自动入库 {}", res.workspace_name, rev.id))
                        .body(format!(
                            "新增 {} / 修改 {} / 重命名 {} / 删除 {}",
                            rev.added, rev.modified, rev.renamed, rev.deleted
                        ))
                        .show();
                } else if res.has_changes {
                    let sig = format!(
                        "{}:{}:{}:{}",
                        res.added, res.modified, res.renamed, res.deleted
                    );
                    if last_sig.get(&ws.id).map(|s| s != &sig).unwrap_or(true) {
                        last_sig.insert(ws.id.clone(), sig);
                        let _ = app.emit("vexel:nas-poll-event", &res);
                        let _ = app
                            .notification()
                            .builder()
                            .title(format!("Vexel — {} 发现 NAS 资源更新", res.workspace_name))
                            .body(format!(
                                "新增 {} / 修改 {} / 重命名 {} / 删除 {}，打开 Vexel 即可一键入库与对比。",
                                res.added, res.modified, res.renamed, res.deleted
                            ))
                            .show();
                    }
                } else {
                    last_sig.remove(&ws.id);
                }
            }
        }
    });
}
