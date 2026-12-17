use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::http::{Response, StatusCode};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use vexel_kernel::{
    Capability, CapabilityGatekeeper, ContributionPoints, InstalledPluginRecord, PluginManifest,
    PluginRegistry, PluginTier, WorkspaceConfig, WorkspaceStore, CURRENT_PLUGIN_API_VERSION,
};
use vexel_plugin_local::{build_adhoc_diff, scan_local_folder};
use vexel_plugin_media::{compute_pixel_diff, inspect_psd_details, MediaCache};
use vexel_plugin_ocr::{
    download_ocr_models, inspect_ocr_status, recognize_image_file, OcrConfig, OcrModelVariant,
};
use vexel_primitives::{PluginKvStore, PrimitiveDispatcher};

pub struct HostState {
    pub data_dir: PathBuf,
    pub gatekeeper: Arc<CapabilityGatekeeper>,
    pub registry: Arc<PluginRegistry>,
    pub workspaces: Arc<WorkspaceStore>,
    pub dispatcher: Arc<PrimitiveDispatcher>,
    pub media_cache: Arc<MediaCache>,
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
            gatekeeper.clone(),
            workspaces.clone(),
            kv,
        ));
        let media_cache = Arc::new(
            MediaCache::open(data_dir.join("media-cache")).map_err(|e| e.to_string())?,
        );

        for manifest in builtin_plugin_manifests() {
            let _ = registry.register_builtin(manifest);
        }

        Ok(Self {
            data_dir,
            gatekeeper,
            registry,
            workspaces,
            dispatcher,
            media_cache,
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
            description: "免建库直连本地美术目录、层级目录树与临时双图/双目录对比会话。".into(),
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
            description: "60fps 虚拟化资产网格、单图检视台与并排/卷帘/洋葱皮/像素差专业对比。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::ImagePrimitives,
                Capability::ClipboardWrite,
                Capability::StoragePluginKv,
                Capability::UiToast,
            ],
            contributes: ContributionPoints::default(),
        },
        PluginManifest {
            id: "vexel.viewer.spine".into(),
            name: "Spine 3.8–4.3 WebGL 骨骼动画播放器".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "自动识别骨骼版本、配对同目录图集与贴图页，支持动作/皮肤/倍速/PMA/骨骼线框与抓帧。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::FsWorkspaceRead,
                Capability::ClipboardWrite,
                Capability::UiToast,
            ],
            contributes: ContributionPoints::default(),
        },
        PluginManifest {
            id: "vexel.viewer.rich-formats".into(),
            name: "多格式专业预览（PSD / 字体 / 序列帧 / 音视频 / 源码）".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "提供 PSD/PSB 图层检视面板、实时字体试排、序列帧与雪碧图播放器及音视频/文本预览。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::FsWorkspaceRead,
                Capability::ImagePrimitives,
                Capability::UiToast,
            ],
            contributes: ContributionPoints::default(),
        },
        PluginManifest {
            id: "vexel.tools.canvas".into(),
            name: "画布专业工具套件（九宫格 / 返修标注 / 本地 OCR）".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "可插拔悬浮 HUD 画布工具：交互式洋红九宫格切线与拉伸预览、红框图钉标注导出与离线 PP-OCRv5 识字。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::ImagePrimitives,
                Capability::StoragePluginKv,
                Capability::ClipboardWrite,
                Capability::HttpFetch,
                Capability::UiToast,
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

fn handle_vexel_protocol(app: &AppHandle, req: tauri::http::Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri_path = req.uri().path().trim_start_matches('/');
    let parts: Vec<&str> = uri_path.split('/').collect();
    if parts.len() < 3 {
        return error_response(StatusCode::BAD_REQUEST, "invalid vexel:// path");
    }

    let state = app.state::<HostState>();
    let kind = parts[0];

    match kind {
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
        "asset" => {
            if parts.len() < 4 {
                return error_response(StatusCode::BAD_REQUEST, "invalid vexel://asset path");
            }
            let channel = parts[1]; // raw | thumb | preview
            let workspace_id = percent_decode_utf8(parts[2]);
            let rel = parts[3..]
                .iter()
                .map(|s| percent_decode_utf8(s))
                .collect::<Vec<_>>()
                .join("/");
            let source_path = match state.workspaces.resolve_scoped_path(&workspace_id, &rel) {
                Ok(p) => p,
                Err(e) => return error_response(StatusCode::FORBIDDEN, &e.to_string()),
            };

            let serve_path = match channel {
                "thumb" => match state.media_cache.get_or_create_thumb(&source_path) {
                    Ok(p) => p,
                    Err(e) => return error_response(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()),
                },
                "preview" => match state.media_cache.get_or_create_preview(&source_path) {
                    Ok(p) => p,
                    Err(e) => return error_response(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string()),
                },
                _ => source_path,
            };

            match fs::read(&serve_path) {
                Ok(bytes) => Response::builder()
                    .status(StatusCode::OK)
                    .header("Content-Type", guess_mime_for_path(&serve_path))
                    .header("Cache-Control", "private, max-age=60")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes)
                    .unwrap(),
                Err(_) => error_response(StatusCode::NOT_FOUND, "asset not found"),
            }
        }
        _ => error_response(StatusCode::NOT_FOUND, "unknown vexel:// route"),
    }
}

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
struct PixelDiffReq {
    workspace_id_a: String,
    rel_path_a: String,
    workspace_id_b: String,
    rel_path_b: String,
    #[serde(default)]
    tolerance: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectPsdReq {
    workspace_id: String,
    rel_path: String,
    #[serde(default)]
    force_full_decode: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OcrStatusReq {
    #[serde(default)]
    variant: OcrModelVariant,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OcrDownloadReq {
    #[serde(default)]
    variant: OcrModelVariant,
    #[serde(default)]
    force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OcrRecognizeReq {
    workspace_id: String,
    rel_path: String,
    #[serde(default)]
    variant: OcrModelVariant,
    min_confidence: Option<f32>,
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

/// Unified, capability-enforced dispatch gateway for all L3 plugins (primitives + Tier 0 plugins).
#[tauri::command]
async fn plugin_dispatch(
    state: State<'_, HostState>,
    plugin_id: String,
    namespace: String,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let payload = payload.unwrap_or(Value::Null);
    let data_dir = state.data_dir.clone();
    let gatekeeper = state.gatekeeper.clone();
    let workspaces = state.workspaces.clone();
    let dispatcher = state.dispatcher.clone();

    tauri::async_runtime::spawn_blocking(move || {
        match (namespace.as_str(), action.as_str()) {
            ("local", "openFolder") => {
                gatekeeper
                    .require(&plugin_id, Capability::FsWorkspaceRead)
                    .map_err(|e| e.to_string())?;
                let req: OpenLocalFolderReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let canon = fs::canonicalize(&req.root_path).map_err(|e| e.to_string())?;
                let canon_str = canon.to_string_lossy().to_string();

                let existing = workspaces
                    .list()
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .find(|w| {
                        w.source_kind == "local"
                            && w.settings.get("rootPath").and_then(|v| v.as_str()) == Some(&canon_str)
                    });

                let ws = if let Some(w) = existing {
                    w
                } else {
                    let folder_name = req.name.unwrap_or_else(|| {
                        canon
                            .file_name()
                            .map(|s| s.to_string_lossy().to_string())
                            .unwrap_or_else(|| canon_str.clone())
                    });
                    let id = format!("local_{}", &Uuid::new_v4().simple().to_string()[..8]);
                    workspaces
                        .upsert(WorkspaceConfig {
                            id,
                            name: folder_name,
                            source_kind: "local".into(),
                            version_provider: None,
                            settings: json!({ "rootPath": canon_str }),
                        })
                        .map_err(|e| e.to_string())?
                };

                let scan = scan_local_folder(&ws.id, &canon).map_err(|e| e.to_string())?;
                Ok(json!({ "workspace": ws, "scan": scan }))
            }
            ("local", "scan") => {
                gatekeeper
                    .require(&plugin_id, Capability::FsWorkspaceRead)
                    .map_err(|e| e.to_string())?;
                let req: WorkspaceIdReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let ws = workspaces
                    .get(&req.workspace_id)
                    .map_err(|e| e.to_string())?;
                let root = ws
                    .settings
                    .get("rootPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "workspace missing rootPath".to_string())?;
                let scan = scan_local_folder(&ws.id, root).map_err(|e| e.to_string())?;
                serde_json::to_value(scan).map_err(|e| e.to_string())
            }
            ("local", "createAdhocDiff") => {
                gatekeeper
                    .require(&plugin_id, Capability::FsWorkspaceRead)
                    .map_err(|e| e.to_string())?;
                let req: CreateAdhocDiffReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let left_canon = fs::canonicalize(&req.left_path).map_err(|e| e.to_string())?;
                let right_canon = fs::canonicalize(&req.right_path).map_err(|e| e.to_string())?;
                let id = format!("adhoc_{}", &Uuid::new_v4().simple().to_string()[..8]);
                let diff =
                    build_adhoc_diff(&id, &left_canon, &right_canon).map_err(|e| e.to_string())?;
                let title = req
                    .name
                    .unwrap_or_else(|| format!("对比：{} ⇄ {}", diff.left_label, diff.right_label));
                let ws = workspaces
                    .upsert(WorkspaceConfig {
                        id: id.clone(),
                        name: title,
                        source_kind: "adhoc".into(),
                        version_provider: None,
                        settings: json!({
                            "mode": diff.mode,
                            "leftPath": left_canon.to_string_lossy(),
                            "rightPath": right_canon.to_string_lossy(),
                        }),
                    })
                    .map_err(|e| e.to_string())?;
                Ok(json!({ "workspace": ws, "diff": diff }))
            }
            ("local", "loadAdhocDiff") => {
                gatekeeper
                    .require(&plugin_id, Capability::FsWorkspaceRead)
                    .map_err(|e| e.to_string())?;
                let req: WorkspaceIdReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let ws = workspaces
                    .get(&req.workspace_id)
                    .map_err(|e| e.to_string())?;
                let left = ws
                    .settings
                    .get("leftPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "adhoc workspace missing leftPath".to_string())?;
                let right = ws
                    .settings
                    .get("rightPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "adhoc workspace missing rightPath".to_string())?;
                let diff = build_adhoc_diff(&ws.id, left, right).map_err(|e| e.to_string())?;
                serde_json::to_value(diff).map_err(|e| e.to_string())
            }
            ("media", "pixelDiff") => {
                gatekeeper
                    .require(&plugin_id, Capability::ImagePrimitives)
                    .map_err(|e| e.to_string())?;
                let req: PixelDiffReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let path_a = workspaces
                    .resolve_scoped_path(&req.workspace_id_a, &req.rel_path_a)
                    .map_err(|e| e.to_string())?;
                let path_b = workspaces
                    .resolve_scoped_path(&req.workspace_id_b, &req.rel_path_b)
                    .map_err(|e| e.to_string())?;
                let diff = compute_pixel_diff(&path_a, &path_b, req.tolerance)
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(diff).map_err(|e| e.to_string())
            }
            ("media", "inspectPsd") => {
                gatekeeper
                    .require(&plugin_id, Capability::ImagePrimitives)
                    .map_err(|e| e.to_string())?;
                let req: InspectPsdReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let path = workspaces
                    .resolve_scoped_path(&req.workspace_id, &req.rel_path)
                    .map_err(|e| e.to_string())?;
                let details =
                    inspect_psd_details(&path, req.force_full_decode).map_err(|e| e.to_string())?;
                serde_json::to_value(details).map_err(|e| e.to_string())
            }
            ("ocr", "status") => {
                gatekeeper
                    .require(&plugin_id, Capability::ImagePrimitives)
                    .map_err(|e| e.to_string())?;
                let req: OcrStatusReq = if payload.is_null() {
                    OcrStatusReq {
                        variant: OcrModelVariant::Mobile,
                    }
                } else {
                    serde_json::from_value(payload).map_err(|e| e.to_string())?
                };
                let cfg = OcrConfig {
                    variant: req.variant,
                    ..OcrConfig::default()
                };
                let status = inspect_ocr_status(&data_dir, &cfg).map_err(|e| e.to_string())?;
                serde_json::to_value(status).map_err(|e| e.to_string())
            }
            ("ocr", "downloadModels") => {
                gatekeeper
                    .require(&plugin_id, Capability::HttpFetch)
                    .map_err(|e| e.to_string())?;
                let req: OcrDownloadReq = if payload.is_null() {
                    OcrDownloadReq {
                        variant: OcrModelVariant::Mobile,
                        force: false,
                    }
                } else {
                    serde_json::from_value(payload).map_err(|e| e.to_string())?
                };
                let cfg = OcrConfig {
                    variant: req.variant,
                    ..OcrConfig::default()
                };
                let status =
                    download_ocr_models(&data_dir, &cfg, req.force).map_err(|e| e.to_string())?;
                serde_json::to_value(status).map_err(|e| e.to_string())
            }
            ("ocr", "recognize") => {
                gatekeeper
                    .require(&plugin_id, Capability::ImagePrimitives)
                    .map_err(|e| e.to_string())?;
                let req: OcrRecognizeReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let path = workspaces
                    .resolve_scoped_path(&req.workspace_id, &req.rel_path)
                    .map_err(|e| e.to_string())?;
                let mut cfg = OcrConfig {
                    variant: req.variant,
                    ..OcrConfig::default()
                };
                if let Some(mc) = req.min_confidence {
                    cfg.min_confidence = mc;
                }
                let result =
                    recognize_image_file(&data_dir, &path, &cfg).map_err(|e| e.to_string())?;
                serde_json::to_value(result).map_err(|e| e.to_string())
            }
            _ => dispatcher
                .dispatch(&plugin_id, &namespace, &action, payload)
                .map_err(|e| e.to_string()),
        }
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
