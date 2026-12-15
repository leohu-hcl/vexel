mod commands;
mod watcher;

use std::fs;

use tauri::http::{Response, StatusCode};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};

use artvault_core::handler::{extension_lower, guess_mime};
use artvault_core::models::ScanTriggerMode;
use artvault_core::storage::{blob_path, preview_path, thumb_path};
use artvault_core::VaultEngine;

use crate::commands::AppState;

fn handle_artvault_protocol(
    app: &tauri::AppHandle,
    req: tauri::http::Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let uri_path = req.uri().path().trim_start_matches('/');
    let parts: Vec<&str> = uri_path.split('/').collect();
    if parts.len() < 2 {
        return Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .body(Vec::new())
            .unwrap();
    }

    let root = {
        let state = app.state::<AppState>();
        state.vault_root.read().ok().and_then(|g| g.clone())
    };
    let Some(root) = root else {
        return Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .body(Vec::new())
            .unwrap();
    };

    let kind = parts[0];
    let sha = parts[1];
    // Validate sha contains safe hex characters only
    if sha.len() < 8 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .body(Vec::new())
            .unwrap();
    }

    let (file_path, mime) = match kind {
        "thumb" => (thumb_path(&root, sha), "image/png".to_string()),
        "preview" => (preview_path(&root, sha), "image/png".to_string()),
        "blob" => {
            let ext_hint = parts.get(2).copied().unwrap_or("");
            let ext = extension_lower(ext_hint);
            let mime = if ext.is_empty() {
                "application/octet-stream".to_string()
            } else {
                guess_mime(&ext)
            };
            (blob_path(&root, sha), mime)
        }
        _ => {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Vec::new())
                .unwrap();
        }
    };

    let cache_control = if kind == "thumb" {
        "private, max-age=300"
    } else {
        // Local SSD blobs/previews read in <1ms; avoid pinning multi-MB full-res PNGs in WebView2 MemoryCache
        "no-store"
    };

    match fs::read(&file_path) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Cache-Control", cache_control)
            .header("Access-Control-Allow-Origin", "*")
            .body(bytes)
            .unwrap(),
        Err(_) => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap(),
    }
}

#[cfg(windows)]
fn set_webview_memory_level(win: &tauri::WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    let _ = win.with_webview(move |wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                let _ = wv19.SetMemoryUsageTargetLevel(level);
            }
        }
    });
}

#[cfg(not(windows))]
fn set_webview_memory_level(_win: &tauri::WebviewWindow, _low: bool) {}

#[cfg(windows)]
fn trim_process_working_set() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn SetProcessWorkingSetSize(
            hprocess: *mut core::ffi::c_void,
            dwminimumworkingsetsize: usize,
            dwmaximumworkingsetsize: usize,
        ) -> i32;
    }
    unsafe {
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }
}

#[cfg(not(windows))]
fn trim_process_working_set() {}

fn has_active_background_watch(app: &tauri::AppHandle) -> bool {
    let root = {
        let state = app.state::<AppState>();
        state.vault_root.read().ok().and_then(|g| g.clone())
    };
    let Some(root) = root else {
        return false;
    };
    VaultEngine::open(&root)
        .ok()
        .and_then(|e| e.list_projects().ok())
        .map(|ps| {
            ps.iter()
                .any(|p| p.config.scan_trigger_mode != ScanTriggerMode::Manual)
        })
        .unwrap_or(false)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::new())
        .register_uri_scheme_protocol("artvault", |ctx, req| {
            handle_artvault_protocol(ctx.app_handle(), req)
        })
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "打开 ArtVault", true, None::<&str>)?;
            let poll_item =
                MenuItem::with_id(app, "poll_now", "立即巡检全部项目", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 ArtVault", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &poll_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("ArtVault — 美术资源版本库与视觉审核台")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            set_webview_memory_level(&win, false);
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                    "poll_now" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            watcher::trigger_immediate_poll_all(&handle).await;
                        });
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            set_webview_memory_level(&win, false);
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            watcher::start_background_services(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if has_active_background_watch(window.app_handle()) {
                    api.prevent_close();
                    let _ = window.hide();
                    if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                        set_webview_memory_level(&wv, true);
                    }
                    trim_process_working_set();
                }
            }
            WindowEvent::Focused(focused) => {
                if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                    set_webview_memory_level(&wv, !focused);
                }
                if !focused {
                    trim_process_working_set();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_global_config,
            commands::get_suggested_vault_root,
            commands::save_global_settings,
            commands::get_cli_info,
            commands::check_source_path,
            commands::list_projects,
            commands::create_project,
            commands::update_project,
            commands::delete_project,
            commands::set_baseline,
            commands::list_revisions,
            commands::update_revision_meta,
            commands::get_revision_entries,
            commands::get_asset_history,
            commands::scan_preview,
            commands::ingest_snapshot,
            commands::pull_metadata_blob,
            commands::refresh_psd_previews,
            commands::compute_diff,
            commands::compute_pixel_diff,
            commands::update_review,
            commands::batch_update_review,
            commands::list_audit_logs,
            commands::export_files,
            commands::generate_report,
            commands::get_storage_stats,
            commands::get_default_agent_base_prompt,
            commands::detect_agent_tools,
            commands::fetch_agent_models,
            commands::test_agent_connection,
            commands::run_agent_review_item,
            commands::run_agent_review_batch,
            commands::cancel_agent_batch_review,
            commands::reveal_in_explorer,
        ])
        .run(tauri::generate_context!())
        .expect("error while running ArtVault desktop application");
}
