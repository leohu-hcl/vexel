use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use tauri::http::{Response, StatusCode};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State};

use vexel_kernel::{
    Capability, CapabilityGatekeeper, ContributionPoints, InstalledPluginRecord, PluginManifest,
    PluginRegistry, PluginTier, WorkspaceConfig, WorkspaceStore, CURRENT_PLUGIN_API_VERSION,
};
use vexel_primitives::{PluginKvStore, PrimitiveDispatcher};

pub struct HostState {
    pub data_dir: PathBuf,
    pub registry: Arc<PluginRegistry>,
    pub workspaces: Arc<WorkspaceStore>,
    pub dispatcher: Arc<PrimitiveDispatcher>,
}

impl HostState {
    pub fn open(data_dir: PathBuf) -> Result<Self, String> {
        let gatekeeper = Arc::new(CapabilityGatekeeper::new());
        let registry = Arc::new(
            PluginRegistry::open(&data_dir, gatekeeper.clone()).map_err(|e| e.to_string())?,
        );
        let workspaces =
            Arc::new(WorkspaceStore::open(&data_dir).map_err(|e| e.to_string())?);
        let kv = Arc::new(
            PluginKvStore::open(data_dir.join("plugin-kv.db")).map_err(|e| e.to_string())?,
        );
        let dispatcher = Arc::new(PrimitiveDispatcher::new(
            gatekeeper,
            workspaces.clone(),
            kv,
        ));

        for manifest in builtin_plugin_manifests() {
            let _ = registry.register_builtin(manifest);
        }

        Ok(Self {
            data_dir,
            registry,
            workspaces,
            dispatcher,
        })
    }
}

fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("VEXEL_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    directories::ProjectDirs::from("com", "vexel", "Vexel")
        .map(|d| d.data_local_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from(".vexel-data"))
}

fn builtin_plugin_manifests() -> Vec<PluginManifest> {
    vec![
        PluginManifest {
            id: "vexel.workspace.local".into(),
            name: "本地目录与零配置启动台".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "免建库直连本地美术目录与临时拖入对比会话。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::FsWorkspaceRead,
                Capability::StoragePluginKv,
                Capability::UiToast,
            ],
            contributes: ContributionPoints::default(),
        },
        PluginManifest {
            id: "vexel.viewer.image-diff".into(),
            name: "图像画廊与 4 模式视觉 Diff".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "虚拟化资产网格、交互看图台与并排/卷帘/洋葱皮/像素差对比。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::ImagePrimitives,
                Capability::ClipboardWrite,
                Capability::StoragePluginKv,
            ],
            contributes: ContributionPoints::default(),
        },
        PluginManifest {
            id: "vexel.tools.diagnostics".into(),
            name: "L3 插件沙箱自检面板".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "用于验证 ErrorBoundary 局部容错降级与 Rust 权限网关拦截行为。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![Capability::StoragePluginKv, Capability::UiToast],
            contributes: ContributionPoints::default(),
        },
    ]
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

fn guess_mime_for_path(path: &std::path::Path) -> &'static str {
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
        Some("svg") => "image/svg+xml",
        Some("otf") => "font/otf",
        Some("ttf") => "font/ttf",
        Some("woff2") => "font/woff2",
        Some("mp4") => "video/mp4",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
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

fn handle_vexel_protocol(app: &AppHandle, req: tauri::http::Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri_path = req.uri().path().trim_start_matches('/');
    let parts: Vec<&str> = uri_path.split('/').collect();
    if parts.len() < 3 {
        return error_response(StatusCode::BAD_REQUEST, "invalid vexel:// path");
    }

    let state = app.state::<HostState>();
    let kind = parts[0];

    match kind {
        // vexel://plugin/{plugin_id}/{rel_asset_path...}
        "plugin" => {
            let plugin_id = percent_decode_utf8(parts[1]);
            let rel = parts[2..]
                .iter()
                .map(|s| percent_decode_utf8(s))
                .collect::<Vec<_>>()
                .join("/");
            let resolved = match state.registry.resolve_plugin_asset(&plugin_id, &rel) {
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
        }
        // vexel://asset/raw/{workspace_id}/{rel_path...}
        "asset" => {
            if parts.len() < 4 {
                return error_response(StatusCode::BAD_REQUEST, "invalid vexel://asset path");
            }
            let _channel = parts[1]; // raw | thumb | preview
            let workspace_id = percent_decode_utf8(parts[2]);
            let rel = parts[3..]
                .iter()
                .map(|s| percent_decode_utf8(s))
                .collect::<Vec<_>>()
                .join("/");
            let resolved = match state.workspaces.resolve_scoped_path(&workspace_id, &rel) {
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
                Err(_) => error_response(StatusCode::NOT_FOUND, "asset not found"),
            }
        }
        _ => error_response(StatusCode::NOT_FOUND, "unknown vexel:// route"),
    }
}

#[tauri::command]
fn host_list_plugins(state: State<'_, HostState>) -> Result<Vec<InstalledPluginRecord>, String> {
    state.registry.list_plugins().map_err(|e| e.to_string())
}

#[tauri::command]
fn host_set_plugin_enabled(
    state: State<'_, HostState>,
    plugin_id: String,
    enabled: bool,
) -> Result<InstalledPluginRecord, String> {
    state
        .registry
        .set_enabled(&plugin_id, enabled)
        .map_err(|e| e.to_string())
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
    state
        .registry
        .install_vpkg(&vpkg_path, approved_capabilities)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_uninstall_plugin(state: State<'_, HostState>, plugin_id: String) -> Result<(), String> {
    state
        .registry
        .uninstall_plugin(&plugin_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn host_list_workspaces(state: State<'_, HostState>) -> Result<Vec<WorkspaceConfig>, String> {
    state.workspaces.list().map_err(|e| e.to_string())
}

#[tauri::command]
fn host_register_workspace(
    state: State<'_, HostState>,
    workspace: WorkspaceConfig,
) -> Result<WorkspaceConfig, String> {
    state.workspaces.upsert(workspace).map_err(|e| e.to_string())
}

#[tauri::command]
fn host_remove_workspace(state: State<'_, HostState>, workspace_id: String) -> Result<(), String> {
    state
        .workspaces
        .remove(&workspace_id)
        .map_err(|e| e.to_string())
}

/// Unified, capability-enforced dispatch gateway for all L3 plugins.
#[tauri::command]
fn plugin_dispatch(
    state: State<'_, HostState>,
    plugin_id: String,
    namespace: String,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    state
        .dispatcher
        .dispatch(&plugin_id, &namespace, &action, payload.unwrap_or(Value::Null))
        .map_err(|e| e.to_string())
}

pub fn run() {
    let data_dir = resolve_data_dir();
    let host_state = HostState::open(data_dir).expect("failed to initialize Vexel HostState");

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(host_state)
        .register_uri_scheme_protocol("vexel", |ctx, req| {
            handle_vexel_protocol(ctx.app_handle(), req)
        })
        .setup(|app| {
            let show = MenuItem::with_id(app, "show", "显示 Vexel", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "退出 Vexel", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &sep, &quit])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let _ = TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip("Vexel — 通用数字美术工作台")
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
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            host_list_plugins,
            host_set_plugin_enabled,
            host_inspect_vpkg,
            host_install_vpkg,
            host_uninstall_plugin,
            host_list_workspaces,
            host_register_workspace,
            host_remove_workspace,
            plugin_dispatch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vexel desktop host");
}
