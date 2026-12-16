use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use artvault_core::models::ScanTriggerMode;
use artvault_core::VaultEngine;

use crate::commands::AppState;

#[derive(Debug, Clone, Serialize)]
pub struct NasChangeNotice {
    pub project_id: String,
    pub project_name: String,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct AutoIngestNotice {
    pub project_id: String,
    pub project_name: String,
    pub seq_no: i64,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
}

/// Spawn background tasks:
/// 1) Lightweight SQLite WAL change detector (refreshes GUI when external artvault-cli updates DB)
/// 2) Configurable per-project periodic NAS scanner (WatchNotify / AutoIngest)
pub fn start_background_services(app: AppHandle) {
    // 1. External CLI / DB change detector
    let app_db = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_marker: Option<String> = None;
        let mut interval = tokio::time::interval(Duration::from_secs(3));
        loop {
            interval.tick().await;
            let (root, cache, migrated, self_marker) = {
                let state = app_db.state::<AppState>();
                (
                    state.vault_root.read().ok().and_then(|g| g.clone()),
                    state.engine_cache.clone(),
                    state.migrated_roots.clone(),
                    state.last_self_marker.clone(),
                )
            };
            let Some(root) = root else {
                continue;
            };
            let marker = tokio::task::spawn_blocking(move || {
                AppState::with_cached_engine(&cache, &migrated, &root, |e| {
                    e.db_change_marker().map_err(|err| err.to_string())
                })
                .ok()
            })
            .await
            .ok()
            .flatten();

            if let Some(m) = marker {
                let is_self_write = self_marker
                    .lock()
                    .ok()
                    .and_then(|g| g.clone())
                    .map(|sm| sm == m)
                    .unwrap_or(false);
                if let Some(prev) = &last_marker {
                    if prev != &m && !is_self_write {
                        let _ = app_db.emit("vault:external-change", &m);
                    }
                }
                last_marker = Some(m);
            }
        }
    });

    // 2. Periodic NAS watcher
    let app_watch = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_poll: HashMap<String, Instant> = HashMap::new();
        let mut last_alert_sig: HashMap<String, String> = HashMap::new();
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop {
            interval.tick().await;
            run_scheduled_poll_cycle(&app_watch, &mut last_poll, &mut last_alert_sig, false).await;
        }
    });
}

#[derive(Debug, Clone, Serialize)]
pub struct PollAllSummary {
    pub checked: usize,
    pub changed_projects: usize,
    pub total_changes: usize,
    pub failed: usize,
    pub message: String,
}

pub async fn trigger_immediate_poll_all(app: &AppHandle) -> PollAllSummary {
    let mut dummy_poll = HashMap::new();
    let mut dummy_sig = HashMap::new();
    let summary = run_scheduled_poll_cycle(app, &mut dummy_poll, &mut dummy_sig, true).await;
    let _ = app.emit("vault:poll-all-finished", &summary);
    if summary.changed_projects == 0 {
        let _ = app
            .notification()
            .builder()
            .title("ArtVault — 巡检完成")
            .body(&summary.message)
            .show();
    }
    summary
}

