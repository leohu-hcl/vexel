use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use vexel_kernel::{
    normalize_os_path, AssetEntry, AssetLocator, BackendPlugin, CapabilityGatekeeper, ChangeKind,
    DispatchRequest, EventBus, HostEventSink, InstalledPluginRecord, KernelError, KernelResult,
    NoopEventSink, PluginManifest, PluginRegistry, ServiceRegistry, WorkspaceConfig,
    WorkspaceStore, EVENT_PLUGIN_TOGGLED, EVENT_WORKSPACE_REMOVED,
};
use vexel_media_core::MediaCache;
use vexel_plugin_agent::AgentEngine;
use vexel_plugin_local::scan_local_folder;
use vexel_plugin_review::ReviewEngine;
use vexel_plugin_snapshot::SnapshotEngine;
use vexel_primitives::{PluginKvStore, PrimitiveDispatcher};
use vexel_rpc_bridge::SidecarManager;

pub mod marketplace;
pub mod plugins;
pub mod storage;
pub mod workers;

pub use marketplace::{
    fetch_marketplace_index, inspect_vpkg_from_source, install_vpkg_from_source, MarketplaceIndex,
    MarketplacePluginItem,
};
pub use storage::{
    default_data_dir, resolve_data_dir, ClearCacheReport, SetDataDirResult, StorageInfo,
};
pub use vexel_rpc_bridge::SidecarRuntimeStatus;
pub use workers::{start_background_workers, start_background_workers_on};

const BUILTIN_MANIFEST_JSONS: &[(&str, &str)] = &[
    (
        "plugins/workspace-local/manifest.json",
        include_str!("../../../plugins/workspace-local/manifest.json"),
    ),
    (
        "plugins/viewer-image-diff/manifest.json",
        include_str!("../../../plugins/viewer-image-diff/manifest.json"),
    ),
    (
        "plugins/viewer-spine/manifest.json",
        include_str!("../../../plugins/viewer-spine/manifest.json"),
    ),
    (
        "plugins/viewer-rich-formats/manifest.json",
        include_str!("../../../plugins/viewer-rich-formats/manifest.json"),
    ),
    (
        "plugins/tools-canvas/manifest.json",
        include_str!("../../../plugins/tools-canvas/manifest.json"),
    ),
    (
        "plugins/workspace-nas/manifest.json",
        include_str!("../../../plugins/workspace-nas/manifest.json"),
    ),
    (
        "plugins/versioning/manifest.json",
        include_str!("../../../plugins/versioning/manifest.json"),
    ),
    (
        "plugins/workflow-review/manifest.json",
        include_str!("../../../plugins/workflow-review/manifest.json"),
    ),
    (
        "plugins/workflow-agent/manifest.json",
        include_str!("../../../plugins/workflow-agent/manifest.json"),
    ),
    (
        "plugins/tools-diagnostics/manifest.json",
        include_str!("../../../plugins/tools-diagnostics/manifest.json"),
    ),
];

/// Loads all Tier 0 built-in plugin manifests from the repository's single source of truth.
pub fn builtin_plugin_manifests() -> Vec<PluginManifest> {
    BUILTIN_MANIFEST_JSONS
        .iter()
        .map(|(path, raw)| {
            serde_json::from_str::<PluginManifest>(raw)
                .unwrap_or_else(|e| panic!("invalid built-in manifest '{path}': {e}"))
        })
        .collect()
}

pub fn change_kind_str(change: ChangeKind) -> &'static str {
    match change {
        ChangeKind::Added => "added",
        ChangeKind::Modified => "modified",
        ChangeKind::Deleted => "deleted",
        ChangeKind::Renamed => "renamed",
    }
}

/// Shared kernel host context passed to every `BackendPlugin` adapter.
/// Exposes only L0/L1 primitives and decoupled `ServiceRegistry` / `EventBus` contracts.
pub struct RuntimeContext {
    pub data_dir: PathBuf,
    pub gatekeeper: Arc<CapabilityGatekeeper>,
    pub registry: Arc<PluginRegistry>,
    pub workspaces: Arc<WorkspaceStore>,
    pub media_cache: Arc<MediaCache>,
    pub services: Arc<ServiceRegistry>,
    pub events: Arc<EventBus>,
    pub sidecars: Arc<SidecarManager>,
}

