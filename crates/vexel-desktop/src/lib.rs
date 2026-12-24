use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tauri::http::{Response, StatusCode};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Wry};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use vexel_kernel::{
    Capability, HostEventSink, InstalledPluginRecord, PluginManifest, PluginRegistry,
    WorkspaceConfig, EVENT_APP_UPDATE_PROGRESS, EVENT_PLUGIN_INSTALL_PROGRESS,
};
use vexel_media_core::extension_lower;
use vexel_runtime::{
    check_app_update, download_app_update_with_progress, fetch_marketplace_index,
    inspect_vpkg_from_source, install_vpkg_from_source_with_progress, is_path_inside_updates_dir,
    resolve_data_dir, start_background_workers, AppUpdateInfo, ClearCacheReport,
    DownloadedUpdateResult, LocaleInfo, MarketplaceIndex, SetDataDirResult, SidecarRuntimeStatus,
    StorageInfo, VexelRuntime,
};

const MAIN_TRAY_ID: &str = "vexel-main-tray";

struct NativeUiHandles {
    show_item: MenuItem<Wry>,
    quit_item: MenuItem<Wry>,
}

fn native_strings(locale: &str) -> (&'static str, &'static str, &'static str) {
    if locale.eq_ignore_ascii_case("en") || locale.to_ascii_lowercase().starts_with("en-") {
        (
            "Vexel — Universal Digital Art Workbench",
            "Show Vexel",
            "Quit Vexel",
        )
    } else {
        ("Vexel — 通用数字美术工作台", "显示 Vexel", "退出 Vexel")
    }
}

fn apply_native_locale(app: &AppHandle, state: &HostState, locale: &str) {
    let (title, show_label, quit_label) = native_strings(locale);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_title(title);
    }
    if let Ok(guard) = state.native_ui.lock() {
        if let Some(handles) = guard.as_ref() {
            let _ = handles.show_item.set_text(show_label);
            let _ = handles.quit_item.set_text(quit_label);
        }
    }
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let _ = tray.set_tooltip(Some(title));
    }
}

struct TauriHostEventSink {
    app: AppHandle,
}

impl HostEventSink for TauriHostEventSink {
    fn emit_event(&self, event_name: &str, payload: &Value) {
        let _ = self.app.emit(event_name, payload);
    }

    fn notify(&self, title: &str, body: &str) {
        let _ = self
            .app
            .notification()
            .builder()
            .title(title)
            .body(body)
            .show();
    }
}

pub struct HostState {
    pub runtime: Arc<VexelRuntime>,
    pub media_decode_sem: Arc<tokio::sync::Semaphore>,
    native_ui: Mutex<Option<NativeUiHandles>>,
}

impl HostState {
    pub fn open(data_dir: PathBuf) -> Result<Self, String> {
        let runtime = Arc::new(VexelRuntime::open(data_dir)?);
        let decode_permits = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 6))
            .unwrap_or(4);
        let media_decode_sem = Arc::new(tokio::sync::Semaphore::new(decode_permits));
        Ok(Self {
            runtime,
            media_decode_sem,
            native_ui: Mutex::new(None),
        })
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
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

fn guess_mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mjs" | "js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("otf") => "font/otf",
        Some("ttf") => "font/ttf",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("atlas" | "txt" | "md" | "meta" | "yaml" | "yml" | "xml" | "mat" | "asset") => {
            "text/plain; charset=utf-8"
        }
        Some("psd" | "psb") => "image/vnd.adobe.photoshop",
        _ => "application/octet-stream",
    }
}

fn error_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .body(msg.as_bytes().to_vec())
        .unwrap()
}

enum AssetFastResolution {
    Ready(Response<Vec<u8>>),
    NeedsDecode {
        source_path: PathBuf,
        ext_hint: String,
        mime_hint_path: PathBuf,
        cache_control: &'static str,
    },
}