async fn run_scheduled_poll_cycle(
    app: &AppHandle,
    last_poll: &mut HashMap<String, Instant>,
    last_alert_sig: &mut HashMap<String, String>,
    force_all: bool,
) -> PollAllSummary {
    let root = {
        let state = app.state::<AppState>();
        state.vault_root.read().ok().and_then(|g| g.clone())
    };
    let Some(root) = root else {
        return PollAllSummary {
            checked: 0,
            changed_projects: 0,
            total_changes: 0,
            failed: 0,
            message: "尚未初始化本地仓库".into(),
        };
    };

    let root_for_list = root.clone();
    let projects = tokio::task::spawn_blocking(move || {
        VaultEngine::open(&root_for_list)
            .ok()
            .and_then(|e| e.list_projects().ok())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();

    let mut checked = 0usize;
    let mut changed_projects = 0usize;
    let mut total_changes = 0usize;
    let mut failed = 0usize;

    for proj in projects {
        let mode = proj.config.scan_trigger_mode;
        if !force_all && mode == ScanTriggerMode::Manual {
            continue;
        }
        let poll_mins = proj.config.poll_interval_minutes.max(1) as u64;
        if !force_all {
            if let Some(prev) = last_poll.get(&proj.id) {
                if prev.elapsed() < Duration::from_secs(poll_mins * 60) {
                    continue;
                }
            }
        }
        last_poll.insert(proj.id.clone(), Instant::now());
        checked += 1;

        let r_clone = root.clone();
        let pid = proj.id.clone();
        let pname = proj.name.clone();

        match mode {
            ScanTriggerMode::WatchNotify | ScanTriggerMode::Manual => {
                let preview = tokio::task::spawn_blocking(move || {
                    let engine = VaultEngine::open(&r_clone).ok()?;
                    engine.scan_preview(&pid, false).ok()
                })
                .await
                .ok()
                .flatten();

                match preview {
                    Some(p) => {
                        if p.has_changes {
                            changed_projects += 1;
                            total_changes += p.items.len();
                            let sig = format!(
                                "{}:{}:{}:{}:{}",
                                p.added, p.modified, p.deleted, p.renamed, p.estimated_ingest_bytes
                            );
                            let changed = force_all
                                || last_alert_sig.get(&proj.id).map(|s| s != &sig).unwrap_or(true);
                            if changed {
                                last_alert_sig.insert(proj.id.clone(), sig);
                                let notice = NasChangeNotice {
                                    project_id: proj.id.clone(),
                                    project_name: pname.clone(),
                                    added: p.added,
                                    modified: p.modified,
                                    deleted: p.deleted,
                                    renamed: p.renamed,
                                    total: p.items.len(),
                                };
                                let _ = app.emit("vault:nas-changes-detected", &notice);
                                let _ = app
                                    .notification()
                                    .builder()
                                    .title(format!("ArtVault — {} 发现 NAS 资源更新", pname))
                                    .body(format!(
                                        "共 {} 项变更（新增 {} / 修改 {} / 重命名 {} / 删除 {}），点击打开确认入库。",
                                        notice.total,
                                        notice.added,
                                        notice.modified,
                                        notice.renamed,
                                        notice.deleted
                                    ))
                                    .show();
                                if proj.config.webhook.enabled
                                    && proj.config.webhook.notify_on_nas_change
                                    && !proj.config.webhook.url.trim().is_empty()
                                {
                                    let wh = proj.config.webhook.clone();
                                    let title = format!("ArtVault — {} 发现 NAS 资源更新", pname);
                                    let lines = vec![format!(
                                        "• 共 {} 项变更：新增 {} / 修改 {} / 重命名 {} / 删除 {}",
                                        notice.total,
                                        notice.added,
                                        notice.modified,
                                        notice.renamed,
                                        notice.deleted
                                    )];
                                    tokio::task::spawn_blocking(move || {
                                        let _ = artvault_core::webhook::send_webhook_message(
                                            &wh, &title, &lines,
                                        );
                                    });
                                }
                            }
                        } else {
                            last_alert_sig.remove(&proj.id);
                        }
                    }
                    None => {
                        failed += 1;
                    }
                }
            }
            ScanTriggerMode::AutoIngest => {
                let lock = app.state::<AppState>().project_ingest_lock(&proj.id);
                let rev = tokio::task::spawn_blocking(move || {
                    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    let mut engine = VaultEngine::open(&r_clone).ok()?;
                    engine
                        .ingest(&pid, "auto_ingest", "定时自动入库", &["auto".into()], false, false)
                        .ok()
                })
                .await
                .ok()
                .flatten();

                match rev {
                    Some(Some(r)) => {
                        changed_projects += 1;
                        total_changes += r.stats.added + r.stats.modified + r.stats.deleted + r.stats.renamed;
                        let notice = AutoIngestNotice {
                            project_id: proj.id.clone(),
                            project_name: pname.clone(),
                            seq_no: r.seq_no,
                            added: r.stats.added,
                            modified: r.stats.modified,
                            deleted: r.stats.deleted,
                            renamed: r.stats.renamed,
                        };
                        let _ = app.emit("vault:auto-ingested", &notice);
                        let _ = app
                            .notification()
                            .builder()
                            .title(format!("ArtVault — {} 已自动入库 r{:03}", pname, r.seq_no))
                            .body(format!(
                                "新增 {} / 修改 {} / 重命名 {} / 删除 {}",
                                r.stats.added, r.stats.modified, r.stats.renamed, r.stats.deleted
                            ))
                            .show();
                        if proj.config.webhook.enabled
                            && proj.config.webhook.notify_on_auto_ingest
                            && !proj.config.webhook.url.trim().is_empty()
                        {
                            let wh = proj.config.webhook.clone();
                            let title = format!("ArtVault — {} 已自动入库 r{:03}", pname, r.seq_no);
                            let lines = vec![format!(
                                "• 新增 {} / 修改 {} / 重命名 {} / 删除 {}",
                                r.stats.added, r.stats.modified, r.stats.renamed, r.stats.deleted
                            )];
                            tokio::task::spawn_blocking(move || {
                                let _ = artvault_core::webhook::send_webhook_message(
                                    &wh, &title, &lines,
                                );
                            });
                        }
                    }
                    Some(None) => {}
                    None => {
                        failed += 1;
                    }
                }
            }
        }
    }

    let message = if checked == 0 {
        "当前暂无监听项目".to_string()
    } else if changed_projects > 0 {
        format!(
            "已巡检 {} 个项目，{} 个项目共发现 {} 项更新",
            checked, changed_projects, total_changes
        )
    } else if failed > 0 {
        format!(
            "已巡检 {} 个项目（{} 个源目录离线或不可访问），暂无可用更新",
            checked, failed
        )
    } else {
        format!("已巡检 {} 个项目，NAS 暂无资源更新", checked)
    };

    PollAllSummary {
        checked,
        changed_projects,
        total_changes,
        failed,
        message,
    }
}
