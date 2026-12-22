use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use vexel_kernel::{
    extract_manifest_l10n_from_json, normalize_locale_preference, normalize_os_path,
    resolve_effective_locale, resolve_locale_preference_with_bootstrap, write_bootstrap_locale,
    AssetEntry, AssetLocator, BackendPlugin, CapabilityGatekeeper, ChangeKind, DispatchRequest,
    EventBus, HostEventSink, InstalledPluginRecord, KernelError, KernelResult, NoopEventSink,
    PluginManifest, PluginRegistry, ServiceRegistry, WorkspaceConfig, WorkspaceStore,
    EVENT_LOCALE_CHANGED, EVENT_PLUGIN_TOGGLED, EVENT_WORKSPACE_REMOVED,
};
use vexel_media_core::MediaCache;
use vexel_plugin_local::scan_local_folder;
use vexel_plugin_snapshot::SnapshotEngine;
use vexel_primitives::{PluginKvStore, PrimitiveDispatcher};
use vexel_rpc_bridge::SidecarManager;

pub mod marketplace;
pub mod plugins;
pub mod storage;
pub mod updater;
pub mod workers;

pub use marketplace::{
    fetch_marketplace_index, inspect_vpkg_from_source, install_vpkg_from_source,
    install_vpkg_from_source_with_progress, MarketplaceIndex, MarketplacePluginI18n,
    MarketplacePluginItem, PluginInstallProgress,
};
pub use storage::{
    default_data_dir, resolve_data_dir, ClearCacheReport, SetDataDirResult, StorageInfo,
};
pub use updater::{
    check_app_update, compare_semver, download_app_update_with_progress,
    is_path_inside_updates_dir, AppUpdateInfo, AppUpdateProgress, DownloadedUpdateResult,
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
        "plugins/workspace-nas/manifest.json",
        include_str!("../../../plugins/workspace-nas/manifest.json"),
    ),
    (
        "plugins/versioning/manifest.json",
        include_str!("../../../plugins/versioning/manifest.json"),
    ),
];

const BUILTIN_LOCALE_JSONS: &[(&str, &str, &str)] = &[
    (
        "vexel.workspace.local",
        "zh-CN",
        include_str!("../../../plugins/workspace-local/locales/zh-CN.json"),
    ),
    (
        "vexel.workspace.local",
        "en",
        include_str!("../../../plugins/workspace-local/locales/en.json"),
    ),
    (
        "vexel.viewer.image-diff",
        "zh-CN",
        include_str!("../../../plugins/viewer-image-diff/locales/zh-CN.json"),
    ),
    (
        "vexel.viewer.image-diff",
        "en",
        include_str!("../../../plugins/viewer-image-diff/locales/en.json"),
    ),
    (
        "vexel.workspace.nas",
        "zh-CN",
        include_str!("../../../plugins/workspace-nas/locales/zh-CN.json"),
    ),
    (
        "vexel.workspace.nas",
        "en",
        include_str!("../../../plugins/workspace-nas/locales/en.json"),
    ),
    (
        "vexel.versioning",
        "zh-CN",
        include_str!("../../../plugins/versioning/locales/zh-CN.json"),
    ),
    (
        "vexel.versioning",
        "en",
        include_str!("../../../plugins/versioning/locales/en.json"),
    ),
];

