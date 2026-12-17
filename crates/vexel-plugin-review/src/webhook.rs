use std::io::Write;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use vexel_kernel::{KernelError, KernelResult};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebhookKind {
    #[default]
    Feishu,
    WeCom,
    DingTalk,
    Generic,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub kind: WebhookKind,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSendResult {
    pub ok: bool,
    pub status_code: u16,
    pub response_body: String,
    pub error: Option<String>,
}

pub fn build_webhook_payload(kind: WebhookKind, title: &str, markdown_body: &str) -> Value {
    match kind {
        WebhookKind::Feishu => json!({
            "msg_type": "interactive",
            "card": {
                "config": { "wide_screen_mode": true },
                "header": {
                    "title": { "tag": "plain_text", "content": title },
                    "template": "blue"
                },
                "elements": [
                    {
                        "tag": "div",
                        "text": { "tag": "lark_md", "content": markdown_body }
                    }
                ]
            }
        }),
        WebhookKind::WeCom => json!({
            "msgtype": "markdown",
            "markdown": {
                "content": format!("## {title}\n{markdown_body}")
            }
        }),
        WebhookKind::DingTalk => json!({
            "msgtype": "markdown",
            "markdown": {
                "title": title,
                "text": format!("### {title}\n\n{markdown_body}")
            }
        }),
        WebhookKind::Generic => json!({
            "source": "vexel",
            "title": title,
            "markdown": markdown_body,
        }),
    }
}

pub fn send_webhook(
    cfg: &WebhookConfig,
    title: &str,
    markdown_body: &str,
) -> KernelResult<WebhookSendResult> {
    let url = cfg.url.trim();
    if url.is_empty() {
        return Err(KernelError::InvalidArgument("Webhook URL 不能为空".into()));
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(KernelError::InvalidArgument(
            "Webhook URL 必须以 http:// 或 https:// 开头".into(),
        ));
    }

    let payload = build_webhook_payload(cfg.kind, title, markdown_body);
    let body_str = serde_json::to_string(&payload)
        .map_err(|e| KernelError::Internal(format!("序列化 Webhook JSON 失败: {e}")))?;

    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-sS",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json; charset=utf-8",
        "--max-time",
        "15",
        "-w",
        "\n__VEXEL_HTTP_STATUS__:%{http_code}",
        "--data-binary",
        "@-",
        url,
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| KernelError::Internal(format!("启动 curl 发送 Webhook 失败: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(body_str.as_bytes());
    }

    let output = child
        .wait_with_output()
        .map_err(|e| KernelError::Internal(format!("等待 Webhook 响应失败: {e}")))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    let (resp_body, status_code) = if let Some((body, code_part)) =
        stdout.rsplit_once("\n__VEXEL_HTTP_STATUS__:")
    {
        let code = code_part.trim().parse::<u16>().unwrap_or(0);
        (body.trim().to_string(), code)
    } else {
        (stdout.trim().to_string(), 0)
    };

    let ok = output.status.success() && (200..300).contains(&status_code);
    let error = if ok {
        None
    } else if !stderr.trim().is_empty() {
        Some(stderr.trim().to_string())
    } else {
        Some(format!("HTTP {status_code}: {resp_body}"))
    };

    Ok(WebhookSendResult {
        ok,
        status_code,
        response_body: resp_body,
        error,
    })
}
