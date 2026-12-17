use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use vexel_kernel::{
    Capability, CapabilityGatekeeper, InstalledPluginRecord, PluginManifest, PluginRegistry,
};
use vexel_rpc_bridge::SidecarManager;

use crate::HostState;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplacePluginItem {
    pub id: String,
    pub name: String,
    pub version: String,
    pub tier: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub capabilities: Vec<Capability>,
    pub download_url: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceIndex {
    #[serde(default = "default_index_name")]
    pub name: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub plugins: Vec<MarketplacePluginItem>,
}

fn default_index_name() -> String {
    "Vexel Plugin Index".into()
}

/// Dispatches `rpc.<method>` calls from Tier 2 external plugins through CapabilityGatekeeper
/// into their isolated out-of-process JSON-RPC 2.0 / MCP Sidecar.
pub fn try_dispatch_m6(
    gatekeeper: &Arc<CapabilityGatekeeper>,
    registry: &Arc<PluginRegistry>,
    sidecars: &Arc<SidecarManager>,
    plugin_id: &str,
    namespace: &str,
    action: &str,
    payload: &Value,
) -> Option<Result<Value, String>> {
    if namespace != "rpc" {
        return None;
    }
    Some((|| {
        gatekeeper
            .require(plugin_id, Capability::ProcessSidecar)
            .map_err(|e| e.to_string())?;
        let rec = registry.get_plugin(plugin_id).map_err(|e| e.to_string())?;
        let spec = rec.manifest.backend.as_ref().ok_or_else(|| {
            format!("插件 '{plugin_id}' 未在 manifest.json 中声明 Tier 2 backend 规范")
        })?;
        let install_dir = rec.install_dir.as_deref().ok_or_else(|| {
            format!("插件 '{plugin_id}' 缺少外部安装目录，无法启动 Sidecar")
        })?;
        sidecars
            .call(plugin_id, std::path::Path::new(install_dir), spec, action, payload.clone())
            .map_err(|e| e.to_string())
    })())
}

/// Periodically terminates idle Tier 2 Sidecar processes to reclaim memory.
pub fn start_sidecar_reaper(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.tick().await;
        loop {
            interval.tick().await;
            let state = app.state::<HostState>();
            let _ = state.sidecars.reap_idle();
        }
    });
}

fn http_get_bytes(url: &str) -> Result<Vec<u8>, String> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl);
    cmd.args(["-fsSL", "--max-time", "25", url])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let out = cmd
        .output()
        .map_err(|e| format!("启动 curl 拉取远端资源失败: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("HTTP 拉取失败 ({url}): {err}"));
    }
    Ok(out.stdout)
}

fn strip_file_uri(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("file:///") {
        let decoded = rest.replace("%20", " ");
        if cfg!(windows) {
            return Some(PathBuf::from(decoded.replace('/', "\\")));
        }
        return Some(PathBuf::from(format!("/{decoded}")));
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Some(PathBuf::from(trimmed));
    }
    None
}

/// Fetches a static marketplace index JSON from HTTP/HTTPS (GitHub/Intranet) or local disk path.
pub fn fetch_marketplace_index(source: &str) -> Result<MarketplaceIndex, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("插件市场索引地址不能为空".into());
    }

    let (raw_bytes, base_dir): (Vec<u8>, Option<PathBuf>) =
        if let Some(local_path) = strip_file_uri(trimmed) {
            let bytes = fs::read(&local_path)
                .map_err(|e| format!("读取本地市场索引失败 ({}): {e}", local_path.display()))?;
            (bytes, local_path.parent().map(|p| p.to_path_buf()))
        } else {
            (http_get_bytes(trimmed)?, None)
        };

    let mut index: MarketplaceIndex = serde_json::from_slice(&raw_bytes)
        .map_err(|e| format!("解析插件市场 JSON 索引失败: {e}"))?;

    // Resolve relative `.vpkg` paths against local index directory for zero-server intranet/demo usage
    if let Some(dir) = base_dir {
        for item in &mut index.plugins {
            let u = item.download_url.trim();
            if !(u.starts_with("http://") || u.starts_with("https://") || u.starts_with("file://"))
            {
                let p = PathBuf::from(u);
                if p.is_relative() {
                    item.download_url = dir.join(p).to_string_lossy().to_string();
                }
            }
        }
    }
    Ok(index)
}

/// Inspects a `.vpkg` from either a local path or HTTP/HTTPS URL before showing the PermissionDialog.
pub fn inspect_vpkg_from_source(source: &str) -> Result<(PluginManifest, PathBuf, bool), String> {
    if let Some(local_path) = strip_file_uri(source) {
        let manifest = PluginRegistry::inspect_vpkg(&local_path).map_err(|e| e.to_string())?;
        return Ok((manifest, local_path, false));
    }

    let bytes = http_get_bytes(source)?;
    let tmp_vpkg = std::env::temp_dir().join(format!("vexel-dl-{}.vpkg", Uuid::new_v4()));
    fs::write(&tmp_vpkg, &bytes).map_err(|e| format!("写入临时 .vpkg 失败: {e}"))?;
    match PluginRegistry::inspect_vpkg(&tmp_vpkg) {
        Ok(manifest) => Ok((manifest, tmp_vpkg, true)),
        Err(e) => {
            let _ = fs::remove_file(&tmp_vpkg);
            Err(e.to_string())
        }
    }
}

pub fn install_vpkg_from_source(
    registry: &PluginRegistry,
    source: &str,
    approved_capabilities: Vec<Capability>,
) -> Result<InstalledPluginRecord, String> {
    let (_manifest, path, should_cleanup) = inspect_vpkg_from_source(source)?;
    let res = registry
        .install_vpkg(&path, approved_capabilities)
        .map_err(|e| e.to_string());
    if should_cleanup {
        let _ = fs::remove_file(&path);
    }
    res
}