impl RuntimeContext {
    pub fn workspace_root_path(&self, ws: &WorkspaceConfig) -> KernelResult<PathBuf> {
        let raw = ws
            .settings
            .get("rootPath")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                KernelError::InvalidArgument(format!("工作区 '{}' 缺少 rootPath 配置", ws.id))
            })?;
        Ok(normalize_os_path(raw))
    }

    /// Canonical `AssetResolver`: resolves CAS blob (when valid) with fallback to workspace-scoped path.
    pub fn resolve_asset_path(
        &self,
        workspace_id: &str,
        rel_path: &str,
        sha256: Option<&str>,
        fallback_to_workspace: bool,
    ) -> KernelResult<PathBuf> {
        if let Some(h) = sha256.filter(|s| !s.is_empty() && !s.starts_with("meta:")) {
            if let Some(snap) = self.services.snapshot_service() {
                match snap.resolve_cas_blob(h) {
                    Ok(p) => return Ok(p),
                    Err(e) if !fallback_to_workspace => return Err(e),
                    Err(_) => {}
                }
            }
        }
        self.workspaces.resolve_scoped_path(workspace_id, rel_path)
    }

    pub fn resolve_entry_file_path(
        &self,
        entry: &AssetEntry,
        ws: &WorkspaceConfig,
    ) -> Option<PathBuf> {
        match &entry.asset_ref.locator {
            AssetLocator::Cas { sha256, .. }
                if !sha256.is_empty() && !sha256.starts_with("meta:") =>
            {
                self.services
                    .snapshot_service()
                    .and_then(|s| s.resolve_cas_blob(sha256).ok())
            }
            AssetLocator::Disk { abs_path } if !abs_path.is_empty() => {
                Some(PathBuf::from(abs_path))
            }
            _ => self
                .workspace_root_path(ws)
                .ok()
                .map(|r| r.join(entry.asset_ref.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))),
        }
    }

    /// Unified asset catalog collector shared by Review, Agent, and CLI hosts.
    pub fn collect_workspace_entries(
        &self,
        ws: &WorkspaceConfig,
        rev_id: Option<&str>,
        from_rev: Option<&str>,
        to_rev: Option<&str>,
        prefer_snapshot_when_versioned: bool,
    ) -> KernelResult<(Vec<(String, Option<String>, AssetEntry, Option<AssetEntry>)>, String)> {
        let root_hint = self.workspace_root_path(ws).ok();
        let snap_svc = self.services.snapshot_service();

        if let (Some(f), Some(t)) = (from_rev, to_rev) {
            let snap = snap_svc.ok_or_else(|| {
                KernelError::PluginInactive("vexel.versioning".into())
            })?;
            let (from_id, to_id, items) =
                snap.diff_revisions(&ws.id, f, t, root_hint.as_deref())?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                if let Some(asset) = item.new_asset.clone().or_else(|| item.old_asset.clone()) {
                    out.push((
                        change_kind_str(item.change).to_string(),
                        item.prev_rel_path,
                        asset,
                        item.old_asset,
                    ));
                }
            }
            let scope = format!("diff:{}->{}", from_id.as_deref().unwrap_or("empty"), to_id);
            return Ok((out, scope));
        }

        if let Some(rid) = rev_id.filter(|s| !s.trim().is_empty()) {
            let snap = snap_svc.ok_or_else(|| {
                KernelError::PluginInactive("vexel.versioning".into())
            })?;
            let revs = snap.list_revision_ids(&ws.id)?;
            let resolved = if rid.eq_ignore_ascii_case("latest") {
                revs.first()
                    .map(|(id, _)| id.clone())
                    .ok_or_else(|| KernelError::AssetNotFound("工作区尚无快照版本".into()))?
            } else {
                revs.iter()
                    .find(|(id, label)| id == rid || label.eq_ignore_ascii_case(rid))
                    .map(|(id, _)| id.clone())
                    .unwrap_or_else(|| rid.to_string())
            };
            let entries = snap.list_revision_entries(&ws.id, &resolved, root_hint.as_deref())?;
            let out = entries
                .into_iter()
                .map(|e| ("snapshot".to_string(), None, e, None))
                .collect();
            return Ok((out, format!("snapshot:{resolved}")));
        }

        let should_use_latest_snap = prefer_snapshot_when_versioned
            || (ws.source_kind == "nas" && ws.version_provider.is_some());
        if should_use_latest_snap && ws.version_provider.is_some() {
            if let Some(snap) = snap_svc {
                if let Ok(revs) = snap.list_revision_ids(&ws.id) {
                    if let Some((latest_id, _)) = revs.first() {
                        let entries = snap.list_revision_entries(
                            &ws.id,
                            latest_id,
                            root_hint.as_deref(),
                        )?;
                        let out = entries
                            .into_iter()
                            .map(|e| ("snapshot".to_string(), None, e, None))
                            .collect();
                        return Ok((out, format!("snapshot:{latest_id}")));
                    }
                }
            }
        }

        let root = self.workspace_root_path(ws)?;
        let scan = scan_local_folder(&ws.id, &root)?;
        let out = scan
            .entries
            .into_iter()
            .map(|e| ("live".to_string(), None, e, None))
            .collect();
        Ok((out, "live-folder".to_string()))
    }
}

