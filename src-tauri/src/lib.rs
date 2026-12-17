mod commands;
mod watcher;

use std::fs;
use std::io::{Read, Seek, SeekFrom};

use tauri::http::{Response, StatusCode};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};

use artvault_core::handler::{extension_lower, guess_mime};
use artvault_core::models::ScanTriggerMode;
use artvault_core::storage::{blob_path, existing_preview_path, thumb_path};
use artvault_core::VaultEngine;

use crate::commands::AppState;

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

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

    // Serve exported review bundle annotated PNGs safely via `artvault://.../export/<review_id>/<rel_path>`
    if kind == "export" {
        if parts.len() < 3 {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Vec::new())
                .unwrap();
        }
        let Ok(review_id) = parts[1].parse::<i64>() else {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Vec::new())
                .unwrap();
        };
        let export_dir = VaultEngine::open_fast(&root)
            .or_else(|_| VaultEngine::open(&root))
            .ok()
            .and_then(|e| e.get_directory_agent_review(review_id).ok())
            .map(|r| r.export_dir)
            .unwrap_or_default();
        if export_dir.trim().is_empty() {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Vec::new())
                .unwrap();
        }
        let mut target = std::path::PathBuf::from(export_dir.trim());
        for raw_seg in &parts[2..] {
            let decoded = percent_decode_utf8(raw_seg);
            let seg = decoded.trim();
            if seg.is_empty() || seg == "." || seg == ".." || seg.contains(':') || seg.contains('\\') || seg.contains('/') {
                return Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .body(Vec::new())
                    .unwrap();
            }
            target.push(seg);
        }
        let ext = target
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let mime = if ext.is_empty() {
            "application/octet-stream".to_string()
        } else {
            guess_mime(&ext)
        };
        return match fs::read(&target) {
            Ok(bytes) => Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", mime)
                .header("Content-Length", bytes.len().to_string())
                .header("Cache-Control", "no-store")
                .header("Access-Control-Allow-Origin", "*")
                .body(bytes)
                .unwrap(),
            Err(_) => Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Vec::new())
                .unwrap(),
        };
    }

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
        "preview" => match existing_preview_path(&root, sha) {
            Some(p) => {
                let m = if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                    "image/jpeg".to_string()
                } else {
                    "image/png".to_string()
                };
                (p, m)
            }
            None => {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Vec::new())
                    .unwrap();
            }
        },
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

    // Support HTTP Range requests (206 Partial Content) for smooth audio/video streaming
    // without loading multi-hundred-MB MP4/WAV blobs into memory at once.
    let range_header = req
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(range_str) = range_header {
        let mut file = match fs::File::open(&file_path) {
            Ok(f) => f,
            Err(_) => {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Vec::new())
                    .unwrap();
            }
        };
        let file_len = match file.metadata() {
            Ok(m) => m.len(),
            Err(_) => {
                return Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body(Vec::new())
                    .unwrap();
            }
        };

        if let Some((start, end)) = parse_http_byte_range(&range_str, file_len) {
            let chunk_len = (end - start + 1) as usize;
            let mut buf = vec![0u8; chunk_len];
            if file.seek(SeekFrom::Start(start)).is_ok() && file.read_exact(&mut buf).is_ok() {
                return Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header("Content-Type", mime)
                    .header("Accept-Ranges", "bytes")
                    .header("Content-Range", format!("bytes {}-{}/{}", start, end, file_len))
                    .header("Content-Length", chunk_len.to_string())
                    .header("Cache-Control", cache_control)
                    .header("Access-Control-Allow-Origin", "*")
                    .body(buf)
                    .unwrap();
            }
        }

        return Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header("Content-Range", format!("bytes */{}", file_len))
            .header("Access-Control-Allow-Origin", "*")
            .body(Vec::new())
            .unwrap();
    }

    match fs::read(&file_path) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Accept-Ranges", "bytes")
            .header("Content-Length", bytes.len().to_string())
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

