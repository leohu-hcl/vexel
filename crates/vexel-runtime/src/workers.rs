use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::sync::watch;
use vexel_kernel::{
    Capability, WorkspaceConfig, EVENT_NAS_POLL, EVENT_PLUGIN_TOGGLED,
    EVENT_REVIEW_EXTERNAL_CHANGE,
};
use vexel_plugin_nas::{poll_nas_workspace, NasTriggerMode, NasWorkspaceSettings};

use crate::VexelRuntime;

const PLUGIN_NAS: &str = "vexel.workspace.nas";
const PLUGIN_REVIEW: &str = "vexel.workflow.review";

struct PluginWorkerSupervisor {
    handle: tokio::runtime::Handle,
    runtime: Arc<VexelRuntime>,
    cancels: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl PluginWorkerSupervisor {
    fn new(runtime: Arc<VexelRuntime>, handle: tokio::runtime::Handle) -> Arc<Self> {
        Arc::new(Self {
            handle,
            runtime,
            cancels: Mutex::new(HashMap::new()),
        })
    }

    fn ensure_started(&self, plugin_id: &str) {
        let Ok(mut map) = self.cancels.lock() else {
            return;
        };
        if map.contains_key(plugin_id) {
            return;
        }
        let (tx, rx) = watch::channel(false);
        match plugin_id {
            PLUGIN_NAS => {
                spawn_nas_background_poller(&self.handle, self.runtime.clone(), rx);
                map.insert(plugin_id.to_string(), tx);
            }
            PLUGIN_REVIEW => {
                spawn_review_wal_watcher(&self.handle, self.runtime.clone(), rx);
                map.insert(plugin_id.to_string(), tx);
            }
            _ => {}
        }
    }

    fn stop(&self, plugin_id: &str) {
        if let Ok(mut map) = self.cancels.lock() {
            if let Some(tx) = map.remove(plugin_id) {
                let _ = tx.send(true);
            }
        }
    }

    fn sync_plugin(&self, plugin_id: &str, enabled: bool) {
        if enabled {
            self.ensure_started(plugin_id);
        } else {
            self.stop(plugin_id);
        }
    }
}

/// Spawns lifecycle-managed background workers onto the active tokio runtime.
/// Must be called from within a Tokio runtime context (or use `start_background_workers_on`
/// when calling from a synchronous host thread).
pub fn start_background_workers(runtime: Arc<VexelRuntime>) {
    start_background_workers_on(runtime, tokio::runtime::Handle::current());
}

/// Spawns lifecycle-managed background workers onto an explicit Tokio `Handle`.
/// Safe to invoke from synchronous host setup threads (e.g. Tauri `.setup`).
/// Plugin workers automatically cancel when their plugin is disabled via `EVENT_PLUGIN_TOGGLED`
/// and cleanly restart when re-enabled (zero idle polling while disabled).
pub fn start_background_workers_on(runtime: Arc<VexelRuntime>, handle: tokio::runtime::Handle) {
    let supervisor = PluginWorkerSupervisor::new(runtime.clone(), handle.clone());

    if runtime.ctx.gatekeeper.is_enabled(PLUGIN_NAS) {
        supervisor.ensure_started(PLUGIN_NAS);
    }
    if runtime.ctx.gatekeeper.is_enabled(PLUGIN_REVIEW) {
        supervisor.ensure_started(PLUGIN_REVIEW);
    }

    let sup_sub = supervisor.clone();
    runtime
        .ctx
        .events
        .subscribe(EVENT_PLUGIN_TOGGLED, move |payload| {
            let Some(pid) = payload.get("pluginId").and_then(|v| v.as_str()) else {
                return;
            };
            let Some(enabled) = payload.get("enabled").and_then(|v| v.as_bool()) else {
                return;
            };
            sup_sub.sync_plugin(pid, enabled);
        });

    start_sidecar_reaper(&handle, runtime);
}

fn spawn_nas_background_poller(
    handle: &tokio::runtime::Handle,
    runtime: Arc<VexelRuntime>,
    mut shutdown: watch::Receiver<bool>,
) {
    handle.spawn(async move {
        let mut last_poll: HashMap<String, Instant> = HashMap::new();
        let mut last_sig: HashMap<String, String> = HashMap::new();
        let mut ticker = tokio::time::interval(Duration::from_secs(30));
        ticker.tick().await;

        loop {
            tokio::select! {
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        break;
                    }
                    continue;
                }
                _ = ticker.tick() => {}
            }

            if runtime
                .ctx
                .gatekeeper
                .require(PLUGIN_NAS, Capability::FsWorkspaceRead)
                .is_err()
            {
                continue;
            }

            let nas_workspaces: Vec<WorkspaceConfig> = runtime
                .ctx
                .workspaces
                .list()
                .unwrap_or_default()
                .into_iter()
                .filter(|w| w.source_kind == "nas")
                .collect();

            for ws in nas_workspaces {
                if *shutdown.borrow() {
                    return;
                }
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
                let snap_svc = if runtime.ctx.gatekeeper.is_enabled("vexel.versioning") {
                    runtime.ctx.services.snapshot_service()
                } else {
                    None
                };
                let poll_res = tokio::task::spawn_blocking(move || {
                    poll_nas_workspace(&ws_clone, snap_svc.as_deref(), false).ok()
                })
                .await
                .ok()
                .flatten();

                let Some(res) = poll_res else { continue };
                if !res.online {
                    continue;
                }

                if let Some(rev) = &res.auto_ingested_revision {
                    if let Ok(val) = serde_json::to_value(&res) {
                        runtime.ctx.events.emit(EVENT_NAS_POLL, &val);
                    }
                    runtime.ctx.events.notify(
                        &format!("Vexel — {} 已自动入库 {}", res.workspace_name, rev.id),
                        &format!(
                            "新增 {} / 修改 {} / 重命名 {} / 删除 {}",
                            rev.added, rev.modified, rev.renamed, rev.deleted
                        ),
                    );
                } else if res.has_changes {
                    let sig = format!(
                        "{}:{}:{}:{}",
                        res.added, res.modified, res.renamed, res.deleted
                    );
                    if last_sig.get(&ws.id).map(|s| s != &sig).unwrap_or(true) {
                        last_sig.insert(ws.id.clone(), sig);
                        if let Ok(val) = serde_json::to_value(&res) {
                            runtime.ctx.events.emit(EVENT_NAS_POLL, &val);
                        }
                        runtime.ctx.events.notify(
                            &format!("Vexel — {} 发现 NAS 资源更新", res.workspace_name),
                            &format!(
                                "新增 {} / 修改 {} / 重命名 {} / 删除 {}，打开 Vexel 即可一键入库与对比。",
                                res.added, res.modified, res.renamed, res.deleted
                            ),
                        );
                    }
                } else {
                    last_sig.remove(&ws.id);
                }
            }
        }
    });
}