fn ok_asset_response(
    serve_path: &Path,
    source_path: &Path,
    mime_hint_path: &Path,
    cache_control: &'static str,
) -> Response<Vec<u8>> {
    let mime = if serve_path != source_path {
        guess_mime_for_path(serve_path)
    } else {
        guess_mime_for_path(mime_hint_path)
    };
    match fs::read(serve_path) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Cache-Control", cache_control)
            .header("Access-Control-Allow-Origin", "*")
            .body(bytes)
            .unwrap(),
        Err(_) => error_response(StatusCode::NOT_FOUND, "asset not found"),
    }
}

/// Asynchronous `vexel://` protocol handler that never blocks the WebView2 UI thread.
async fn handle_vexel_protocol_async(
    app: AppHandle,
    req: tauri::http::Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let uri_path = req.uri().path().trim_start_matches('/').to_string();
    let parts: Vec<String> = uri_path.split('/').map(|s| s.to_string()).collect();
    if parts.len() < 3 {
        return error_response(StatusCode::BAD_REQUEST, "invalid vexel:// path");
    }

    let (runtime, decode_sem) = {
        let state = app.state::<HostState>();
        (state.runtime.clone(), state.media_decode_sem.clone())
    };

    match parts[0].as_str() {
        "plugin" => {
            let plugin_id = percent_decode_utf8(&parts[1]);
            let rel = parts[2..]
                .iter()
                .map(|s| percent_decode_utf8(s))
                .collect::<Vec<_>>()
                .join("/");
            tauri::async_runtime::spawn_blocking(move || {
                let resolved = match runtime.ctx.registry.resolve_plugin_asset(&plugin_id, &rel) {
                    Ok(p) => p,
                    Err(e) => return error_response(StatusCode::FORBIDDEN, &e.to_string()),
                };
                match fs::read(&resolved) {
                    Ok(bytes) => Response::builder()
                        .status(StatusCode::OK)
                        .header("Content-Type", guess_mime_for_path(&resolved))
                        .header("Cache-Control", "no-store")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap(),
                    Err(_) => error_response(StatusCode::NOT_FOUND, "plugin asset not found"),
                }
            })
            .await
            .unwrap_or_else(|_| {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "plugin loader worker error")
            })
        }
        "asset" => {
            if parts.len() < 4 {
                return error_response(StatusCode::BAD_REQUEST, "invalid asset uri");
            }
            let channel = parts[1].clone();
            let workspace_id = percent_decode_utf8(&parts[2]);
            let tail: Vec<String> = parts[3..].iter().map(|s| percent_decode_utf8(s)).collect();

            let rt_fast = runtime.clone();
            let ch_fast = channel.clone();

            let fast = tauri::async_runtime::spawn_blocking(move || {
                let cache_control = if workspace_id == "__cas" {
                    "public, max-age=31536000, immutable"
                } else if workspace_id == "__ext" {
                    "no-store"
                } else {
                    "no-cache"
                };

                let (source_path, ext_hint, mime_hint_path) = if workspace_id == "__cas" {
                    let sha = tail.first().cloned().unwrap_or_default();
                    let rel_hint = if tail.len() > 1 {
                        tail[1..].join("/")
                    } else {
                        String::new()
                    };
                    let blob = match rt_fast.resolve_cas_blob(&sha) {
                        Ok(p) => p,
                        Err(e) => {
                            return AssetFastResolution::Ready(error_response(
                                StatusCode::NOT_FOUND,
                                &e.to_string(),
                            ))
                        }
                    };
                    let ext = extension_lower(&rel_hint);
                    let hint = if rel_hint.is_empty() {
                        blob.clone()
                    } else {
                        PathBuf::from(&rel_hint)
                    };
                    (blob, ext, hint)
                } else if workspace_id == "__ext" {
                    if tail.len() < 2 {
                        return AssetFastResolution::Ready(error_response(
                            StatusCode::BAD_REQUEST,
                            "invalid virtual asset uri",
                        ));
                    }
                    let plugin_id = &tail[0];
                    let rel = tail[1..].join("/");
                    let resolved = if plugin_id == "__media" {
                        match rt_fast.ctx.media_cache.resolve_ephemeral_file(&rel) {
                            Ok(p) => p,
                            Err(e) => {
                                return AssetFastResolution::Ready(error_response(
                                    StatusCode::NOT_FOUND,
                                    &e.to_string(),
                                ))
                            }
                        }
                    } else {
                        match rt_fast.ctx.registry.resolve_plugin_asset(plugin_id, &rel) {
                            Ok(p) => p,
                            Err(e) => {
                                return AssetFastResolution::Ready(error_response(
                                    StatusCode::FORBIDDEN,
                                    &e.to_string(),
                                ))
                            }
                        }
                    };
                    let ext = extension_lower(&rel);
                    (resolved.clone(), ext, resolved)
                } else {
                    let rel = tail.join("/");
                    let p = match rt_fast.ctx.workspaces.resolve_scoped_path(&workspace_id, &rel) {
                        Ok(p) => p,
                        Err(e) => {
                            return AssetFastResolution::Ready(error_response(
                                StatusCode::FORBIDDEN,
                                &e.to_string(),
                            ))
                        }
                    };
                    let ext = extension_lower(&rel);
                    (p.clone(), ext, p)
                };

                let mc = &rt_fast.ctx.media_cache;
                match ch_fast.as_str() {
                    "thumb" => match mc.try_get_thumb_fast_with_ext(&source_path, &ext_hint) {
                        Ok(Some(serve_path)) => AssetFastResolution::Ready(ok_asset_response(
                            &serve_path,
                            &source_path,
                            &mime_hint_path,
                            cache_control,
                        )),
                        Ok(None) => AssetFastResolution::NeedsDecode {
                            source_path,
                            ext_hint,
                            mime_hint_path,
                            cache_control,
                        },
                        Err(e) => AssetFastResolution::Ready(error_response(
                            StatusCode::NOT_FOUND,
                            &e.to_string(),
                        )),
                    },
                    "preview" => match mc.try_get_preview_fast_with_ext(&source_path, &ext_hint) {
                        Ok(Some(serve_path)) => AssetFastResolution::Ready(ok_asset_response(
                            &serve_path,
                            &source_path,
                            &mime_hint_path,
                            cache_control,
                        )),
                        Ok(None) => AssetFastResolution::NeedsDecode {
                            source_path,
                            ext_hint,
                            mime_hint_path,
                            cache_control,
                        },
                        Err(e) => AssetFastResolution::Ready(error_response(
                            StatusCode::NOT_FOUND,
                            &e.to_string(),
                        )),
                    },
                    _ => AssetFastResolution::Ready(ok_asset_response(
                        &source_path,
                        &source_path,
                        &mime_hint_path,
                        cache_control,
                    )),
                }
            })
            .await;

            match fast {
                Ok(AssetFastResolution::Ready(resp)) => resp,
                Ok(AssetFastResolution::NeedsDecode {
                    source_path,
                    ext_hint,
                    mime_hint_path,
                    cache_control,
                }) => {
                    let _permit = match decode_sem.acquire_owned().await {
                        Ok(p) => p,
                        Err(_) => {
                            return error_response(
                                StatusCode::SERVICE_UNAVAILABLE,
                                "media decoder shut down",
                            )
                        }
                    };
                    let media_cache = runtime.ctx.media_cache.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let serve_path = match channel.as_str() {
                            "thumb" => match media_cache
                                .get_or_create_thumb_with_ext(&source_path, &ext_hint)
                            {
                                Ok(p) => p,
                                Err(e) => {
                                    return error_response(
                                        StatusCode::UNPROCESSABLE_ENTITY,
                                        &e.to_string(),
                                    )
                                }
                            },
                            "preview" => match media_cache
                                .get_or_create_preview_with_ext(&source_path, &ext_hint)
                            {
                                Ok(p) => p,
                                Err(e) => {
                                    return error_response(
                                        StatusCode::UNPROCESSABLE_ENTITY,
                                        &e.to_string(),
                                    )
                                }
                            },
                            _ => source_path.clone(),
                        };
                        ok_asset_response(&serve_path, &source_path, &mime_hint_path, cache_control)
                    })
                    .await
                    .unwrap_or_else(|_| {
                        error_response(StatusCode::INTERNAL_SERVER_ERROR, "media decode worker error")
                    })
                }
                Err(_) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "protocol fast-path worker error",
                ),
            }
        }
        _ => error_response(StatusCode::NOT_FOUND, "unknown vexel:// route"),
    }
}

