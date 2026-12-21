use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use vexel_kernel::{
    default_snapshot_ignore_globs, display_clean_os_path, normalize_os_path, BackendPlugin,
    Capability, DispatchRequest, KernelError, KernelResult, WorkspaceConfig,
};
use vexel_plugin_nas::{
    check_nas_health, poll_nas_workspace, NasTriggerMode, NasWorkspaceSettings,
};

use crate::RuntimeContext;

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

pub struct NasBackendPlugin {
    ctx: Arc<RuntimeContext>,
}

impl NasBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>) -> Self {
        Self { ctx }
    }

    fn active_snapshot_service(&self) -> Option<Arc<dyn vexel_kernel::SnapshotService>> {
        if self.ctx.gatekeeper.is_enabled("vexel.versioning") {
            self.ctx.services.snapshot_service()
        } else {
            None
        }
    }
}

impl BackendPlugin for NasBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.workspace.nas"
    }

    fn display_name(&self) -> &'static str {
        "NAS 插件"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["nas"]
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match req.action {
            "checkHealth" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: NasCheckHealthReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let health = check_nas_health(&body.path);
                serde_json::to_value(health).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "addWorkspace" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: NasAddWorkspaceReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let norm = normalize_os_path(&body.root_path);
                let clean = display_clean_os_path(&norm);
                let health = check_nas_health(&clean);

                let ws_name = body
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
                    trigger_mode: body.trigger_mode,
                    poll_interval_minutes: body.poll_interval_minutes.unwrap_or(10).max(1),
                    stability_window_secs: body.stability_window_secs.unwrap_or(5),
                    large_file_threshold_mb: body.large_file_threshold_mb.unwrap_or(50),
                    ignore_globs: default_snapshot_ignore_globs(),
                };

                let snap_svc = self.active_snapshot_service();
                let ws = self.ctx.workspaces.upsert(WorkspaceConfig {
                    id: id.clone(),
                    name: ws_name,
                    source_kind: "nas".into(),
                    version_provider: snap_svc.as_ref().map(|_| "snapshot".to_string()),
                    settings: settings.to_json()?,
                })?;

                let mut initial_snapshot = None;
                let mut initial_snapshot_error: Option<String> = None;
                if let Some(snap) = snap_svc {
                    snap.sync_workspace_settings(&ws.id, settings.to_snapshot_attach_settings())?;
                    if body.create_initial_snapshot && health.online {
                        match snap.ingest_snapshot(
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
                }

                Ok(json!({
                    "workspace": ws,
                    "health": health,
                    "initialSnapshot": initial_snapshot,
                    "initialSnapshotError": initial_snapshot_error,
                }))
            }
            "updateSettings" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: NasUpdateSettingsReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let mut ws = self.ctx.workspaces.get(&body.workspace_id)?;
                if ws.source_kind != "nas" {
                    return Err(KernelError::InvalidArgument(format!(
                        "工作区 '{}' 不是 NAS 数据源",
                        ws.id
                    )));
                }
                let mut settings = NasWorkspaceSettings::from_workspace(&ws)?;
                if let Some(n) = body.name {
                    if !n.trim().is_empty() {
                        ws.name = n.trim().to_string();
                    }
                }
                if let Some(p) = body.root_path {
                    if !p.trim().is_empty() {
                        settings.root_path = display_clean_os_path(&normalize_os_path(&p));
                    }
                }
                if let Some(m) = body.trigger_mode {
                    settings.trigger_mode = m;
                }
                if let Some(i) = body.poll_interval_minutes {
                    settings.poll_interval_minutes = i.max(1);
                }
                if let Some(s) = body.stability_window_secs {
                    settings.stability_window_secs = s;
                }
                if let Some(t) = body.large_file_threshold_mb {
                    settings.large_file_threshold_mb = t;
                }

                ws.settings = settings.to_json()?;
                let updated = self.ctx.workspaces.upsert(ws)?;

                if let Some(snap) = self.active_snapshot_service() {
                    snap.sync_workspace_settings(
                        &updated.id,
                        settings.to_snapshot_attach_settings(),
                    )?;
                }

                serde_json::to_value(updated).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "pollNow" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: NasPollReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let snap = self.active_snapshot_service();
                let res = poll_nas_workspace(&ws, snap.as_deref(), body.force_ingest)?;
                serde_json::to_value(res).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "pollAll" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let list = self.ctx.workspaces.list()?;
                let snap = self.active_snapshot_service();
                let mut results = Vec::new();
                for ws in list.into_iter().filter(|w| w.source_kind == "nas") {
                    if let Ok(r) = poll_nas_workspace(&ws, snap.as_deref(), false) {
                        results.push(r);
                    }
                }
                serde_json::to_value(results).map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action 'nas.{}'",
                req.action
            ))),
        }
    }
}