fn spawn_review_wal_watcher(
    handle: &tokio::runtime::Handle,
    runtime: Arc<VexelRuntime>,
    mut shutdown: watch::Receiver<bool>,
) {
    handle.spawn(async move {
        let reviews_init = runtime.reviews.clone();
        let mut last_version = tokio::task::spawn_blocking(move || {
            reviews_init.external_data_version().unwrap_or(0)
        })
        .await
        .unwrap_or(0);
        let mut interval = tokio::time::interval(Duration::from_secs(3));
        interval.tick().await;

        loop {
            tokio::select! {
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        break;
                    }
                    continue;
                }
                _ = interval.tick() => {}
            }

            let reviews_chk = runtime.reviews.clone();
            let current = tokio::task::spawn_blocking(move || {
                reviews_chk.external_data_version().unwrap_or(last_version)
            })
            .await
            .unwrap_or(last_version);
            if current != last_version {
                last_version = current;
                let now = chrono::Utc::now().timestamp_millis();
                runtime.ctx.events.emit(
                    EVENT_REVIEW_EXTERNAL_CHANGE,
                    &json!({ "dataVersion": current, "timestampMs": now }),
                );
            }
        }
    });
}

fn start_sidecar_reaper(handle: &tokio::runtime::Handle, runtime: Arc<VexelRuntime>) {
    handle.spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.tick().await;
        loop {
            interval.tick().await;
            let _ = runtime.ctx.sidecars.reap_idle();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn workers_start_and_toggle_safely_from_sync_thread_with_explicit_handle() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let tmp = std::env::temp_dir().join(format!(
            "vexel_workers_sync_test_{}",
            uuid::Uuid::new_v4()
        ));
        let runtime = Arc::new(VexelRuntime::open(tmp.join("data")).unwrap());

        // Invoked outside any Tokio context (simulates Tauri's synchronous `.setup` thread)
        start_background_workers_on(runtime.clone(), rt.handle().clone());

        // Toggling plugins from a synchronous thread must cleanly stop/restart workers without panic
        runtime
            .set_plugin_enabled("vexel.workspace.nas", false)
            .unwrap();
        runtime
            .set_plugin_enabled("vexel.workspace.nas", true)
            .unwrap();
        runtime
            .set_plugin_enabled("vexel.workflow.review", false)
            .unwrap();

        rt.shutdown_timeout(Duration::from_millis(200));
        let _ = fs::remove_dir_all(&tmp);
    }
}