/// Headless L2 plugin runtime shared identically by `vexel-desktop` (Tauri) and `vexel-cli`.
pub struct VexelRuntime {
    pub ctx: Arc<RuntimeContext>,
    pub kv: Arc<PluginKvStore>,
    pub primitives: Arc<PrimitiveDispatcher>,
    pub snapshots: Arc<SnapshotEngine>,
    pub reviews: Arc<ReviewEngine>,
    pub agents: Arc<AgentEngine>,
    routes: HashMap<String, Arc<dyn BackendPlugin>>,
}

impl VexelRuntime {
    pub fn open(data_dir: PathBuf) -> Result<Self, String> {
        Self::open_with_sink(data_dir, Arc::new(NoopEventSink))
    }

    pub fn open_with_sink(data_dir: PathBuf, sink: Arc<dyn HostEventSink>) -> Result<Self, String> {
        let gatekeeper = Arc::new(CapabilityGatekeeper::new());
        let registry = Arc::new(
            PluginRegistry::open(&data_dir, gatekeeper.clone()).map_err(|e| e.to_string())?,
        );
        let workspaces =
            Arc::new(WorkspaceStore::open(&data_dir).map_err(|e| e.to_string())?);
        let kv = Arc::new(
            PluginKvStore::open(data_dir.join("plugin-kv.db")).map_err(|e| e.to_string())?,
        );
        let primitives = Arc::new(PrimitiveDispatcher::new(
            gatekeeper.clone(),
            workspaces.clone(),
            kv.clone(),
        ));
        let media_cache = Arc::new(
            MediaCache::open(data_dir.join("media-cache")).map_err(|e| e.to_string())?,
        );
        let services = Arc::new(ServiceRegistry::new());
        let events = Arc::new(EventBus::new(sink));
        let sidecars = Arc::new(SidecarManager::new());

        let snapshots = Arc::new(
            SnapshotEngine::open(data_dir.join("snapshots")).map_err(|e| e.to_string())?,
        );
        let reviews = Arc::new(
            ReviewEngine::open(data_dir.join("reviews")).map_err(|e| e.to_string())?,
        );
        let agents = Arc::new(
            AgentEngine::open(data_dir.join("agent")).map_err(|e| e.to_string())?,
        );

        // Register all Tier 0 built-in manifests from the single source of truth
        for manifest in builtin_plugin_manifests() {
            let _ = registry.register_builtin(manifest);
        }

        // Wire decoupled kernel service traits & storage contributors
        services.register_snapshot_service(snapshots.clone());
        services.register_review_service(reviews.clone());
        services.register_verdict_enricher(agents.clone());
        services.register_storage_contributor(snapshots.clone());
        services.register_storage_contributor(reviews.clone());
        services.register_storage_contributor(agents.clone());

        let ctx = Arc::new(RuntimeContext {
            data_dir,
            gatekeeper,
            registry,
            workspaces,
            media_cache,
            services,
            events,
            sidecars,
        });

        // Self-register all BackendPlugin adapters into the dynamic namespace router
        let plugin_list: Vec<Arc<dyn BackendPlugin>> = vec![
            Arc::new(plugins::local::LocalBackendPlugin::new(ctx.clone())),
            Arc::new(plugins::media::MediaBackendPlugin::new(ctx.clone())),
            Arc::new(plugins::ocr::OcrBackendPlugin::new(ctx.clone())),
            Arc::new(plugins::snapshot::SnapshotBackendPlugin::new(
                ctx.clone(),
                snapshots.clone(),
            )),
            Arc::new(plugins::nas::NasBackendPlugin::new(ctx.clone())),
            Arc::new(plugins::review::ReviewBackendPlugin::new(
                ctx.clone(),
                reviews.clone(),
            )),
            Arc::new(plugins::agent::AgentBackendPlugin::new(
                ctx.clone(),
                agents.clone(),
            )),
            Arc::new(plugins::rpc::RpcBackendPlugin::new(ctx.clone())),
        ];

        let mut routes = HashMap::new();
        for plugin in plugin_list {
            for &ns in plugin.namespaces() {
                routes.insert(ns.to_string(), plugin.clone());
            }
        }

        Ok(Self {
            ctx,
            kv,
            primitives,
            snapshots,
            reviews,
            agents,
            routes,
        })
    }