/// Loads all Tier 0 built-in plugin manifests from the repository's single source of truth,
/// including localized `$manifest` metadata extracted from embedded `locales/*.json` bundles.
pub fn builtin_plugin_manifests() -> Vec<PluginManifest> {
    BUILTIN_MANIFEST_JSONS
        .iter()
        .map(|(path, raw)| {
            let mut manifest = serde_json::from_str::<PluginManifest>(raw)
                .unwrap_or_else(|e| panic!("invalid built-in manifest '{path}': {e}"));
            for (plugin_id, locale, loc_raw) in BUILTIN_LOCALE_JSONS {
                if *plugin_id == manifest.id {
                    if let Some(entries) = extract_manifest_l10n_from_json(loc_raw) {
                        manifest
                            .manifest_l10n
                            .insert((*locale).to_string(), entries);
                    }
                }
            }
            manifest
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocaleInfo {
    pub preference: String,
    pub effective_locale: String,
    pub env_override: Option<String>,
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
    pub locale_preference: RwLock<String>,
    pub locale: RwLock<String>,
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

        let default_dir = default_data_dir();
        let initial_pref = resolve_locale_preference_with_bootstrap(&default_dir);
        let initial_effective = resolve_effective_locale(&initial_pref, None);
        sidecars.set_locale(&initial_effective);

        let snapshots = Arc::new(
            SnapshotEngine::open(data_dir.join("snapshots")).map_err(|e| e.to_string())?,
        );

        // Register all Tier 0 built-in manifests from the single source of truth
        for manifest in builtin_plugin_manifests() {
            let _ = registry.register_builtin(manifest);
        }

        // Wire decoupled kernel service traits & storage contributors
        services.register_snapshot_service(snapshots.clone());
        services.register_storage_contributor(snapshots.clone());

        let ctx = Arc::new(RuntimeContext {
            data_dir,
            gatekeeper,
            registry,
            workspaces,
            media_cache,
            services,
            events,
            sidecars,
            locale_preference: RwLock::new(initial_pref),
            locale: RwLock::new(initial_effective),
        });

        // Self-register all BackendPlugin adapters into the dynamic namespace router
        let plugin_list: Vec<Arc<dyn BackendPlugin>> = vec![
            Arc::new(plugins::local::LocalBackendPlugin::new(ctx.clone())),
            Arc::new(plugins::media::MediaBackendPlugin::new(ctx.clone())),
            Arc::new(plugins::snapshot::SnapshotBackendPlugin::new(
                ctx.clone(),
                snapshots.clone(),
            )),
            Arc::new(plugins::nas::NasBackendPlugin::new(ctx.clone())),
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
            routes,
        })
    }

    pub fn set_event_sink(&self, sink: Arc<dyn HostEventSink>) {
        self.ctx.events.set_sink(sink);
    }

    pub fn effective_locale(&self) -> String {
        self.ctx
            .locale
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "zh-CN".to_string())
    }

    pub fn locale_info(&self, system_hint: Option<&str>) -> LocaleInfo {
        let env_override = std::env::var("VEXEL_LOCALE")
            .ok()
            .as_deref()
            .and_then(normalize_locale_preference);
        let preference = env_override.clone().unwrap_or_else(|| {
            self.ctx
                .locale_preference
                .read()
                .map(|g| g.clone())
                .unwrap_or_else(|_| "system".to_string())
        });
        let effective = resolve_effective_locale(&preference, system_hint);
        let prev = self.effective_locale();
        if prev != effective {
            if let Ok(mut g) = self.ctx.locale.write() {
                *g = effective.clone();
            }
            self.ctx.sidecars.set_locale(&effective);
        }
        LocaleInfo {
            preference,
            effective_locale: effective,
            env_override,
        }
    }

    pub fn set_locale(
        &self,
        preference: &str,
        system_hint: Option<&str>,
    ) -> Result<LocaleInfo, String> {
        let norm = normalize_locale_preference(preference)
            .ok_or_else(|| format!("invalid locale preference '{preference}'"))?;
        let default_dir = default_data_dir();
        write_bootstrap_locale(&default_dir, Some(&norm)).map_err(|e| e.to_wire_string())?;
        if let Ok(mut g) = self.ctx.locale_preference.write() {
            *g = norm.clone();
        }
        let env_override = std::env::var("VEXEL_LOCALE")
            .ok()
            .as_deref()
            .and_then(normalize_locale_preference);
        let active_pref = env_override.clone().unwrap_or_else(|| norm.clone());
        let effective = resolve_effective_locale(&active_pref, system_hint);
        if let Ok(mut g) = self.ctx.locale.write() {
            *g = effective.clone();
        }
        self.ctx.sidecars.set_locale(&effective);
        self.ctx.events.emit(
            EVENT_LOCALE_CHANGED,
            &json!({
                "preference": active_pref,
                "effectiveLocale": effective,
            }),
        );
        Ok(LocaleInfo {
            preference: active_pref,
            effective_locale: effective,
            env_override,
        })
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
                    return Err(e.to_wire_string());
                }
            }
            return plugin
                .dispatch(DispatchRequest {
                    caller_plugin_id,
                    namespace,
                    action,
                    payload,
                })
                .map_err(|e| e.to_wire_string());
        }

        self.primitives
            .dispatch(caller_plugin_id, namespace, action, payload)
            .map_err(|e| e.to_wire_string())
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
        assert_eq!(manifests.len(), 4);
        let mut seen = HashSet::new();
        for m in manifests {
            validate_plugin_id(&m.id).unwrap();
            assert!(seen.insert(m.id.clone()), "duplicate plugin id: {}", m.id);
            assert_eq!(m.tier, PluginTier::BuiltIn);
            assert_eq!(m.api_version, CURRENT_PLUGIN_API_VERSION);
            assert!(m.locales.is_some(), "built-in plugin '{}' should declare locales", m.id);
            let en = m
                .manifest_l10n
                .get("en")
                .unwrap_or_else(|| panic!("built-in plugin '{}' missing en manifest_l10n", m.id));
            assert!(en.get("name").is_some_and(|s| !s.is_empty()));
            assert!(en.get("description").is_some_and(|s| !s.is_empty()));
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
                "vexel.workspace.local",
                "kv",
                "set",
                json!({ "key": "ping", "value": "pong" }),
            )
            .unwrap();
        let got = runtime
            .dispatch(
                "vexel.workspace.local",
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
    fn asset_resolve_path_and_collect_entries_serve_external_plugins() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_runtime_asset_primitives_{}",
            uuid::Uuid::new_v4()
        ));
        let folder = tmp.join("assets");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("readme.txt"), b"hello vexel").unwrap();

        let runtime = VexelRuntime::open(tmp.join("data")).unwrap();
        let open_res = runtime
            .dispatch(
                "vexel.workspace.local",
                "local",
                "openFolder",
                json!({ "rootPath": folder.to_string_lossy() }),
            )
            .unwrap();
        let ws_id = open_res["workspace"]["id"].as_str().unwrap().to_string();

        let resolved = runtime
            .dispatch(
                "vexel.workspace.local",
                "asset",
                "resolvePath",
                json!({
                    "workspaceId": ws_id,
                    "relPath": "readme.txt",
                    "materializePreview": false
                }),
            )
            .unwrap();
        assert!(PathBuf::from(resolved["path"].as_str().unwrap()).is_file());
        assert_eq!(resolved["ext"].as_str(), Some("txt"));
        assert_eq!(resolved["isMaterializedPreview"].as_bool(), Some(false));

        let collected = runtime
            .dispatch(
                "vexel.workspace.local",
                "asset",
                "collectEntries",
                json!({
                    "workspaceId": ws_id,
                    "includeResolvedPaths": true
                }),
            )
            .unwrap();
        assert_eq!(collected["workspaceId"].as_str(), Some(ws_id.as_str()));
        let items = collected["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["asset"]["assetRef"]["relPath"].as_str(), Some("readme.txt"));
        assert!(PathBuf::from(items[0]["sourcePath"].as_str().unwrap()).is_file());

        let _ = fs::remove_dir_all(&tmp);
    }
}
