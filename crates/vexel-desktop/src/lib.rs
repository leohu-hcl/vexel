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
use vexel_plugin_agent::AgentEngine;
use vexel_plugin_local::{build_adhoc_diff, scan_local_folder, scan_local_folder_with_hints};
use vexel_plugin_media::{
    compute_pixel_diff_with_ext, extension_lower, inspect_psd_details, MediaCache,
};
use vexel_plugin_nas::normalize_nas_path;
use vexel_plugin_ocr::{
    download_ocr_models, inspect_ocr_status, recognize_image_file_with_ext, OcrConfig,
    OcrModelVariant,
};
use vexel_plugin_review::ReviewEngine;
use vexel_plugin_snapshot::SnapshotEngine;
use vexel_primitives::{PluginKvStore, PrimitiveDispatcher};
use vexel_rpc_bridge::{SidecarManager, SidecarRuntimeStatus};

mod dispatch_m4;
mod dispatch_m5;
mod dispatch_m6;

pub struct HostState {
    pub data_dir: PathBuf,
    pub gatekeeper: Arc<CapabilityGatekeeper>,
    pub registry: Arc<PluginRegistry>,
    pub workspaces: Arc<WorkspaceStore>,
    pub dispatcher: Arc<PrimitiveDispatcher>,
    pub media_cache: Arc<MediaCache>,
    pub media_decode_sem: Arc<tokio::sync::Semaphore>,
    pub snapshots: Arc<SnapshotEngine>,
    pub reviews: Arc<ReviewEngine>,
    pub agents: Arc<AgentEngine>,
    pub sidecars: Arc<SidecarManager>,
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
        let decode_permits = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 6))
            .unwrap_or(4);
        let media_decode_sem = Arc::new(tokio::sync::Semaphore::new(decode_permits));
        let snapshots = Arc::new(
            SnapshotEngine::open(data_dir.join("snapshots")).map_err(|e| e.to_string())?,
        );
        let reviews = Arc::new(
            ReviewEngine::open(data_dir.join("reviews")).map_err(|e| e.to_string())?,
        );
        let agents = Arc::new(
            AgentEngine::open(data_dir.join("agent")).map_err(|e| e.to_string())?,
        );
        let sidecars = Arc::new(SidecarManager::new());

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
            media_decode_sem,
            snapshots,
            reviews,
            agents,
            sidecars,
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
            id: "vexel.workspace.nas".into(),
            name: "NAS 共享目录同步源".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "可选一等公民插件：支持 Windows UNC 长路径、断线与延迟探活、防半图稳定窗口、定时巡检通知与自动入库。".into(),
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
            id: "vexel.versioning".into(),
            name: "CAS 快照与版本时间轴".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "通用 SHA-256 CAS 去重快照、基线锁定 📌、From→To 跨版本累积 Diff（含重命名配对 ⇄）、大文件按需补拉与单文件演变历史。".into(),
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
            id: "vexel.workflow.review".into(),
            name: "审核门禁、切图体检与 Unity 同步".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "独立审核门禁（J/K/A/R/S/Ctrl+Z 键盘流，无版本本地目录亦可用）、7 项切图 Lint 与资产治理、独立 HTML/MD 报告、Unity 同步管线与 Webhook。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::FsWorkspaceRead,
                Capability::FsWorkspaceWrite,
                Capability::ImagePrimitives,
                Capability::HttpFetch,
                Capability::StoragePluginKv,
                Capability::ClipboardWrite,
                Capability::UiToast,
            ],
            contributes: ContributionPoints::default(),
        },
        PluginManifest {
            id: "vexel.workflow.agent".into(),
            name: "AI Agent 多 CLI 联合审图".into(),
            version: "2.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::BuiltIn,
            author: "Vexel Core".into(),
            description: "自动探测并无窗调度 OMP / Codex / Claude Code / Pi / agy 5 种本地 CLI，支持单图对比与整包目录联合审核、实时流监控控制台与门禁回写。".into(),
            frontend: None,
            backend: None,
            activation_events: vec!["onStartup".into()],
            capabilities: vec![
                Capability::AssetsRead,
                Capability::FsWorkspaceRead,
                Capability::ProcessSidecar,
                Capability::StoragePluginKv,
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
/// Cache hits, raw assets, and small web-native thumbnails serve immediately without waiting;
/// cold decodes (PSD/TGA/EXR/SVG/large images) are throttled through a bounded semaphore.
async fn handle_vexel_protocol_async(
    app: AppHandle,
    req: tauri::http::Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let uri_path = req.uri().path().trim_start_matches('/').to_string();
    let parts: Vec<String> = uri_path.split('/').map(|s| s.to_string()).collect();
    if parts.len() < 3 {
        return error_response(StatusCode::BAD_REQUEST, "invalid vexel:// path");
    }

    let (registry, workspaces, snapshots, media_cache, decode_sem) = {
        let state = app.state::<HostState>();
        (
            state.registry.clone(),
            state.workspaces.clone(),
            state.snapshots.clone(),
            state.media_cache.clone(),
            state.media_decode_sem.clone(),
        )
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
                let resolved = match registry.resolve_plugin_asset(&plugin_id, &rel) {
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
                error_response(StatusCode::INTERNAL_SERVER_ERROR, "protocol worker error")
            })
        }
        "asset" => {
            if parts.len() < 4 {
                return error_response(StatusCode::BAD_REQUEST, "invalid vexel://asset path");
            }
            let channel = parts[1].clone(); // raw | thumb | preview
            let workspace_id = percent_decode_utf8(&parts[2]);
            let tail: Vec<String> = parts[3..].iter().map(|s| percent_decode_utf8(s)).collect();

            let mc_fast = media_cache.clone();
            let ch_fast = channel.clone();
            let fast = tauri::async_runtime::spawn_blocking(move || -> AssetFastResolution {
                let is_cas = workspace_id == "__cas";
                let cache_control = if is_cas {
                    "public, max-age=31536000, immutable"
                } else {
                    "private, max-age=3600"
                };

                let (source_path, ext_hint, mime_hint_path) = if is_cas {
                    let sha256 = &tail[0];
                    let rel_hint = if tail.len() > 1 {
                        tail[1..].join("/")
                    } else {
                        String::new()
                    };
                    let blob = match snapshots.resolve_cas_blob(sha256) {
                        Ok(p) => p,
                        Err(e) => {
                            return AssetFastResolution::Ready(error_response(
                                StatusCode::NOT_FOUND,
                                &e.to_string(),
                            ))
                        }
                    };
                    let ext = extension_lower(&rel_hint);
                    (blob, ext, PathBuf::from(rel_hint))
                } else if workspace_id == "__ext" {
                    if tail.len() < 2 {
                        return AssetFastResolution::Ready(error_response(
                            StatusCode::BAD_REQUEST,
                            "invalid __ext asset path",
                        ));
                    }
                    let ext_plugin_id = &tail[0];
                    let rel_hint = tail[1..].join("/");
                    let resolved = match registry.resolve_plugin_asset(ext_plugin_id, &rel_hint) {
                        Ok(p) => p,
                        Err(e) => {
                            return AssetFastResolution::Ready(error_response(
                                StatusCode::FORBIDDEN,
                                &e.to_string(),
                            ))
                        }
                    };
                    let ext = extension_lower(&rel_hint);
                    (resolved.clone(), ext, resolved)
                } else {
                    let rel = tail.join("/");
                    let p = match workspaces.resolve_scoped_path(&workspace_id, &rel) {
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

                match ch_fast.as_str() {
                    "thumb" => match mc_fast.try_get_thumb_fast_with_ext(&source_path, &ext_hint) {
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
                    "preview" => {
                        match mc_fast.try_get_preview_fast_with_ext(&source_path, &ext_hint) {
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
                        }
                    }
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
                        ok_asset_response(
                            &serve_path,
                            &source_path,
                            &mime_hint_path,
                            cache_control,
                        )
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
    sha256_a: Option<String>,
    workspace_id_b: String,
    rel_path_b: String,
    sha256_b: Option<String>,
    #[serde(default)]
    tolerance: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectPsdReq {
    workspace_id: String,
    rel_path: String,
    sha256: Option<String>,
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
    sha256: Option<String>,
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
    if !enabled {
        state.sidecars.stop_plugin(&plugin_id);
    }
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
    let rec = state
        .registry
        .install_vpkg(&vpkg_path, approved_capabilities)
        .map_err(|e| e.to_string())?;
    state.sidecars.stop_plugin(&rec.manifest.id);
    Ok(rec)
}

#[tauri::command]
fn host_uninstall_plugin(state: State<'_, HostState>, plugin_id: String) -> Result<(), String> {
    state.sidecars.stop_plugin(&plugin_id);
    state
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
        .registry
        .install_dev_dir(&dir_path, approved_capabilities)
        .map_err(|e| e.to_string())?;
    state.sidecars.stop_plugin(&rec.manifest.id);
    Ok(rec)
}

#[tauri::command]
fn host_list_sidecars(state: State<'_, HostState>) -> Vec<SidecarRuntimeStatus> {
    state.sidecars.list_statuses()
}

#[tauri::command]
fn host_stop_sidecar(state: State<'_, HostState>, plugin_id: String) -> bool {
    state.sidecars.stop_plugin(&plugin_id)
}

#[tauri::command]
async fn host_fetch_marketplace_index(
    index_url: String,
) -> Result<dispatch_m6::MarketplaceIndex, String> {
    tauri::async_runtime::spawn_blocking(move || dispatch_m6::fetch_marketplace_index(&index_url))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn host_inspect_vpkg_from_url(source_url: String) -> Result<PluginManifest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (manifest, path, should_cleanup) = dispatch_m6::inspect_vpkg_from_source(&source_url)?;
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
) -> Result<InstalledPluginRecord, String> {
    let registry = state.registry.clone();
    let sidecars = state.sidecars.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let rec = dispatch_m6::install_vpkg_from_source(
            &registry,
            &source_url,
            approved_capabilities,
        )?;
        sidecars.stop_plugin(&rec.manifest.id);
        Ok(rec)
    })
    .await
    .map_err(|e| e.to_string())?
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
    let _ = state.snapshots.delete_workspace_data(&workspace_id);
    state
        .workspaces
        .remove(&workspace_id)
        .map_err(|e| e.to_string())
}

/// Unified, capability-enforced dispatch gateway for all L3 plugins (primitives + Tier 0 plugins).
#[tauri::command]
async fn plugin_dispatch(
    app: AppHandle,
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
    let snapshots = state.snapshots.clone();
    let reviews = state.reviews.clone();
    let agents = state.agents.clone();
    let registry = state.registry.clone();
    let sidecars = state.sidecars.clone();

    tauri::async_runtime::spawn_blocking(move || {
        if let Some(m6_res) = dispatch_m6::try_dispatch_m6(
            &gatekeeper,
            &registry,
            &sidecars,
            &plugin_id,
            &namespace,
            &action,
            &payload,
        ) {
            return m6_res;
        }
        if let Some(m4_res) = dispatch_m4::try_dispatch_m4(
            &gatekeeper,
            &workspaces,
            &snapshots,
            &plugin_id,
            &namespace,
            &action,
            &payload,
        ) {
            return m4_res;
        }
        if let Some(m5_res) = dispatch_m5::try_dispatch_m5(
            &app,
            &gatekeeper,
            &workspaces,
            &snapshots,
            &reviews,
            &agents,
            &plugin_id,
            &namespace,
            &action,
            &payload,
        ) {
            return m5_res;
        }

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
                let norm = normalize_nas_path(root);
                // Seed dimension hints from the latest CAS snapshot if present so SMB files aren't re-opened
                let dim_hints = if ws.version_provider.is_some() {
                    snapshots
                        .list_revisions_sync(&ws.id)
                        .ok()
                        .and_then(|revs| revs.into_iter().next())
                        .and_then(|latest| {
                            snapshots
                                .list_revision_entries(&ws.id, &latest.id, Some(&norm))
                                .ok()
                        })
                        .map(|entries| {
                            let mut map = std::collections::HashMap::with_capacity(entries.len());
                            for e in entries {
                                if let (Some(w), Some(h)) = (e.width, e.height) {
                                    map.insert(
                                        (e.asset_ref.rel_path, e.size_bytes, e.modified_ms),
                                        (w, h),
                                    );
                                }
                            }
                            map
                        })
                } else {
                    None
                };
                let scan = scan_local_folder_with_hints(&ws.id, &norm, dim_hints.as_ref())
                    .map_err(|e| e.to_string())?;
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
                let path_a = match &req.sha256_a {
                    Some(h) if !h.is_empty() && !h.starts_with("meta:") => {
                        snapshots.resolve_cas_blob(h).map_err(|e| e.to_string())?
                    }
                    _ => workspaces
                        .resolve_scoped_path(&req.workspace_id_a, &req.rel_path_a)
                        .map_err(|e| e.to_string())?,
                };
                let path_b = match &req.sha256_b {
                    Some(h) if !h.is_empty() && !h.starts_with("meta:") => {
                        snapshots.resolve_cas_blob(h).map_err(|e| e.to_string())?
                    }
                    _ => workspaces
                        .resolve_scoped_path(&req.workspace_id_b, &req.rel_path_b)
                        .map_err(|e| e.to_string())?,
                };
                let ext_a = extension_lower(&req.rel_path_a);
                let ext_b = extension_lower(&req.rel_path_b);
                let diff =
                    compute_pixel_diff_with_ext(&path_a, &ext_a, &path_b, &ext_b, req.tolerance)
                        .map_err(|e| e.to_string())?;
                serde_json::to_value(diff).map_err(|e| e.to_string())
            }
            ("media", "inspectPsd") => {
                gatekeeper
                    .require(&plugin_id, Capability::ImagePrimitives)
                    .map_err(|e| e.to_string())?;
                let req: InspectPsdReq =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                let path = match &req.sha256 {
                    Some(h) if !h.is_empty() && !h.starts_with("meta:") => {
                        snapshots.resolve_cas_blob(h).map_err(|e| e.to_string())?
                    }
                    _ => workspaces
                        .resolve_scoped_path(&req.workspace_id, &req.rel_path)
                        .map_err(|e| e.to_string())?,
                };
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
                let path = match &req.sha256 {
                    Some(h) if !h.is_empty() && !h.starts_with("meta:") => {
                        snapshots.resolve_cas_blob(h).map_err(|e| e.to_string())?
                    }
                    _ => workspaces
                        .resolve_scoped_path(&req.workspace_id, &req.rel_path)
                        .map_err(|e| e.to_string())?,
                };
                let mut cfg = OcrConfig {
                    variant: req.variant,
                    ..OcrConfig::default()
                };
                if let Some(mc) = req.min_confidence {
                    cfg.min_confidence = mc;
                }
                let ext = extension_lower(&req.rel_path);
                let result = recognize_image_file_with_ext(&data_dir, &path, &ext, &cfg)
                    .map_err(|e| e.to_string())?;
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
        .register_asynchronous_uri_scheme_protocol("vexel", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let resp = handle_vexel_protocol_async(app, req).await;
                responder.respond(resp);
            });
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
            dispatch_m4::start_nas_background_poller(app.handle().clone());
            dispatch_m5::start_review_wal_watcher(app.handle().clone());
            dispatch_m6::start_sidecar_reaper(app.handle().clone());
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
            host_register_workspace,
            host_remove_workspace,
            plugin_dispatch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vexel desktop host");
}