    pub fn set_event_sink(&self, sink: Arc<dyn HostEventSink>) {
        self.ctx.events.set_sink(sink);
    }

    /// Unified dynamic dispatch router: checks owner-plugin enabled guard, routes to registered
    /// `BackendPlugin`, and falls back to L1 `PrimitiveDispatcher` (`kv`, `fs`, `image`).
    pub fn dispatch(
        &self,
        caller_plugin_id: &str,
        namespace: &str,
        action: &str,
        payload: Value,
    ) -> Result<Value, String> {
        if let Some(plugin) = self.routes.get(namespace) {
            if plugin.require_owner_enabled() {
                if let Err(e) = self.ctx.gatekeeper.require_enabled(plugin.plugin_id()) {
                    return Err(format!(
                        "{}（{}）已停用，无法执行 {namespace}.{action}: {e}",
                        plugin.display_name(),
                        plugin.plugin_id()
                    ));
                }
            }
            return plugin
                .dispatch(DispatchRequest {
                    caller_plugin_id,
                    namespace,
                    action,
                    payload,
                })
                .map_err(|e| e.to_string());
        }

        self.primitives
            .dispatch(caller_plugin_id, namespace, action, payload)
            .map_err(|e| e.to_string())
    }

    /// Removes a workspace and notifies every registered `StorageContributor` + `EventBus`.
    pub fn remove_workspace(&self, workspace_id: &str) -> Result<(), String> {
        for contributor in self.ctx.services.storage_contributors() {
            let _ = contributor.on_workspace_removed(workspace_id);
        }
        self.ctx
            .workspaces
            .remove(workspace_id)
            .map_err(|e| e.to_string())?;
        self.ctx
            .events
            .emit(EVENT_WORKSPACE_REMOVED, &json!({ "workspaceId": workspace_id }));
        Ok(())
    }

    pub fn checkpoint_all_wals(&self) {
        let _ = self.kv.checkpoint_wal();
        for contributor in self.ctx.services.storage_contributors() {
            let _ = contributor.checkpoint_wal();
        }
    }

    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<InstalledPluginRecord, String> {
        if !enabled {
            self.ctx.sidecars.stop_plugin(plugin_id);
        }
        let rec = self
            .ctx
            .registry
            .set_enabled(plugin_id, enabled)
            .map_err(|e| e.to_string())?;
        self.ctx.events.emit(
            EVENT_PLUGIN_TOGGLED,
            &json!({ "pluginId": plugin_id, "enabled": enabled }),
        );
        Ok(rec)
    }

    pub fn run_storage_action(
        &self,
        contributor_id: &str,
        action: &str,
        payload: Value,
    ) -> Result<Value, String> {
        for contributor in self.ctx.services.storage_contributors() {
            if contributor.contributor_id() == contributor_id {
                return contributor
                    .run_storage_action(action, payload)
                    .map_err(|e| e.to_string());
            }
        }
        Err(format!("unknown storage contributor '{contributor_id}'"))
    }

