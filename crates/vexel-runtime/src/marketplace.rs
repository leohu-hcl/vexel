use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use vexel_kernel::{Capability, InstalledPluginRecord, PluginManifest, PluginRegistry};
use vexel_rpc_bridge::{current_platform_key, SidecarManager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformDownload {
    pub download_url: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplacePluginI18n {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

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
    pub platform_downloads: Option<BTreeMap<String, PlatformDownload>>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub i18n: BTreeMap<String, MarketplacePluginI18n>,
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

fn is_retryable_curl_exit(code: Option<i32>) -> bool {
    matches!(
        code,
        Some(
            7   // CURLE_COULDNT_CONNECT
            | 16 // CURLE_HTTP2
            | 18 // CURLE_PARTIAL_FILE
            | 28 // CURLE_OPERATION_TIMEDOUT
            | 35 // CURLE_SSL_CONNECT_ERROR (incl. Windows Schannel handshake drops)
            | 52 // CURLE_GOT_NOTHING
            | 55 // CURLE_SEND_ERROR
            | 56 // CURLE_RECV_ERROR
            | 92 // CURLE_HTTP2_STREAM
        )
    )
}

fn http_get_bytes(url: &str, max_time_secs: u32) -> Result<Vec<u8>, String> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let backoff_ms = [250u64, 600, 1200];
    let max_attempts = backoff_ms.len() + 1;
    let mut last_err = String::new();
    let max_time_str = max_time_secs.to_string();

    for attempt in 0..max_attempts {
        let mut cmd = Command::new(curl);
        cmd.args([
            "-fsSL",
            "--connect-timeout",
            "15",
            "--max-time",
            &max_time_str,
            url,
        ])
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
        if out.status.success() {
            return Ok(out.stdout);
        }
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        last_err = format!("HTTP 拉取失败 ({url}): {err}");
        if attempt < backoff_ms.len() && is_retryable_curl_exit(out.status.code()) {
            std::thread::sleep(std::time::Duration::from_millis(backoff_ms[attempt]));
            continue;
        }
        return Err(last_err);
    }
    Err(last_err)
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
            (http_get_bytes(trimmed, 30)?, None)
        };

    let mut index: MarketplaceIndex = serde_json::from_slice(&raw_bytes)
        .map_err(|e| format!("解析插件市场 JSON 索引失败: {e}"))?;

    let platform_key = current_platform_key();
    for item in &mut index.plugins {
        if let Some(map) = &item.platform_downloads {
            if let Some(plat) = map.get(platform_key).or_else(|| map.get("any")) {
                item.download_url = plat.download_url.clone();
                item.sha256 = plat.sha256.clone();
            }
        }
    }

    if let Some(dir) = base_dir {
        for item in &mut index.plugins {
            let u = item.download_url.trim();
            if !(u.starts_with("http://") || u.starts_with("https://") || u.starts_with("file://"))
            {
                let p = PathBuf::from(u);
                if p.is_relative() {
                    item.download_url = dir.join(p).to_string_lossy().to_string();
                }
            } else if u.starts_with("http://") || u.starts_with("https://") {
                // When loading a local marketplace index (e.g. `dist/marketplace-index.json`),
                // prefer a sibling `.vpkg` under `packages/<name>` or `<name>` if already built locally.
                let without_query = u.split(['?', '#']).next().unwrap_or(u);
                if let Some(file_name) = without_query.rsplit('/').next() {
                    if file_name.ends_with(".vpkg")
                        && !file_name.contains("..")
                        && !file_name.contains('\\')
                    {
                        let in_packages = dir.join("packages").join(file_name);
                        let in_root = dir.join(file_name);
                        if in_packages.is_file() {
                            item.download_url = in_packages.to_string_lossy().to_string();
                        } else if in_root.is_file() {
                            item.download_url = in_root.to_string_lossy().to_string();
                        }
                    }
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

    let bytes = http_get_bytes(source, 180)?;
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallProgress {
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub bytes_per_sec: u64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_params: Option<serde_json::Value>,
}

fn parse_last_content_length(headers_raw: &str) -> u64 {
    let mut last_len = 0u64;
    for line in headers_raw.lines() {
        let trimmed = line.trim();
        if let Some((name, val)) = trimmed.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                if let Ok(parsed) = val.trim().parse::<u64>() {
                    if parsed > 0 {
                        last_len = parsed;
                    }
                }
            }
        }
    }
    last_len
}

fn verify_file_sha256(path: &Path, expected_hex: &str) -> Result<(), String> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    if expected.is_empty() {
        return Ok(());
    }
    let mut file = fs::File::open(path).map_err(|e| format!("读取下载包失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("校验下载包失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual = hex::encode(hasher.finalize());
    if actual != expected {
        return Err(format!(
            "插件包 SHA-256 校验失败（期望 {}…，实际 {}…），请重试或检查插件源",
            &expected[..expected.len().min(12)],
            &actual[..actual.len().min(12)]
        ));
    }
    Ok(())
}

fn http_download_file_with_progress<F>(
    url: &str,
    dest_path: &Path,
    max_time_secs: u32,
    on_progress: &mut F,
) -> Result<(), String>
where
    F: FnMut(PluginInstallProgress),
{
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let backoff_ms = [250u64, 600, 1200];
    let max_attempts = backoff_ms.len() + 1;
    let mut last_err = String::new();
    let max_time_str = max_time_secs.to_string();
    let header_path = dest_path.with_extension("headers.tmp");

    for attempt in 0..max_attempts {
        let _ = fs::remove_file(dest_path);
        let _ = fs::remove_file(&header_path);

        on_progress(PluginInstallProgress {
            phase: "downloading".into(),
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0.0,
            bytes_per_sec: 0,
            message: if attempt == 0 {
                "正在连接并下载插件包…".into()
            } else {
                format!("网络波动，正在第 {} 次重试下载…", attempt + 1)
            },
            message_key: Some(if attempt == 0 {
                "pluginInstall.connecting".into()
            } else {
                "pluginInstall.retrying".into()
            }),
            message_params: if attempt == 0 {
                None
            } else {
                Some(serde_json::json!({ "attempt": attempt + 1 }))
            },
        });

        let mut cmd = Command::new(curl);
        cmd.args([
            "-fsSL",
            "--connect-timeout",
            "15",
            "--max-time",
            &max_time_str,
            "-D",
        ])
        .arg(&header_path)
        .arg("-o")
        .arg(dest_path)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 curl 下载插件包失败: {e}"))?;

        let started_at = Instant::now();
        let mut last_reported_bytes = 0u64;
        let mut last_total_bytes = 0u64;

        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    let total = fs::read_to_string(&header_path)
                        .ok()
                        .map(|raw| parse_last_content_length(&raw))
                        .unwrap_or(0);
                    let downloaded = fs::metadata(dest_path).map(|m| m.len()).unwrap_or(0);
                    if downloaded != last_reported_bytes || total != last_total_bytes {
                        last_reported_bytes = downloaded;
                        last_total_bytes = total;
                        let elapsed = started_at.elapsed().as_secs_f64().max(0.05);
                        let bps = (downloaded as f64 / elapsed) as u64;
                        let pct = if total > 0 {
                            ((downloaded as f64 / total as f64) * 100.0).min(100.0)
                        } else {
                            0.0
                        };
                        on_progress(PluginInstallProgress {
                            phase: "downloading".into(),
                            downloaded_bytes: downloaded,
                            total_bytes: total,
                            percent: (pct * 10.0).round() / 10.0,
                            bytes_per_sec: bps,
                            message: "正在下载插件包…".into(),
                            message_key: Some("pluginInstall.downloading".into()),
                            message_params: None,
                        });
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = fs::remove_file(&header_path);
                    return Err(format!("等待 curl 下载进程失败: {e}"));
                }
            }
        };

        let mut stderr_buf = String::new();
        if let Some(mut stderr) = child.stderr.take() {
            let _ = stderr.read_to_string(&mut stderr_buf);
        }
        let final_total = fs::read_to_string(&header_path)
            .ok()
            .map(|raw| parse_last_content_length(&raw))
            .unwrap_or(0);
        let _ = fs::remove_file(&header_path);

        if status.success() {
            let final_size = fs::metadata(dest_path).map(|m| m.len()).unwrap_or(0);
            let elapsed = started_at.elapsed().as_secs_f64().max(0.05);
            on_progress(PluginInstallProgress {
                phase: "downloading".into(),
                downloaded_bytes: final_size,
                total_bytes: final_total.max(final_size),
                percent: 100.0,
                bytes_per_sec: (final_size as f64 / elapsed) as u64,
                message: "下载完成".into(),
                message_key: Some("pluginInstall.downloaded".into()),
                message_params: None,
            });
            return Ok(());
        }

        let _ = fs::remove_file(dest_path);
        let err = stderr_buf.trim().to_string();
        last_err = format!("HTTP 下载失败 ({url}): {err}");
        if attempt < backoff_ms.len() && is_retryable_curl_exit(status.code()) {
            std::thread::sleep(Duration::from_millis(backoff_ms[attempt]));
            continue;
        }
        return Err(last_err);
    }
    Err(last_err)
}

pub fn install_vpkg_from_source(
    registry: &PluginRegistry,
    source: &str,
    approved_capabilities: Vec<Capability>,
) -> Result<InstalledPluginRecord, String> {
    install_vpkg_from_source_with_progress(
        registry,
        None,
        source,
        approved_capabilities,
        None,
        |_| {},
    )
}

/// Downloads (once, with streaming progress), verifies SHA-256 & manifest capabilities,
/// and installs a `.vpkg` from either a local path or HTTP/HTTPS URL.
pub fn install_vpkg_from_source_with_progress<F>(
    registry: &PluginRegistry,
    sidecars: Option<&SidecarManager>,
    source: &str,
    approved_capabilities: Vec<Capability>,
    expected_sha256: Option<&str>,
    mut on_progress: F,
) -> Result<InstalledPluginRecord, String>
where
    F: FnMut(PluginInstallProgress),
{
    let (vpkg_path, should_cleanup) = if let Some(local_path) = strip_file_uri(source) {
        (local_path, false)
    } else {
        let tmp_vpkg = std::env::temp_dir().join(format!("vexel-dl-{}.vpkg", Uuid::new_v4()));
        if let Err(e) = http_download_file_with_progress(source, &tmp_vpkg, 180, &mut on_progress) {
            let _ = fs::remove_file(&tmp_vpkg);
            return Err(e);
        }
        (tmp_vpkg, true)
    };

    let result = (|| -> Result<InstalledPluginRecord, String> {
        let file_size = fs::metadata(&vpkg_path).map(|m| m.len()).unwrap_or(0);
        on_progress(PluginInstallProgress {
            phase: "verifying".into(),
            downloaded_bytes: file_size,
            total_bytes: file_size,
            percent: 100.0,
            bytes_per_sec: 0,
            message: "正在校验插件包完整性与权限声明…".into(),
            message_key: Some("pluginInstall.verifying".into()),
            message_params: None,
        });

        if let Some(sha) = expected_sha256 {
            verify_file_sha256(&vpkg_path, sha)?;
        }

        let manifest = PluginRegistry::inspect_vpkg(&vpkg_path).map_err(|e| e.to_string())?;
        let approved_set: HashSet<&Capability> = approved_capabilities.iter().collect();
        let unapproved: Vec<String> = manifest
            .capabilities
            .iter()
            .filter(|cap| !approved_set.contains(cap))
            .map(|cap| format!("{cap:?}"))
            .collect();
        if !unapproved.is_empty() {
            return Err(format!(
                "安全拦截：插件包内 manifest.json 声明了未在审阅中批准的权限（{}），已中止安装",
                unapproved.join(", ")
            ));
        }

        on_progress(PluginInstallProgress {
            phase: "extracting".into(),
            downloaded_bytes: file_size,
            total_bytes: file_size,
            percent: 100.0,
            bytes_per_sec: 0,
            message: format!("正在解压并安装 {} v{}…", manifest.name, manifest.version),
            message_key: Some("pluginInstall.extracting".into()),
            message_params: Some(serde_json::json!({
                "name": manifest.name,
                "version": manifest.version,
            })),
        });

        if let Some(sc) = sidecars {
            sc.stop_plugin(&manifest.id);
        }
        let rec = registry
            .install_vpkg(&vpkg_path, approved_capabilities)
            .map_err(|e| e.to_string())?;
        if let Some(sc) = sidecars {
            sc.stop_plugin(&rec.manifest.id);
        }
        Ok(rec)
    })();

    if should_cleanup {
        let _ = fs::remove_file(&vpkg_path);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{
        fetch_marketplace_index, is_retryable_curl_exit, parse_last_content_length,
        verify_file_sha256,
    };
    use std::fs;
    use uuid::Uuid;
    use vexel_rpc_bridge::current_platform_key;

    #[test]
    fn parses_final_content_length_across_redirects() {
        let headers = "HTTP/2 302 \r\ncontent-length: 0\r\nlocation: https://cdn.example/a.vpkg\r\n\r\nHTTP/2 200 \r\nContent-Type: application/octet-stream\r\nContent-Length: 10416818\r\n\r\n";
        assert_eq!(parse_last_content_length(headers), 10_416_818);
        assert_eq!(parse_last_content_length("HTTP/2 200\r\n\r\n"), 0);
    }

    #[test]
    fn verify_file_sha256_accepts_match_and_rejects_mismatch() {
        let path = std::env::temp_dir().join(format!("vexel-sha-test-{}.bin", Uuid::new_v4()));
        fs::write(&path, b"hello vexel").unwrap();
        // sha256("hello vexel")
        let expected = "789984839f39a17603727d294a0172b90c622215c25c42e883c6b9848f206f8c";
        // Compute dynamically to avoid hardcoding typo while still validating mismatch path
        let mut h = sha2::Sha256::new();
        use sha2::Digest;
        h.update(b"hello vexel");
        let actual = hex::encode(h.finalize());
        assert!(verify_file_sha256(&path, &actual).is_ok());
        assert!(verify_file_sha256(&path, "0000000000000000000000000000000000000000000000000000000000000000").is_err());
        let _ = expected;
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn retries_transient_tls_and_network_exit_codes_only() {
        for code in [7, 16, 18, 28, 35, 52, 55, 56, 92] {
            assert!(is_retryable_curl_exit(Some(code)), "expected retry for curl exit {code}");
        }
        // HTTP 4xx/5xx (-f => exit 22) and invalid URL (3) must fail fast.
        for code in [3, 6, 22, 23] {
            assert!(!is_retryable_curl_exit(Some(code)), "unexpected retry for curl exit {code}");
        }
        assert!(!is_retryable_curl_exit(None));
    }

    #[test]
    fn fetch_marketplace_index_resolves_platform_downloads() {
        let dir = std::env::temp_dir().join(format!("vexel-mkt-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let plat = current_platform_key();
        let index_path = dir.join("marketplace-index.json");
        let payload = serde_json::json!({
            "name": "Test Market",
            "updatedAt": "2026-12-21T00:00:00Z",
            "plugins": [
                {
                    "id": "vexel.tools.ocr",
                    "name": "OCR",
                    "version": "2.1.0",
                    "tier": "external_bridge",
                    "downloadUrl": "https://example.invalid/default.vpkg",
                    "sha256": "defaultsha",
                    "platformDownloads": {
                        (plat): {
                            "downloadUrl": "https://example.invalid/native.vpkg",
                            "sha256": "nativesha"
                        },
                        "any": {
                            "downloadUrl": "https://example.invalid/any.vpkg",
                            "sha256": "anysha"
                        }
                    }
                },
                {
                    "id": "vexel.viewer.rich-formats",
                    "name": "Rich",
                    "version": "2.1.0",
                    "tier": "external_esm",
                    "downloadUrl": "packages/rich.vpkg",
                    "sha256": "richsha"
                }
            ]
        });
        fs::write(&index_path, serde_json::to_vec_pretty(&payload).unwrap()).unwrap();

        let idx = fetch_marketplace_index(index_path.to_str().unwrap()).unwrap();
        assert_eq!(idx.plugins.len(), 2);
        assert_eq!(idx.plugins[0].download_url, "https://example.invalid/native.vpkg");
        assert_eq!(idx.plugins[0].sha256.as_deref(), Some("nativesha"));
        assert!(idx.plugins[1].download_url.ends_with("rich.vpkg"));
        assert!(idx.plugins[1].download_url.starts_with(dir.to_str().unwrap()));

        let _ = fs::remove_dir_all(&dir);
    }
}
