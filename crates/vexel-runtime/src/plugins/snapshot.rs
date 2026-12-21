use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};

use vexel_kernel::{BackendPlugin, Capability, DispatchRequest, KernelError, KernelResult};
use vexel_plugin_snapshot::SnapshotEngine;

use crate::RuntimeContext;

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

pub struct SnapshotBackendPlugin {
    ctx: Arc<RuntimeContext>,
    snapshots: Arc<SnapshotEngine>,
}

impl SnapshotBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>, snapshots: Arc<SnapshotEngine>) -> Self {
        Self { ctx, snapshots }
    }
}

impl BackendPlugin for SnapshotBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.versioning"
    }

    fn display_name(&self) -> &'static str {
        "版本插件"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["snapshot"]
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match req.action {
            "attach" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: SnapshotAttachReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let mut ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let mut cfg = self.snapshots.get_config(&ws.id)?;
                if let Some(t) = body.large_file_threshold_mb {
                    cfg.large_file_threshold_mb = t;
                }
                if let Some(s) = body.stability_window_secs {
                    cfg.stability_window_secs = s;
                }
                if let Some(globs) = body.ignore_globs {
                    if !globs.is_empty() {
                        cfg.ignore_globs = globs;
                    }
                }
                let saved_cfg = self.snapshots.attach_workspace(cfg)?;
                ws.version_provider = Some("snapshot".into());
                let updated_ws = self.ctx.workspaces.upsert(ws)?;

                let mut initial_result = None;
                if body.create_initial_snapshot {
                    let root = self.ctx.workspace_root_path(&updated_ws)?;
                    let note = body
                        .initial_note
                        .unwrap_or_else(|| "启用本地 CAS 快照（初始基线）".into());
                    let created = self.snapshots.create_snapshot(
                        &updated_ws.id,
                        &root,
                        &note,
                        "manual",
                        false,
                        true,
                    )?;
                    initial_result = Some(created);
                }

                Ok(json!({
                    "workspace": updated_ws,
                    "config": saved_cfg,
                    "initialSnapshot": initial_result,
                }))
            }
            "config" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let cfg = self.snapshots.get_config(&body.workspace_id)?;
                serde_json::to_value(cfg).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "preview" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: SnapshotPreviewReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let root = self.ctx.workspace_root_path(&ws)?;
                let preview = self.snapshots.scan_preview(&ws.id, &root, body.force_strict)?;
                serde_json::to_value(preview).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "create" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: SnapshotCreateReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let mut ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let root = self.ctx.workspace_root_path(&ws)?;
                if ws.version_provider.is_none() {
                    ws.version_provider = Some("snapshot".into());
                    let _ = self.ctx.workspaces.upsert(ws.clone());
                }
                let trigger = body.trigger_kind.as_deref().unwrap_or("manual");
                let created = self.snapshots.create_snapshot(
                    &ws.id,
                    &root,
                    &body.note,
                    trigger,
                    body.force_strict,
                    body.allow_empty_diff,
                )?;
                serde_json::to_value(created).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "listRevisions" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let revs = self.snapshots.list_revisions_sync(&body.workspace_id)?;
                serde_json::to_value(revs).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "getBaseline" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let baseline = self.snapshots.get_baseline_sync(&body.workspace_id)?;
                Ok(json!({ "baselineRevId": baseline }))
            }
            "setBaseline" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: SetBaselineReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                self.snapshots
                    .set_baseline_sync(&body.workspace_id, &body.rev_id)?;
                Ok(json!({ "ok": true, "baselineRevId": body.rev_id }))
            }
            "listEntries" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: ListEntriesReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let root = self
                    .ctx
                    .workspaces
                    .get(&body.workspace_id)
                    .ok()
                    .and_then(|w| self.ctx.workspace_root_path(&w).ok());
                let entries = self.snapshots.list_revision_entries(
                    &body.workspace_id,
                    &body.rev_id,
                    root.as_deref(),
                )?;
                serde_json::to_value(entries).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "diff" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: SnapshotDiffReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let root = self
                    .ctx
                    .workspaces
                    .get(&body.workspace_id)
                    .ok()
                    .and_then(|w| self.ctx.workspace_root_path(&w).ok());
                let diff = self.snapshots.diff_revisions_sync(
                    &body.workspace_id,
                    &body.from_rev,
                    &body.to_rev,
                    root.as_deref(),
                )?;
                serde_json::to_value(diff).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "fileHistory" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: FileHistoryReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let root = self
                    .ctx
                    .workspaces
                    .get(&body.workspace_id)
                    .ok()
                    .and_then(|w| self.ctx.workspace_root_path(&w).ok());
                let history = self.snapshots.file_history(
                    &body.workspace_id,
                    &body.rel_path,
                    root.as_deref(),
                )?;
                serde_json::to_value(history).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "hydrate" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: HydrateReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let root = self.ctx.workspace_root_path(&ws)?;
                let updated = self.snapshots.hydrate_entry(
                    &ws.id,
                    &body.rev_id,
                    &body.rel_path,
                    &root,
                )?;
                serde_json::to_value(updated).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "stats" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let stats = self.snapshots.storage_stats(&body.workspace_id)?;
                serde_json::to_value(stats).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "verifyCas" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: SnapshotVerifyCasReq = if req.payload.is_null() {
                    SnapshotVerifyCasReq { full_hash: false }
                } else {
                    serde_json::from_value(req.payload)
                        .map_err(|e| KernelError::InvalidArgument(e.to_string()))?
                };
                let report = self.snapshots.verify_cas(body.full_hash)?;
                serde_json::to_value(report).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "gcCas" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let report = self.snapshots.gc_orphans()?;
                serde_json::to_value(report).map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action 'snapshot.{}'",
                req.action
            ))),
        }
    }
}
