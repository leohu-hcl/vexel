use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use vexel_rpc_bridge::current_platform_key;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const DEFAULT_RELEASE_REPO: &str = "leohu-hcl/vexel";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub tag_name: String,
    pub has_update: bool,
    pub prerelease: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: String,
    pub release_url: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: u64,
    pub expected_sha256: Option<String>,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateProgress {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedUpdateResult {
    pub file_path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub sha256_verified: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<String>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw
        .trim()
        .trim_start_matches(['v', 'V'])
        .split('+')
        .next()
        .unwrap_or("")
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    let (core, pre_part) = match trimmed.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (trimmed, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let pre = pre_part
        .map(|p| {
            p.split('.')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    Some(ParsedSemver {
        major,
        minor,
        patch,
        pre,
    })
}

fn compare_pre_ident(a: &str, b: &str) -> Ordering {
    match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(na), Ok(nb)) => na.cmp(&nb),
        (Ok(_), Err(_)) => Ordering::Less,
        (Err(_), Ok(_)) => Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

/// Compares two SemVer strings (`v` prefix optional).
pub fn compare_semver(a: &str, b: &str) -> Ordering {
    let Some(va) = parse_semver(a) else {
        return a.cmp(b);
    };
    let Some(vb) = parse_semver(b) else {
        return a.cmp(b);
    };
    let core_ord = (va.major, va.minor, va.patch).cmp(&(vb.major, vb.minor, vb.patch));
    if core_ord != Ordering::Equal {
        return core_ord;
    }
    match (va.pre.is_empty(), vb.pre.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater, // 2.0.0 > 2.0.0-rc.1
        (false, true) => Ordering::Less,
        (false, false) => {
            for (ia, ib) in va.pre.iter().zip(vb.pre.iter()) {
                let ord = compare_pre_ident(ia, ib);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            va.pre.len().cmp(&vb.pre.len())
        }
    }
}

pub fn parse_sha256sums(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            let name = name_raw.trim_start_matches('*').trim_start_matches("./");
            map.insert(name.to_string(), hash.to_ascii_lowercase());
        }
    }
    map
}

fn select_platform_asset<'a>(assets: &'a [GitHubAsset], platform: &str) -> Option<&'a GitHubAsset> {
    let lower_name = |a: &&GitHubAsset| a.name.to_ascii_lowercase();
    match platform {
        "windows-x86_64" | "windows-aarch64" => assets
            .iter()
            .find(|a| {
                let n = lower_name(a);
                n.ends_with(".exe") && n.contains("setup")
            })
            .or_else(|| assets.iter().find(|a| lower_name(a).ends_with(".msi")))
            .or_else(|| {
                assets.iter().find(|a| {
                    let n = lower_name(a);
                    n.ends_with(".zip") && n.contains("windows")
                })
            }),
        "macos-aarch64" => assets
            .iter()
            .find(|a| {
                let n = lower_name(a);
                n.ends_with(".dmg") && (n.contains("aarch64") || n.contains("arm64"))
            })
            .or_else(|| assets.iter().find(|a| lower_name(a).ends_with(".dmg"))),
        "macos-x86_64" => assets
            .iter()
            .find(|a| {
                let n = lower_name(a);
                n.ends_with(".dmg") && (n.contains("x64") || n.contains("x86_64") || n.contains("intel"))
            })
            .or_else(|| assets.iter().find(|a| lower_name(a).ends_with(".dmg"))),
        "linux-x86_64" | "linux-aarch64" => assets
            .iter()
            .find(|a| lower_name(a).ends_with(".deb"))
            .or_else(|| assets.iter().find(|a| lower_name(a).ends_with(".appimage")))
            .or_else(|| {
                assets.iter().find(|a| {
                    let n = lower_name(a);
                    n.ends_with(".tar.gz") && n.contains("linux")
                })
            }),
        _ => None,
    }
}

fn is_retryable_curl_exit(code: Option<i32>) -> bool {
    matches!(code, Some(7 | 16 | 18 | 28 | 35 | 52 | 55 | 56 | 92))
}

fn curl_bin() -> &'static str {
    if cfg!(windows) {
        "curl.exe"
    } else {
        "curl"
    }
}