#[tauri::command]
fn host_list_plugins(state: State<'_, HostState>) -> Result<Vec<InstalledPluginRecord>, String> {
    state.runtime.ctx.registry.list_plugins().map_err(|e| e.to_string())
}

#[tauri::command]
fn host_set_plugin_enabled(
    state: State<'_, HostState>,
    plugin_id: String,
    enabled: bool,
) -> Result<InstalledPluginRecord, String> {
    state.runtime.set_plugin_enabled(&plugin_id, enabled)
}

#[tauri::command]
fn host_inspect_vpkg(vpkg_path: String) -> Result<PluginManifest, String> {
    PluginRegistry::inspect_vpkg(&vpkg_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn host_install_vpkg(
    state: State<'_, HostState>,
    vpkg_path: String,
    approved_capabilities: Vec<Capability>,
) -> Result<InstalledPluginRecord, String> {
    if let Ok(manifest) = PluginRegistry::inspect_vpkg(&vpkg_path) {
        state.runtime.ctx.sidecars.stop_plugin(&manifest.id);
    }
    let rec = state
        .runtime
        .ctx
        .registry
        .install_vpkg(&vpkg_path, approved_capabilities)
        .map_err(|e| e.to_string())?;
    state.runtime.ctx.sidecars.stop_plugin(&rec.manifest.id);
    Ok(rec)
}

#[tauri::command]
fn host_uninstall_plugin(state: State<'_, HostState>, plugin_id: String) -> Result<(), String> {
    state.runtime.ctx.sidecars.stop_plugin(&plugin_id);
    state
        .runtime
        .ctx
        .registry
        .uninstall_plugin(&plugin_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_inspect_dev_plugin(dir_path: String) -> Result<PluginManifest, String> {
    PluginRegistry::inspect_dev_dir(&dir_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn host_install_dev_plugin(
    state: State<'_, HostState>,
    dir_path: String,
    approved_capabilities: Vec<Capability>,
) -> Result<InstalledPluginRecord, String> {
    let rec = state
        .runtime
        .ctx
        .registry
        .install_dev_dir(&dir_path, approved_capabilities)
        .map_err(|e| e.to_string())?;
    state.runtime.ctx.sidecars.stop_plugin(&rec.manifest.id);
    Ok(rec)
}

#[tauri::command]
fn host_list_sidecars(state: State<'_, HostState>) -> Vec<SidecarRuntimeStatus> {
    state.runtime.ctx.sidecars.list_statuses()
}

#[tauri::command]
fn host_stop_sidecar(state: State<'_, HostState>, plugin_id: String) -> bool {
    state.runtime.ctx.sidecars.stop_plugin(&plugin_id)
}

#[tauri::command]
async fn host_fetch_marketplace_index(
    index_url: String,
    include_prerelease: Option<bool>,
) -> Result<MarketplaceIndex, String> {
    let include_pre = include_prerelease.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || fetch_marketplace_index(&index_url, include_pre))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn host_inspect_vpkg_from_url(source_url: String) -> Result<PluginManifest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (manifest, path, should_cleanup) = inspect_vpkg_from_source(&source_url)?;
        if should_cleanup {
            let _ = fs::remove_file(&path);
        }
        Ok(manifest)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn host_install_vpkg_from_url(
    state: State<'_, HostState>,
    source_url: String,
    approved_capabilities: Vec<Capability>,
    install_id: Option<String>,
    plugin_id: Option<String>,
    expected_sha256: Option<String>,
) -> Result<InstalledPluginRecord, String> {
    let runtime = state.runtime.clone();
    let req_install_id = install_id.unwrap_or_default();
    let req_plugin_id = plugin_id.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let events = runtime.ctx.events.clone();
        let res = install_vpkg_from_source_with_progress(
            &runtime.ctx.registry,
            Some(&runtime.ctx.sidecars),
            &source_url,
            approved_capabilities,
            expected_sha256.as_deref(),
            |prog| {
                events.emit(
                    EVENT_PLUGIN_INSTALL_PROGRESS,
                    &serde_json::json!({
                        "installId": req_install_id,
                        "pluginId": req_plugin_id,
                        "phase": prog.phase,
                        "downloadedBytes": prog.downloaded_bytes,
                        "totalBytes": prog.total_bytes,
                        "percent": prog.percent,
                        "bytesPerSec": prog.bytes_per_sec,
                        "message": prog.message,
                        "messageKey": prog.message_key,
                        "messageParams": prog.message_params,
                    }),
                );
            },
        );
        if let Err(ref err) = res {
            events.emit(
                EVENT_PLUGIN_INSTALL_PROGRESS,
                &serde_json::json!({
                    "installId": req_install_id,
                    "pluginId": req_plugin_id,
                    "phase": "error",
                    "downloadedBytes": 0,
                    "totalBytes": 0,
                    "percent": 0.0,
                    "bytesPerSec": 0,
                    "message": err,
                }),
            );
        }
        res
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn host_list_workspaces(state: State<'_, HostState>) -> Result<Vec<WorkspaceConfig>, String> {
    state.runtime.ctx.workspaces.list().map_err(|e| e.to_string())
}

#[tauri::command]
fn host_get_active_workspace(state: State<'_, HostState>) -> Result<Option<String>, String> {
    state
        .runtime
        .ctx
        .workspaces
        .get_last_active()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_set_active_workspace(
    state: State<'_, HostState>,
    workspace_id: Option<String>,
) -> Result<(), String> {
    state
        .runtime
        .ctx
        .workspaces
        .set_last_active(workspace_id.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_register_workspace(
    state: State<'_, HostState>,
    workspace: WorkspaceConfig,
) -> Result<WorkspaceConfig, String> {
    state
        .runtime
        .ctx
        .workspaces
        .upsert(workspace)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_remove_workspace(state: State<'_, HostState>, workspace_id: String) -> Result<(), String> {
    state.runtime.remove_workspace(&workspace_id)
}

#[tauri::command]
fn host_rename_workspace(
    state: State<'_, HostState>,
    workspace_id: String,
    name: String,
) -> Result<WorkspaceConfig, String> {
    state
        .runtime
        .ctx
        .workspaces
        .rename(&workspace_id, &name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn host_get_storage_info(state: State<'_, HostState>) -> Result<StorageInfo, String> {
    let runtime = state.runtime.clone();
    tauri::async_runtime::spawn_blocking(move || runtime.storage_info())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn host_set_data_dir(
    state: State<'_, HostState>,
    new_dir: Option<String>,
    migrate_existing: bool,
) -> Result<SetDataDirResult, String> {
    let runtime = state.runtime.clone();
    tauri::async_runtime::spawn_blocking(move || runtime.set_data_dir(new_dir, migrate_existing))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn host_run_storage_action(
    state: State<'_, HostState>,
    contributor_id: String,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let runtime = state.runtime.clone();
    let payload = payload.unwrap_or(Value::Null);
    tauri::async_runtime::spawn_blocking(move || {
        runtime.run_storage_action(&contributor_id, &action, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn host_clear_media_cache(state: State<'_, HostState>) -> Result<ClearCacheReport, String> {
    let runtime = state.runtime.clone();
    tauri::async_runtime::spawn_blocking(move || runtime.clear_media_cache())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_reveal_path(path: String) -> Result<(), String> {
    let target = PathBuf::from(path.trim());
    if !target.exists() {
        return Err(format!("路径不存在: {}", target.display()));
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if target.is_file() {
            cmd.arg(format!("/select,{}", target.display()));
        } else {
            cmd.arg(&target);
        }
        cmd.spawn()
            .map_err(|e| format!("打开资源管理器失败: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if target.is_file() {
            cmd.arg("-R").arg(&target);
        } else {
            cmd.arg(&target);
        }
        cmd.spawn().map_err(|e| format!("打开 Finder 失败: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let open_target = if target.is_file() {
            target.parent().unwrap_or(&target).to_path_buf()
        } else {
            target
        };
        std::process::Command::new("xdg-open")
            .arg(&open_target)
            .spawn()
            .map_err(|e| format!("打开文件管理器失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn host_relaunch_app(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        handle.restart();
    });
    Ok(())
}

#[tauri::command]
fn host_quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn host_get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
async fn host_check_app_update(
    app: AppHandle,
    include_prerelease: Option<bool>,
) -> Result<AppUpdateInfo, String> {
    let current_version = app.package_info().version.to_string();
    let include_pre = include_prerelease.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        check_app_update(&current_version, include_pre, None)
    })
    .await
    .map_err(|e| format!("检查更新任务异常: {e}"))?
}

#[tauri::command]
async fn host_download_app_update(
    app: AppHandle,
    download_url: String,
    file_name: String,
    expected_sha256: Option<String>,
    download_id: Option<String>,
) -> Result<DownloadedUpdateResult, String> {
    let dl_id = download_id.unwrap_or_default();
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        download_app_update_with_progress(
            &download_url,
            &file_name,
            expected_sha256.as_deref(),
            |progress| {
                let _ = app_handle.emit(
                    EVENT_APP_UPDATE_PROGRESS,
                    serde_json::json!({
                        "downloadId": dl_id,
                        "phase": progress.phase,
                        "downloadedBytes": progress.downloaded_bytes,
                        "totalBytes": progress.total_bytes,
                        "percent": progress.percent,
                        "bytesPerSec": progress.bytes_per_sec,
                        "message": progress.message,
                        "messageKey": progress.message_key,
                        "messageParams": progress.message_params,
                    }),
                );
            },
        )
    })
    .await
    .map_err(|e| format!("下载更新任务异常: {e}"))?
}

#[tauri::command]
fn host_launch_update_installer(
    app: AppHandle,
    file_path: String,
    exit_app: Option<bool>,
) -> Result<(), String> {
    let target = PathBuf::from(file_path.trim());
    if !is_path_inside_updates_dir(&target) {
        return Err("安全限制：仅允许启动已下载到更新缓存目录内的安装文件".into());
    }
    let ext = target
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    {
        if ext == "exe" || ext == "msi" {
            if ext == "msi" {
                std::process::Command::new("msiexec")
                    .arg("/i")
                    .arg(&target)
                    .spawn()
                    .map_err(|e| format!("启动 MSI 安装向导失败: {e}"))?;
            } else {
                std::process::Command::new(&target)
                    .spawn()
                    .map_err(|e| format!("启动安装程序失败: {e}"))?;
            }
            if exit_app.unwrap_or(true) {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(450)).await;
                    handle.exit(0);
                });
            }
        } else {
            std::process::Command::new("explorer")
                .arg(format!("/select,{}", target.display()))
                .spawn()
                .map_err(|e| format!("打开更新包所在目录失败: {e}"))?;
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (app, exit_app, ext);
        std::process::Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("打开 macOS 安装镜像失败: {e}"))?;
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = (app, exit_app, ext);
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("打开 Linux 更新包失败: {e}"))?;
    }

    Ok(())
}

#[tauri::command]
fn host_get_locale(
    app: AppHandle,
    state: State<'_, HostState>,
    system_locale: Option<String>,
) -> LocaleInfo {
    let info = state.runtime.locale_info(system_locale.as_deref());
    apply_native_locale(&app, &state, &info.effective_locale);
    info
}

#[tauri::command]
fn host_set_locale(
    app: AppHandle,
    state: State<'_, HostState>,
    preference: String,
    system_locale: Option<String>,
) -> Result<LocaleInfo, String> {
    let info = state
        .runtime
        .set_locale(&preference, system_locale.as_deref())?;
    apply_native_locale(&app, &state, &info.effective_locale);
    Ok(info)
}

#[tauri::command]
fn host_open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅允许打开 HTTP/HTTPS 外部链接".into());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("打开浏览器失败: {e}"))
}

/// Thin Tauri IPC adapter delegating all plugin calls directly to headless `VexelRuntime`.
#[tauri::command]
async fn plugin_dispatch(
    state: State<'_, HostState>,
    plugin_id: String,
    namespace: String,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let runtime = state.runtime.clone();
    let payload = payload.unwrap_or(Value::Null);
    tauri::async_runtime::spawn_blocking(move || {
        runtime.dispatch(&plugin_id, &namespace, &action, payload)
    })
    .await
    .map_err(|e| format!("dispatch worker join error: {e}"))?
}

pub fn run() {
    let data_dir = resolve_data_dir();
    let host_state = HostState::open(data_dir).expect("failed to initialize Vexel HostState");

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(host_state)
        .register_asynchronous_uri_scheme_protocol("vexel", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let resp = handle_vexel_protocol_async(app, req).await;
                responder.respond(resp);
            });
        })
        .setup(|app| {
            let state = app.state::<HostState>();
            let initial_locale = state.runtime.effective_locale();
            let (title, show_label, quit_label) = native_strings(&initial_locale);

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title(title);
            }

            let show = MenuItem::with_id(app, "show", show_label, true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &sep, &quit])?;

            if let Ok(mut guard) = state.native_ui.lock() {
                *guard = Some(NativeUiHandles {
                    show_item: show,
                    quit_item: quit,
                });
            }

            if let Some(icon) = app.default_window_icon().cloned() {
                let _ = TrayIconBuilder::with_id(MAIN_TRAY_ID)
                    .icon(icon)
                    .tooltip(title)
                    .menu(&menu)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            if let Some(win) = tray.app_handle().get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                    })
                    .build(app);
            }

            let runtime = app.state::<HostState>().runtime.clone();
            runtime.set_event_sink(Arc::new(TauriHostEventSink {
                app: app.handle().clone(),
            }));
            tauri::async_runtime::spawn(async move {
                start_background_workers(runtime);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            host_list_plugins,
            host_set_plugin_enabled,
            host_inspect_vpkg,
            host_install_vpkg,
            host_uninstall_plugin,
            host_inspect_dev_plugin,
            host_install_dev_plugin,
            host_list_sidecars,
            host_stop_sidecar,
            host_fetch_marketplace_index,
            host_inspect_vpkg_from_url,
            host_install_vpkg_from_url,
            host_list_workspaces,
            host_get_active_workspace,
            host_set_active_workspace,
            host_register_workspace,
            host_remove_workspace,
            host_rename_workspace,
            host_get_storage_info,
            host_set_data_dir,
            host_run_storage_action,
            host_clear_media_cache,
            host_reveal_path,
            host_relaunch_app,
            host_quit_app,
            host_get_app_version,
            host_check_app_update,
            host_download_app_update,
            host_launch_update_installer,
            host_get_locale,
            host_set_locale,
            host_open_external_url,
            plugin_dispatch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vexel desktop host");
}
