use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

use crate::error::{Result, VaultError};
use crate::models::WebhookConfig;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Format provider-specific JSON payload for Feishu / WeCom / DingTalk / Generic webhooks.
pub fn build_webhook_payload(provider: &str, title: &str, lines: &[String]) -> Value {
    let body_plain = if lines.is_empty() {
        title.to_string()
    } else {
        format!("{}\n{}", title, lines.join("\n"))
    };

    match provider.trim().to_ascii_lowercase().as_str() {
        "feishu" | "lark" => json!({
            "msg_type": "text",
            "content": {
                "text": body_plain
            }
        }),
        "wecom" | "wechat" | "wxwork" => {
            let md = if lines.is_empty() {
                format!("### {}", title)
            } else {
                format!("### {}\n{}", title, lines.join("\n"))
            };
            json!({
                "msgtype": "markdown",
                "markdown": {
                    "content": md
                }
            })
        }
        "dingtalk" => {
            let md = if lines.is_empty() {
                format!("### {}", title)
            } else {
                format!("### {}\n\n{}", title, lines.join("\n\n"))
            };
            json!({
                "msgtype": "markdown",
                "markdown": {
                    "title": title,
                    "text": md
                }
            })
        }
        _ => json!({
            "event": "artvault_notification",
            "title": title,
            "lines": lines,
            "text": body_plain
        }),
    }
}

/// Send an opt-in HTTPS/HTTP JSON webhook POST using the OS native `curl` binary (zero extra TLS deps).
pub fn send_webhook_message(cfg: &WebhookConfig, title: &str, lines: &[String]) -> Result<String> {
    let url = cfg.url.trim();
    if url.is_empty() {
        return Err(VaultError::InvalidArgument("Webhook URL 不能为空".into()));
    }
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(VaultError::InvalidArgument(
            "Webhook URL 必须以 https:// 或 http:// 开头".into(),
        ));
    }

    let payload = build_webhook_payload(&cfg.provider, title, lines);
    let payload_bytes = serde_json::to_vec(&payload)?;

    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "--silent",
        "--show-error",
        "--max-time",
        "10",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json; charset=utf-8",
        "--data-binary",
        "@-",
        "-w",
        "\nHTTP_STATUS:%{http_code}",
        url,
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| {
        VaultError::Internal(format!("无法启动系统 {} 发送 Webhook: {}", curl_bin, e))
    })?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&payload_bytes)?;
    }

    let output = child.wait_with_output()?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    if !output.status.success() {
        return Err(VaultError::Internal(format!(
            "Webhook 发送失败: {}",
            stderr.trim()
        )));
    }

    let (body, status_code) = match stdout.rsplit_once("HTTP_STATUS:") {
        Some((b, code)) => (b.trim(), code.trim().parse::<u16>().unwrap_or(0)),
        None => (stdout.trim(), 0),
    };

    if status_code >= 400 || status_code == 0 {
        return Err(VaultError::Internal(format!(
            "Webhook 返回异常状态 HTTP {}: {}",
            status_code,
            body.chars().take(240).collect::<String>()
        )));
    }

    Ok(format!(
        "HTTP {} {}",
        status_code,
        body.chars().take(180).collect::<String>()
    ))
}