    pub fn resolve_cas_blob(&self, sha256: &str) -> KernelResult<PathBuf> {
        let snap = self
            .ctx
            .services
            .snapshot_service()
            .ok_or_else(|| KernelError::PluginInactive("vexel.versioning".into()))?;
        snap.resolve_cas_blob(sha256)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::fs;
    use vexel_kernel::{validate_plugin_id, PluginTier, CURRENT_PLUGIN_API_VERSION};

    #[test]
    fn builtin_manifests_load_from_single_source_of_truth() {
        let manifests = builtin_plugin_manifests();
        assert_eq!(manifests.len(), 10);
        let mut seen = HashSet::new();
        for m in manifests {
            validate_plugin_id(&m.id).unwrap();
            assert!(seen.insert(m.id.clone()), "duplicate plugin id: {}", m.id);
            assert_eq!(m.tier, PluginTier::BuiltIn);
            assert_eq!(m.api_version, CURRENT_PLUGIN_API_VERSION);
        }
    }

    #[test]
    fn headless_runtime_dispatches_and_enforces_owner_toggle() {
        let tmp = std::env::temp_dir().join("vexel_runtime_unit_test");
        let _ = fs::remove_dir_all(&tmp);
        let runtime = VexelRuntime::open(tmp.join("data")).unwrap();

        // Primitives work through the unified router
        runtime
            .dispatch(
                "vexel.tools.diagnostics",
                "kv",
                "set",
                json!({ "key": "ping", "value": "pong" }),
            )
            .unwrap();
        let got = runtime
            .dispatch(
                "vexel.tools.diagnostics",
                "kv",
                "get",
                json!({ "key": "ping" }),
            )
            .unwrap();
        assert_eq!(got, json!("pong"));

        // Disabling vexel.versioning blocks snapshot.* via BackendPlugin owner guard
        runtime
            .ctx
            .registry
            .set_enabled("vexel.versioning", false)
            .unwrap();
        let blocked = runtime.dispatch(
            "vexel.versioning",
            "snapshot",
            "verifyCas",
            json!({ "fullHash": false }),
        );
        assert!(blocked.is_err());

        // Removing a workspace notifies all storage contributors cleanly
        let src_dir = tmp.join("folder");
        fs::create_dir_all(&src_dir).unwrap();
        let open_res = runtime
            .dispatch(
                "vexel.workspace.local",
                "local",
                "openFolder",
                json!({ "rootPath": src_dir.to_string_lossy() }),
            )
            .unwrap();
        let ws_id = open_res["workspace"]["id"].as_str().unwrap().to_string();
        runtime.remove_workspace(&ws_id).unwrap();
        assert!(runtime.ctx.workspaces.get(&ws_id).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn event_driven_agent_review_writeback_respects_review_plugin_toggle() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_runtime_event_writeback_{}",
            uuid::Uuid::new_v4()
        ));
        let runtime = VexelRuntime::open(tmp.join("data")).unwrap();

        // 1. Enabled review plugin subscribes to agent review completion and writes back Rejected
        runtime.ctx.events.emit(
            vexel_kernel::EVENT_AGENT_REVIEW_COMPLETED,
            &json!({
                "workspaceId": "ws_evt",
                "relPath": "ui/icon.png",
                "contentHash": "sha_1",
                "verdict": "reject",
                "risk": "high",
                "tool": "claude",
                "suggestedNote": "锯齿严重",
                "summary": "边缘锯齿",
                "writebackMode": "mark_rejected"
            }),
        );
        let rec = runtime
            .reviews
            .get_review_for_asset("ws_evt", "ui/icon.png", "sha_1")
            .unwrap()
            .expect("review should be written back via EventBus");
        assert_eq!(rec.status, vexel_kernel::ReviewStatus::Rejected);
        assert!(rec.human_note.contains("[AI/claude] 锯齿严重"));

        // 2. Disabling review plugin suppresses subsequent event writebacks
        runtime
            .set_plugin_enabled("vexel.workflow.review", false)
            .unwrap();
        runtime.ctx.events.emit(
            vexel_kernel::EVENT_AGENT_REVIEW_COMPLETED,
            &json!({
                "workspaceId": "ws_evt",
                "relPath": "ui/icon_2.png",
                "contentHash": "sha_2",
                "verdict": "reject",
                "risk": "high",
                "tool": "claude",
                "suggestedNote": "不应写入",
                "summary": "不应写入",
                "writebackMode": "mark_rejected"
            }),
        );
        let suppressed = runtime
            .reviews
            .get_review_for_asset("ws_evt", "ui/icon_2.png", "sha_2")
            .unwrap();
        assert!(suppressed.is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}
