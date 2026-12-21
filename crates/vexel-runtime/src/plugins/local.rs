use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use vexel_kernel::{
    display_clean_os_path, normalize_os_path, resolve_asset_review_hash, BackendPlugin,
    Capability, DispatchRequest, KernelError, KernelResult, WorkspaceConfig,
    EVENT_LARGE_CACHE_PROGRESS,
};
use vexel_media_core::extension_lower;
use vexel_plugin_local::{build_adhoc_diff, scan_local_folder, scan_local_folder_with_hints};

use crate::RuntimeContext;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenLocalFolderReq {
    root_path: String,
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceIdReq {
    workspace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAdhocDiffReq {
    left_path: String,
    right_path: String,
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportAssetReq {
    workspace_id: String,
    rel_path: String,
    sha256: Option<String>,
    dest_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheLargeFileReq {
    workspace_id: String,
    rel_path: String,
    transfer_id: Option<String>,
    #[serde(default)]
    force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvictLargeCacheReq {
    workspace_id: String,
    rel_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveAssetPathReq {
    workspace_id: String,
    rel_path: String,
    sha256: Option<String>,
    #[serde(default)]
    materialize_preview: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollectEntriesReq {
    workspace_id: String,
    rev_id: Option<String>,
    from_rev: Option<String>,
    to_rev: Option<String>,
    #[serde(default)]
    prefer_snapshot: bool,
    #[serde(default = "default_true")]
    include_resolved_paths: bool,
}

fn default_true() -> bool {
    true
}

pub struct LocalBackendPlugin {
    ctx: Arc<RuntimeContext>,
}

impl LocalBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>) -> Self {
        Self { ctx }
    }
}

impl BackendPlugin for LocalBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.workspace.local"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["local", "asset"]
    }

    fn require_owner_enabled(&self) -> bool {
        // `asset.*` primitives (export/large-cache) remain available to other enabled plugins
        false
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match (req.namespace, req.action) {
            ("local", "openFolder") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: OpenLocalFolderReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let canon = fs::canonicalize(&body.root_path)?;
                let canon_str = canon.to_string_lossy().to_string();

                let existing = self.ctx.workspaces.list()?.into_iter().find(|w| {
                    w.source_kind == "local"
                        && w.settings.get("rootPath").and_then(|v| v.as_str()) == Some(&canon_str)
                });

                let ws = if let Some(w) = existing {
                    w
                } else {
                    let folder_name = body.name.unwrap_or_else(|| {
                        canon
                            .file_name()
                            .map(|s| s.to_string_lossy().to_string())
                            .unwrap_or_else(|| canon_str.clone())
                    });
                    let id = format!("local_{}", &Uuid::new_v4().simple().to_string()[..8]);
                    self.ctx.workspaces.upsert(WorkspaceConfig {
                        id,
                        name: folder_name,
                        source_kind: "local".into(),
                        version_provider: None,
                        settings: json!({ "rootPath": canon_str }),
                    })?
                };

                let mut scan = scan_local_folder(&ws.id, &canon)?;
                if let Some(snap) = self.ctx.services.snapshot_service() {
                    snap.annotate_large_cache(&ws, &mut scan.entries);
                }
                Ok(json!({ "workspace": ws, "scan": scan }))
            }
            ("local", "scan") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: WorkspaceIdReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let norm = self.ctx.workspace_root_path(&ws)?;

                let snap_svc = self.ctx.services.snapshot_service();
                let dim_hints = if ws.version_provider.is_some() {
                    snap_svc.as_ref().and_then(|snap| {
                        let revs = snap.list_revision_ids(&ws.id).ok()?;
                        let (latest_id, _) = revs.first()?;
                        let entries = snap
                            .list_revision_entries(&ws.id, latest_id, Some(&norm))
                            .ok()?;
                        let mut map = HashMap::with_capacity(entries.len());
                        for e in entries {
                            if let (Some(w), Some(h)) = (e.width, e.height) {
                                map.insert(
                                    (e.asset_ref.rel_path, e.size_bytes, e.modified_ms),
                                    (w, h),
                                );
                            }
                        }
                        Some(map)
                    })
                } else {
                    None
                };

                let mut scan = scan_local_folder_with_hints(&ws.id, &norm, dim_hints.as_ref())?;
                if let Some(snap) = snap_svc {
                    snap.annotate_large_cache(&ws, &mut scan.entries);
                }
                serde_json::to_value(scan).map_err(|e| KernelError::Internal(e.to_string()))
            }
            ("local", "createAdhocDiff") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: CreateAdhocDiffReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let left_canon = fs::canonicalize(&body.left_path)?;
                let right_canon = fs::canonicalize(&body.right_path)?;
                let id = format!("adhoc_{}", &Uuid::new_v4().simple().to_string()[..8]);
                let diff = build_adhoc_diff(&id, &left_canon, &right_canon)?;
                let title = body
                    .name
                    .unwrap_or_else(|| format!("对比：{} ⇄ {}", diff.left_label, diff.right_label));
                let ws = self.ctx.workspaces.upsert(WorkspaceConfig {
                    id: id.clone(),
                    name: title,
                    source_kind: "adhoc".into(),
                    version_provider: None,
                    settings: json!({
                        "mode": diff.mode,
                        "leftPath": left_canon.to_string_lossy(),
                        "rightPath": right_canon.to_string_lossy(),
                    }),
                })?;
                Ok(json!({ "workspace": ws, "diff": diff }))
            }
            ("local", "loadAdhocDiff") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: WorkspaceIdReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let left = ws
                    .settings
                    .get("leftPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| {
                        KernelError::InvalidArgument("adhoc workspace missing leftPath".into())
                    })?;
                let right = ws
                    .settings
                    .get("rightPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| {
                        KernelError::InvalidArgument("adhoc workspace missing rightPath".into())
                    })?;
                let diff = build_adhoc_diff(&ws.id, left, right)?;
                serde_json::to_value(diff).map_err(|e| KernelError::Internal(e.to_string()))
            }
            ("asset", "exportFile") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: ExportAssetReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let dest_trimmed = body.dest_path.trim();
                if dest_trimmed.is_empty() {
                    return Err(KernelError::InvalidArgument("目标保存路径不能为空".into()));
                }
                let source_path = self.ctx.resolve_asset_path(
                    &body.workspace_id,
                    &body.rel_path,
                    body.sha256.as_deref(),
                    true,
                )?;
                if !source_path.is_file() {
                    return Err(KernelError::AssetNotFound(format!(
                        "源文件不存在或无法访问（如 NAS 目录离线）: {}",
                        source_path.display()
                    )));
                }
                let dest_path = PathBuf::from(dest_trimmed);
                if let Some(parent) = dest_path.parent() {
                    if !parent.as_os_str().is_empty() {
                        fs::create_dir_all(parent)?;
                    }
                }
                let same_file = match (fs::canonicalize(&source_path), fs::canonicalize(&dest_path))
                {
                    (Ok(a), Ok(b)) => a == b,
                    _ => false,
                };
                let size_bytes = if same_file {
                    fs::metadata(&source_path).map(|m| m.len()).unwrap_or(0)
                } else {
                    fs::copy(&source_path, &dest_path)?
                };
                Ok(json!({
                    "destPath": dest_path.to_string_lossy(),
                    "sizeBytes": size_bytes,
                }))
            }
            ("asset", "cacheLargeFile") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: CacheLargeFileReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let root_raw = ws
                    .settings
                    .get("rootPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| {
                        KernelError::InvalidArgument(format!(
                            "工作区 '{}' 缺少源目录路径 rootPath",
                            ws.id
                        ))
                    })?;
                let source_root = normalize_os_path(root_raw);
                let snap = self
                    .ctx
                    .services
                    .snapshot_service()
                    .ok_or_else(|| KernelError::PluginInactive("vexel.versioning".into()))?;
                let threshold_mb = snap.effective_large_threshold_mb(&ws);
                let transfer_id = body
                    .transfer_id
                    .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
                let started_at = Instant::now();
                let ws_id_ev = ws.id.clone();
                let rel_ev = body.rel_path.replace('\\', "/");
                let events = self.ctx.events.clone();

                let progress_cb = move |copied: u64, total: u64, phase: &str| {
                    let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
                    let pct = if total > 0 {
                        ((copied as f64 / total as f64) * 100.0).min(100.0)
                    } else if phase == "done" || phase == "up_to_date" {
                        100.0
                    } else {
                        0.0
                    };
                    let bps = if phase == "copying" || phase == "finalizing" || phase == "done" {
                        (copied as f64 / elapsed) as u64
                    } else {
                        0
                    };
                    events.emit(
                        EVENT_LARGE_CACHE_PROGRESS,
                        &json!({
                            "transferId": transfer_id,
                            "workspaceId": ws_id_ev,
                            "relPath": rel_ev,
                            "copiedBytes": copied,
                            "totalBytes": total,
                            "percent": (pct * 10.0).round() / 10.0,
                            "bytesPerSec": bps,
                            "phase": phase,
                        }),
                    );
                };

                snap.cache_large_file(
                    &ws.id,
                    &body.rel_path.replace('\\', "/"),
                    &source_root,
                    threshold_mb,
                    body.force,
                    &progress_cb,
                )
            }
            ("asset", "evictLargeCache") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: EvictLargeCacheReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let snap = self
                    .ctx
                    .services
                    .snapshot_service()
                    .ok_or_else(|| KernelError::PluginInactive("vexel.versioning".into()))?;
                snap.evict_large_cache(Some(&body.workspace_id), body.rel_path.as_deref())
            }
            ("asset", "resolvePath") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: ResolveAssetPathReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                if body.materialize_preview {
                    self.ctx
                        .gatekeeper
                        .require(plugin_id, Capability::ImagePrimitives)?;
                }
                let resolved = self.ctx.resolve_asset_path(
                    &body.workspace_id,
                    &body.rel_path,
                    body.sha256.as_deref(),
                    true,
                )?;
                let ext = extension_lower(&body.rel_path);
                let needs_materialize = body.materialize_preview
                    && matches!(ext.as_str(), "psd" | "psb" | "svg");
                let (final_path, final_ext, is_materialized) = if needs_materialize {
                    let preview_path = self
                        .ctx
                        .media_cache
                        .get_or_create_preview_with_ext(&resolved, &ext)?;
                    let p_ext = preview_path
                        .extension()
                        .and_then(|s| s.to_str())
                        .map(|s| s.to_ascii_lowercase())
                        .unwrap_or_else(|| "png".into());
                    (preview_path, p_ext, true)
                } else {
                    (resolved, ext, false)
                };
                Ok(json!({
                    "path": display_clean_os_path(&final_path),
                    "ext": final_ext,
                    "isMaterializedPreview": is_materialized,
                }))
            }
            ("asset", "collectEntries") => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: CollectEntriesReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let (raw_items, scope) = self.ctx.collect_workspace_entries(
                    &ws,
                    body.rev_id.as_deref(),
                    body.from_rev.as_deref(),
                    body.to_rev.as_deref(),
                    body.prefer_snapshot,
                )?;
                let items: Vec<Value> = raw_items
                    .into_iter()
                    .map(|(change, prev_rel_path, asset, old_asset)| {
                        let content_hash = resolve_asset_review_hash(&asset);
                        let source_path = if body.include_resolved_paths {
                            self.ctx
                                .resolve_entry_file_path(&asset, &ws)
                                .map(|p| display_clean_os_path(&p))
                        } else {
                            None
                        };
                        json!({
                            "change": change,
                            "prevRelPath": prev_rel_path,
                            "contentHash": content_hash,
                            "sourcePath": source_path,
                            "asset": asset,
                            "oldAsset": old_asset,
                        })
                    })
                    .collect();
                Ok(json!({
                    "workspaceId": ws.id,
                    "workspaceName": ws.name,
                    "scope": scope,
                    "items": items,
                }))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action '{}.{}'",
                req.namespace, req.action
            ))),
        }
    }
}