fn http_get_json_with_status(
    url: &str,
    user_agent: &str,
    max_time_secs: u32,
) -> Result<(u16, Vec<u8>), String> {
    let backoff_ms = [250u64, 600];
    let max_attempts = backoff_ms.len() + 1;
    let max_time_str = max_time_secs.to_string();
    let mut last_err = String::new();

    for attempt in 0..max_attempts {
        let mut cmd = Command::new(curl_bin());
        cmd.args([
            "-sSL",
            "--connect-timeout",
            "12",
            "--max-time",
            &max_time_str,
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            &format!("User-Agent: {user_agent}"),
            "-w",
            "\n%{http_code}",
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
            .map_err(|e| format!("启动 curl 检查更新失败: {e}"))?;

        if out.status.success() {
            let stdout = out.stdout;
            if let Some(pos) = stdout.iter().rposition(|&b| b == b'\n') {
                let code_str = String::from_utf8_lossy(&stdout[pos + 1..]).trim().to_string();
                if let Ok(code) = code_str.parse::<u16>() {
                    return Ok((code, stdout[..pos].to_vec()));
                }
            }
            return Err(format!("解析远端更新接口响应失败 ({url})"));
        }

        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        last_err = format!("检查更新网络请求失败 ({url}): {err}");
        if attempt < backoff_ms.len() && is_retryable_curl_exit(out.status.code()) {
            std::thread::sleep(Duration::from_millis(backoff_ms[attempt]));
            continue;
        }
        return Err(last_err);
    }

    Err(last_err)
}

fn http_get_text(url: &str, user_agent: &str, max_time_secs: u32) -> Result<String, String> {
    let (code, body) = http_get_json_with_status(url, user_agent, max_time_secs)?;
    if !(200..300).contains(&code) {
        return Err(format!("HTTP {code} ({url})"));
    }
    String::from_utf8(body).map_err(|e| format!("解码校验文件内容失败: {e}"))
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

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("读取更新文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("计算更新文件 SHA-256 失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn resolve_release_repo(repo_override: Option<&str>) -> String {
    if let Some(r) = repo_override.map(str::trim).filter(|s| !s.is_empty()) {
        return r.to_string();
    }
    if let Ok(env_repo) = std::env::var("VEXEL_UPDATE_REPO") {
        let trimmed = env_repo.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_RELEASE_REPO.to_string()
}

pub fn updates_cache_dir() -> PathBuf {
    std::env::temp_dir().join("vexel-updates")
}

pub fn sanitize_update_file_name(file_name: &str) -> Result<String, String> {
    let trimmed = file_name.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed == "."
    {
        return Err(format!("非法的更新包文件名: '{file_name}'"));
    }
    Ok(trimmed.to_string())
}

pub fn is_path_inside_updates_dir(path: &Path) -> bool {
    let Ok(base) = fs::canonicalize(updates_cache_dir()) else {
        return false;
    };
    let Ok(target) = fs::canonicalize(path) else {
        return false;
    };
    target.starts_with(&base) && target.is_file()
}

/// Checks GitHub Releases for a newer version of Vexel Desktop.
pub fn check_app_update(
    current_version: &str,
    include_prerelease: bool,
    repo_override: Option<&str>,
) -> Result<AppUpdateInfo, String> {
    let repo = resolve_release_repo(repo_override);
    let current_clean = current_version.trim().trim_start_matches(['v', 'V']).to_string();
    let user_agent = format!("Vexel-Desktop/{current_clean}");
    let platform = current_platform_key().to_string();

    let mut chosen: Option<GitHubRelease> = None;

    if !include_prerelease {
        let latest_url = format!("https://api.github.com/repos/{repo}/releases/latest");
        let (code, body) = http_get_json_with_status(&latest_url, &user_agent, 15)?;
        if (200..300).contains(&code) {
            let rel: GitHubRelease = serde_json::from_slice(&body)
                .map_err(|e| format!("解析最新 Release 元数据失败: {e}"))?;
            if !rel.draft {
                chosen = Some(rel);
            }
        } else if code != 404 {
            let msg = String::from_utf8_lossy(&body);
            return Err(format!("GitHub Releases API 返回 HTTP {code}: {}", msg.trim()));
        }
    }

    if chosen.is_none() {
        let list_url = format!("https://api.github.com/repos/{repo}/releases?per_page=10");
        let (code, body) = http_get_json_with_status(&list_url, &user_agent, 15)?;
        if code == 404 {
            return Ok(AppUpdateInfo {
                current_version: current_clean.clone(),
                latest_version: current_clean,
                tag_name: String::new(),
                has_update: false,
                prerelease: false,
                release_name: String::new(),
                release_notes: String::new(),
                published_at: String::new(),
                release_url: format!("https://github.com/{repo}/releases"),
                asset_name: None,
                asset_url: None,
                asset_size: 0,
                expected_sha256: None,
                platform,
            });
        }
        if !(200..300).contains(&code) {
            let msg = String::from_utf8_lossy(&body);
            return Err(format!("GitHub Releases API 返回 HTTP {code}: {}", msg.trim()));
        }
        let releases: Vec<GitHubRelease> = serde_json::from_slice(&body)
            .map_err(|e| format!("解析 Release 列表失败: {e}"))?;
        chosen = releases
            .into_iter()
            .filter(|r| !r.draft && (include_prerelease || !r.prerelease))
            .next();
    }

    let Some(rel) = chosen else {
        return Ok(AppUpdateInfo {
            current_version: current_clean.clone(),
            latest_version: current_clean,
            tag_name: String::new(),
            has_update: false,
            prerelease: false,
            release_name: String::new(),
            release_notes: String::new(),
            published_at: String::new(),
            release_url: format!("https://github.com/{repo}/releases"),
            asset_name: None,
            asset_url: None,
            asset_size: 0,
            expected_sha256: None,
            platform,
        });
    };

    let latest_version = rel.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_semver(&latest_version, &current_clean) == Ordering::Greater;
    let selected_asset = select_platform_asset(&rel.assets, &platform);

    let expected_sha256 = if let Some(asset) = selected_asset {
        rel.assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
            .and_then(|sums| http_get_text(&sums.browser_download_url, &user_agent, 15).ok())
            .and_then(|raw| parse_sha256sums(&raw).remove(&asset.name))
    } else {
        None
    };

    Ok(AppUpdateInfo {
        current_version: current_clean,
        latest_version,
        tag_name: rel.tag_name.clone(),
        has_update,
        prerelease: rel.prerelease,
        release_name: rel
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| rel.tag_name.clone()),
        release_notes: rel.body.unwrap_or_default(),
        published_at: rel.published_at.unwrap_or_default(),
        release_url: if rel.html_url.is_empty() {
            format!("https://github.com/{repo}/releases")
        } else {
            rel.html_url
        },
        asset_name: selected_asset.map(|a| a.name.clone()),
        asset_url: selected_asset.map(|a| a.browser_download_url.clone()),
        asset_size: selected_asset.map(|a| a.size).unwrap_or(0),
        expected_sha256,
        platform,
    })
}

/// Downloads a platform update installer with streaming progress and optional SHA-256 verification.
pub fn download_app_update_with_progress<F>(
    download_url: &str,
    file_name: &str,
    expected_sha256: Option<&str>,
    mut on_progress: F,
) -> Result<DownloadedUpdateResult, String>
where
    F: FnMut(AppUpdateProgress),
{
    let trimmed_url = download_url.trim();
    if !(trimmed_url.starts_with("https://") || trimmed_url.starts_with("http://")) {
        return Err("仅支持 HTTP/HTTPS 更新包下载地址".into());
    }
    let clean_name = sanitize_update_file_name(file_name)?;
    let cache_dir = updates_cache_dir();
    fs::create_dir_all(&cache_dir).map_err(|e| format!("创建更新缓存目录失败: {e}"))?;
    let dest_path = cache_dir.join(&clean_name);

    let expected_norm = expected_sha256
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    // Reuse previously downloaded file if SHA-256 already matches.
    if let Some(ref expected) = expected_norm {
        if dest_path.is_file() {
            if let Ok(actual) = compute_file_sha256(&dest_path) {
                if actual == *expected {
                    let size_bytes = fs::metadata(&dest_path).map(|m| m.len()).unwrap_or(0);
                    on_progress(AppUpdateProgress {
                        phase: "ready".into(),
                        downloaded_bytes: size_bytes,
                        total_bytes: size_bytes,
                        percent: 100.0,
                        bytes_per_sec: 0,
                        message: "已命中本地校验通过的安装包，可直接安装".into(),
                        message_key: Some("updater.cachedReady".into()),
                        message_params: None,
                    });
                    return Ok(DownloadedUpdateResult {
                        file_path: dest_path.to_string_lossy().to_string(),
                        file_name: clean_name,
                        size_bytes,
                        sha256_verified: true,
                    });
                }
            }
        }
    }

    let tmp_path = cache_dir.join(format!("{clean_name}.part"));
    let header_path = cache_dir.join(format!("{clean_name}.headers.tmp"));
    let backoff_ms = [300u64, 800, 1500];
    let max_attempts = backoff_ms.len() + 1;
    let mut last_err = String::new();

    let mut download_ok = false;
    let mut final_size = 0u64;

    for attempt in 0..max_attempts {
        let _ = fs::remove_file(&tmp_path);
        let _ = fs::remove_file(&header_path);

        on_progress(AppUpdateProgress {
            phase: "downloading".into(),
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0.0,
            bytes_per_sec: 0,
            message: if attempt == 0 {
                format!("正在连接并下载 {clean_name}…")
            } else {
                format!("网络波动，正在第 {} 次重试下载…", attempt + 1)
            },
            message_key: Some(if attempt == 0 {
                "updater.connecting".into()
            } else {
                "updater.retrying".into()
            }),
            message_params: Some(if attempt == 0 {
                serde_json::json!({ "fileName": clean_name })
            } else {
                serde_json::json!({ "attempt": attempt + 1 })
            }),
        });

        let mut cmd = Command::new(curl_bin());
        cmd.args([
            "-fsSL",
            "--connect-timeout",
            "15",
            "--max-time",
            "900",
            "-D",
        ])
        .arg(&header_path)
        .arg("-o")
        .arg(&tmp_path)
        .arg(trimmed_url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 curl 下载更新包失败: {e}"))?;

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
                    let downloaded = fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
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
                        on_progress(AppUpdateProgress {
                            phase: "downloading".into(),
                            downloaded_bytes: downloaded,
                            total_bytes: total,
                            percent: (pct * 10.0).round() / 10.0,
                            bytes_per_sec: bps,
                            message: format!("正在下载 {clean_name}…"),
                            message_key: Some("updater.downloading".into()),
                            message_params: Some(serde_json::json!({ "fileName": clean_name })),
                        });
                    }
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = fs::remove_file(&header_path);
                    let _ = fs::remove_file(&tmp_path);
                    return Err(format!("等待更新下载进程失败: {e}"));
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
            final_size = fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
            let elapsed = started_at.elapsed().as_secs_f64().max(0.05);
            on_progress(AppUpdateProgress {
                phase: "downloading".into(),
                downloaded_bytes: final_size,
                total_bytes: final_total.max(final_size),
                percent: 100.0,
                bytes_per_sec: (final_size as f64 / elapsed) as u64,
                message: "下载完成".into(),
                message_key: Some("updater.downloaded".into()),
                message_params: None,
            });
            download_ok = true;
            break;
        }

        let _ = fs::remove_file(&tmp_path);
        let err = stderr_buf.trim().to_string();
        last_err = format!("下载更新包失败: {err}");
        if attempt < backoff_ms.len() && is_retryable_curl_exit(status.code()) {
            std::thread::sleep(Duration::from_millis(backoff_ms[attempt]));
            continue;
        }
        return Err(last_err);
    }

    if !download_ok {
        return Err(last_err);
    }

    let mut sha256_verified = false;
    if let Some(ref expected) = expected_norm {
        on_progress(AppUpdateProgress {
            phase: "verifying".into(),
            downloaded_bytes: final_size,
            total_bytes: final_size,
            percent: 100.0,
            bytes_per_sec: 0,
            message: "正在校验 SHA-256 完整性…".into(),
            message_key: Some("updater.verifying".into()),
            message_params: None,
        });
        let actual = compute_file_sha256(&tmp_path)?;
        if actual != *expected {
            let _ = fs::remove_file(&tmp_path);
            let err = format!(
                "更新包 SHA-256 校验失败（期望 {}…，实际 {}…），已自动清理损坏文件",
                &expected[..expected.len().min(12)],
                &actual[..actual.len().min(12)]
            );
            on_progress(AppUpdateProgress {
                phase: "error".into(),
                downloaded_bytes: final_size,
                total_bytes: final_size,
                percent: 100.0,
                bytes_per_sec: 0,
                message: err.clone(),
                message_key: Some("updater.sha256Mismatch".into()),
                message_params: Some(serde_json::json!({
                    "expected": &expected[..expected.len().min(12)],
                    "actual": &actual[..actual.len().min(12)],
                })),
            });
            return Err(err);
        }
        sha256_verified = true;
    }

    if dest_path.exists() {
        let _ = fs::remove_file(&dest_path);
    }
    fs::rename(&tmp_path, &dest_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("保存更新安装包失败: {e}")
    })?;

    on_progress(AppUpdateProgress {
        phase: "ready".into(),
        downloaded_bytes: final_size,
        total_bytes: final_size,
        percent: 100.0,
        bytes_per_sec: 0,
        message: if sha256_verified {
            "下载完成且 SHA-256 校验通过，可以开始安装".into()
        } else {
            "下载完成，可以开始安装".into()
        },
        message_key: Some(if sha256_verified {
            "updater.readyVerified".into()
        } else {
            "updater.ready".into()
        }),
        message_params: None,
    });

    Ok(DownloadedUpdateResult {
        file_path: dest_path.to_string_lossy().to_string(),
        file_name: clean_name,
        size_bytes: final_size,
        sha256_verified,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_versions_and_prereleases() {
        assert_eq!(compare_semver("v2.0.1", "2.0.0"), Ordering::Greater);
        assert_eq!(compare_semver("2.10.0", "2.2.0"), Ordering::Greater);
        assert_eq!(compare_semver("2.0.0", "2.0.0-rc.1"), Ordering::Greater);
        assert_eq!(
            compare_semver("2.0.0-rc.1", "2.0.0-alpha.2"),
            Ordering::Greater
        );
        assert_eq!(
            compare_semver("2.0.0-alpha.10", "2.0.0-alpha.2"),
            Ordering::Greater
        );
        assert_eq!(compare_semver("v2.0.0", "2.0.0"), Ordering::Equal);
    }

    #[test]
    fn parses_sha256sums_manifest() {
        let raw = "\
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  Vexel_2.1.0_windows-x64-setup.exe
fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 *./Vexel_2.1.0_macos-aarch64.dmg
# comment line
invalid line
";
        let map = parse_sha256sums(raw);
        assert_eq!(
            map.get("Vexel_2.1.0_windows-x64-setup.exe").map(String::as_str),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );
        assert_eq!(
            map.get("Vexel_2.1.0_macos-aarch64.dmg").map(String::as_str),
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210")
        );
    }

    #[test]
    fn selects_expected_platform_asset() {
        let assets = vec![
            GitHubAsset {
                name: "Vexel_2.1.0_windows-x64-portable.zip".into(),
                browser_download_url: "https://example.test/win.zip".into(),
                size: 100,
            },
            GitHubAsset {
                name: "Vexel_2.1.0_windows-x64-setup.exe".into(),
                browser_download_url: "https://example.test/win-setup.exe".into(),
                size: 200,
            },
            GitHubAsset {
                name: "Vexel_2.1.0_macos-aarch64.dmg".into(),
                browser_download_url: "https://example.test/mac.dmg".into(),
                size: 300,
            },
            GitHubAsset {
                name: "Vexel_2.1.0_linux-amd64.deb".into(),
                browser_download_url: "https://example.test/linux.deb".into(),
                size: 400,
            },
            GitHubAsset {
                name: "SHA256SUMS.txt".into(),
                browser_download_url: "https://example.test/sums.txt".into(),
                size: 50,
            },
        ];

        assert_eq!(
            select_platform_asset(&assets, "windows-x86_64").map(|a| a.name.as_str()),
            Some("Vexel_2.1.0_windows-x64-setup.exe")
        );
        assert_eq!(
            select_platform_asset(&assets, "macos-aarch64").map(|a| a.name.as_str()),
            Some("Vexel_2.1.0_macos-aarch64.dmg")
        );
        assert_eq!(
            select_platform_asset(&assets, "linux-x86_64").map(|a| a.name.as_str()),
            Some("Vexel_2.1.0_linux-amd64.deb")
        );
    }

    #[test]
    fn rejects_unsafe_update_file_names() {
        assert!(sanitize_update_file_name("../evil.exe").is_err());
        assert!(sanitize_update_file_name("dir/file.exe").is_err());
        assert!(sanitize_update_file_name("dir\\file.exe").is_err());
        assert!(sanitize_update_file_name("Vexel_2.1.0_windows-x64-setup.exe").is_ok());
    }
}