/// Parse single byte-range header like `bytes=0-`, `bytes=0-1048575`, or `bytes=-4096`.
/// Caps open-ended chunks at 4 MiB so `<video>`/`<audio>` streaming stays memory-lean.
fn parse_http_byte_range(header: &str, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    const MAX_OPEN_CHUNK: u64 = 4 * 1024 * 1024;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = file_len.saturating_sub(suffix);
        return Some((start, file_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= file_len {
        return None;
    }
    let end = if end_s.is_empty() {
        (start + MAX_OPEN_CHUNK - 1).min(file_len - 1)
    } else {
        let parsed_end: u64 = end_s.parse().ok()?;
        parsed_end.min(file_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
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
            let header_label = format!("ArtVault v{}", app.package_info().version);
            let header_item =
                MenuItem::with_id(app, "header", header_label, false, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let show_item =
                MenuItem::with_id(app, "show", "显示 / 置顶主窗口", true, None::<&str>)?;
            let hide_item =
                MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let poll_item =
                MenuItem::with_id(app, "poll_now", "立即巡检全部项目", true, None::<&str>)?;
            let open_vault_item =
                MenuItem::with_id(app, "open_vault", "打开本地仓库目录", true, None::<&str>)?;
            let sep3 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 ArtVault", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &header_item,
                    &sep1,
                    &show_item,
                    &hide_item,
                    &sep2,
                    &poll_item,
                    &open_vault_item,
                    &sep3,
                    &quit_item,
                ],
            )?;

            let poll_item_for_cb = poll_item.clone();
            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("ArtVault — 美术资源版本库与视觉审核台")
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            set_webview_memory_level(&win, false);
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                    "hide" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.hide();
                            set_webview_memory_level(&win, true);
                            trim_process_working_set();
                        }
                    }
                    "poll_now" => {
                        let handle = app.clone();
                        let poll_mi = poll_item_for_cb.clone();
                        let _ = poll_mi.set_enabled(false);
                        let _ = poll_mi.set_text("正在巡检 NAS...");
                        tauri::async_runtime::spawn(async move {
                            let _ = watcher::trigger_immediate_poll_all(&handle).await;
                            let _ = poll_mi.set_text("立即巡检全部项目");
                            let _ = poll_mi.set_enabled(true);
                        });
                    }
                    "open_vault" => {
                        let root = {
                            let state = app.state::<AppState>();
                            state.vault_root.read().ok().and_then(|g| g.clone())
                        };
                        if let Some(dir) = root {
                            #[cfg(windows)]
                            {
                                use std::os::windows::process::CommandExt;
                                let mut cmd = std::process::Command::new("explorer.exe");
                                cmd.arg(&dir);
                                cmd.creation_flags(0x08000000);
                                let _ = cmd.spawn();
                            }
                            #[cfg(not(windows))]
                            {
                                let _ = std::process::Command::new("open").arg(&dir).spawn();
                            }
                        }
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
            commands::delete_revision,
            commands::update_revision_meta,
            commands::get_revision_entries,
            commands::get_asset_history,
            commands::scan_preview,
            commands::cancel_scan_operation,
            commands::ingest_snapshot,
            commands::pull_metadata_blob,
            commands::refresh_psd_previews,
            commands::compute_diff,
            commands::compute_pixel_diff,
            commands::update_review,
            commands::batch_update_review,
            commands::list_audit_logs,
            commands::list_annotations,
            commands::add_annotation,
            commands::update_annotation,
            commands::delete_annotation,
            commands::set_asset_tags,
            commands::batch_add_asset_tag,
            commands::list_project_tags,
            commands::export_project_profile,
            commands::import_project_profile,
            commands::get_workspace_overview,
            commands::poll_all_projects_now,
            commands::test_project_webhook,
            commands::send_diff_summary_webhook,
            commands::get_agent_review_raw_output,
            commands::export_files,
            commands::sync_to_target_project,
            commands::generate_report,
            commands::get_storage_stats,
            commands::run_gc,
            commands::verify_vault,
            commands::get_governance_report,
            commands::backfill_visual_features,
            commands::get_default_agent_base_prompt,
            commands::detect_agent_tools,
            commands::fetch_agent_models,
            commands::test_agent_connection,
            commands::run_agent_review_item,
            commands::run_agent_review_batch,
            commands::run_agent_review_directory,
            commands::reexport_directory_review,
            commands::list_directory_agent_reviews,
            commands::get_directory_agent_review_history,
            commands::get_directory_agent_review_log,
            commands::cancel_agent_batch_review,
            commands::get_ocr_status,
            commands::download_ocr_models,
            commands::run_ocr_on_file,
            commands::run_ocr_on_asset,
            commands::clear_ocr_cache,
            commands::reveal_in_explorer,
            commands::open_path_default,
        ])
        .run(tauri::generate_context!())
        .expect("error while running ArtVault desktop application");
}
