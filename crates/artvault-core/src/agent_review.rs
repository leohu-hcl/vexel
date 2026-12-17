use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::Deserialize;

use crate::error::{Result, VaultError};
use crate::lint::compile_globs;
use crate::models::{
    AgentApplyMode, AgentModelOption, AgentProfileConfig, AgentReviewConfig, AgentReviewRecord,
    AgentRiskLevel, AgentStreamEvent, AgentTestResult, AgentToolKind, AgentToolStatus,
    AgentVerdict, AssetAnnotation, ChangeType, CreateAnnotationRequest, DiffItem,
    LinkedProjectConfig, ReviewStatus, ReviewUpdateRequest, RevisionEntry,
};
use crate::storage::{blob_path, existing_preview_path};
use crate::VaultEngine;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Suppresses `agy.exe`'s interactive TUI `title` / `statusLine` hooks (which otherwise spawn `cmd.exe`
/// on every invocation such as `agy models` or `agy -p`, causing brief terminal window flashes on Windows).
const AGY_HEADLESS_SETTINGS: &str = r#"{"title":null,"statusLine":null}"#;

fn apply_hidden_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Pure-Rust Windows `PATH` lookup (zero subprocesses — avoids spawning `where.exe` repeatedly).
#[cfg(windows)]
fn find_in_path_windows(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let bin_path = Path::new(bin);
    let has_ext = bin_path.extension().is_some();
    let mut matches: Vec<PathBuf> = Vec::new();

    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if has_ext {
            let candidate = dir.join(bin);
            if candidate.is_file() {
                matches.push(candidate);
            }
        } else {
            for ext in ["exe", "cmd", "bat", "ps1"] {
                let candidate = dir.join(format!("{}.{}", bin, ext));
                if candidate.is_file() {
                    matches.push(candidate);
                }
            }
            let bare = dir.join(bin);
            if bare.is_file() {
                matches.push(bare);
            }
        }
    }

    // Prefer .exe > .cmd > .bat > .ps1 > bare file
    for ext in ["exe", "cmd", "bat", "ps1"] {
        if let Some(found) = matches.iter().find(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case(ext))
                .unwrap_or(false)
        }) {
            return Some(found.clone());
        }
    }
    matches.into_iter().next()
}

/// If a Windows `.cmd` file is a standard npm shim (e.g. `pi.cmd` invoking `%dp0%\node_modules\...\cli.js`),
/// unwrap it to `(node.exe, script.js)` so we execute Node directly without spawning `cmd.exe`.
#[cfg(windows)]
fn resolve_npm_cmd_shim(cmd_path: &Path) -> Option<(PathBuf, PathBuf)> {
    let meta = fs::metadata(cmd_path).ok()?;
    if meta.len() > 8192 {
        return None;
    }
    let content = fs::read_to_string(cmd_path).ok()?;
    let parent = cmd_path.parent()?;
    // Look for `"%dp0%\node_modules\...js"` or `"%~dp0\node_modules\...js"`
    for marker in ["%dp0%\\", "%~dp0\\"] {
        if let Some(pos) = content.find(marker) {
            let after = &content[pos + marker.len()..];
            let end = after.find('"')?;
            let rel = after[..end].trim();
            if rel.to_ascii_lowercase().ends_with(".js")
                || rel.to_ascii_lowercase().ends_with(".mjs")
                || rel.to_ascii_lowercase().ends_with(".cjs")
            {
                let script = parent.join(rel);
                if script.is_file() {
                    let local_node = parent.join("node.exe");
                    let node_exe = if local_node.is_file() {
                        local_node
                    } else {
                        find_in_path_windows("node")?
                    };
                    return Some((node_exe, script));
                }
            }
        }
    }
    None
}

/// Resolve an agent CLI binary path on the current host (prefers custom path, then PATH).
pub fn resolve_executable(tool: AgentToolKind, custom_path: Option<&str>) -> Option<PathBuf> {
    if let Some(cp) = custom_path {
        let trimmed = cp.trim().trim_matches('"');
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.exists() {
                return Some(p);
            }
        }
    }

    let bin = tool.default_bin();
    #[cfg(windows)]
    {
        find_in_path_windows(bin)
    }
    #[cfg(not(windows))]
    {
        let out = Command::new("which").arg(bin).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let line = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_string();
        if line.is_empty() {
            None
        } else {
            Some(PathBuf::from(line))
        }
    }
}

/// Build a platform-safe `Command` for executing `.exe`, `.cmd`/`.bat`, or `.ps1` without flashing console windows.
fn build_exec_command(exe_path: &Path, args: &[String]) -> Command {
    let ext = exe_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();

    #[cfg(windows)]
    let mut cmd = if ext == "cmd" || ext == "bat" {
        if let Some((node_exe, script_js)) = resolve_npm_cmd_shim(exe_path) {
            let mut c = Command::new(node_exe);
            c.arg(script_js);
            c.args(args);
            c
        } else {
            let mut c = Command::new("cmd.exe");
            c.arg("/D").arg("/C").arg(exe_path);
            c.args(args);
            c
        }
    } else if ext == "ps1" {
        let mut c = Command::new("powershell.exe");
        c.args(["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File"]);
        c.arg(exe_path);
        c.args(args);
        c
    } else {
        let mut c = Command::new(exe_path);
        c.args(args);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let _ = ext;
        let mut c = Command::new(exe_path);
        c.args(args);
        c
    };

    apply_hidden_window(&mut cmd);
    // Prevent parent dev-mode tracing/backtrace env vars (e.g. `tauri dev`'s RUST_LOG / RUST_BACKTRACE)
    // from flooding Rust-based Agent CLIs (such as Codex) with internal INFO/WARN stderr logs.
    cmd.env("RUST_LOG", "off");
    cmd.env_remove("RUST_BACKTRACE");
    cmd
}

pub type AgentStreamCallback<'a> = &'a (dyn Fn(AgentStreamEvent) + Send + Sync);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CliStreamMode {
    PlainText,
    AgyStreamJson,
    ClaudeStreamJson,
    CodexJsonl,
}

fn stream_mode_for_tool(tool: AgentToolKind) -> CliStreamMode {
    match tool {
        AgentToolKind::Agy => CliStreamMode::AgyStreamJson,
        AgentToolKind::Claude => CliStreamMode::ClaudeStreamJson,
        AgentToolKind::Codex => CliStreamMode::CodexJsonl,
        AgentToolKind::Omp | AgentToolKind::Pi => CliStreamMode::PlainText,
    }
}

fn make_stream_event(
    kind: &str,
    text: impl Into<String>,
    tool_name: Option<String>,
    total_tokens: Option<u64>,
) -> AgentStreamEvent {
    AgentStreamEvent {
        ts_ms: Utc::now().timestamp_millis(),
        kind: kind.to_string(),
        text: text.into(),
        tool_name,
        total_tokens,
        chunk_index: None,
        chunk_total: None,
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn format_tool_param_hint(params: Option<&serde_json::Value>) -> String {
    let Some(obj) = params.and_then(|v| v.as_object()) else {
        return String::new();
    };
    for key in [
        "Path",
        "path",
        "file_path",
        "FilePath",
        "AbsolutePath",
        "CommandLine",
        "command",
        "Query",
        "query",
        "Prompt",
    ] {
        if let Some(val) = obj.get(key).and_then(|v| v.as_str()) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let compact = if key.eq_ignore_ascii_case("path")
                    || key.eq_ignore_ascii_case("file_path")
                    || key.eq_ignore_ascii_case("absolutepath")
                {
                    trimmed
                        .rsplit(['/', '\\'])
                        .next()
                        .unwrap_or(trimmed)
                        .to_string()
                } else {
                    trimmed.replace('\n', " ")
                };
                return format!(" ({})", truncate_chars(&compact, 72));
            }
        }
    }
    String::new()
}

fn format_trace_ts() -> String {
    chrono::Local::now().format("%H:%M:%S").to_string()
}

fn push_trace(trace_buf: &Mutex<Vec<String>>, line: String) {
    if let Ok(mut guard) = trace_buf.lock() {
        if guard.len() < 800 {
            guard.push(format!("[{}] {}", format_trace_ts(), line));
        }
    }
}

fn check_vision_omitted_hint(
    text: &str,
    warned_vision: &mut bool,
    trace_buf: &Mutex<Vec<String>>,
    emit: &impl Fn(AgentStreamEvent),
) {
    if *warned_vision {
        return;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("unsupported in tool results")
        || (lower.contains("omitted") && lower.contains("image"))
    {
        *warned_vision = true;
        let msg = "检测到当前模型在工具返回中剥离了图片像素（unsupported in tool results），无法进行真正的画面级视觉查看！建议在顶栏切换为支持直接附图的 Codex / OMP，或切换支持工具看图的模型。";
        push_trace(trace_buf, format!("WARN: {}", msg));
        emit(make_stream_event("warning", msg, None, None));
    }
}

#[derive(Default)]
struct StreamParseState {
    final_response: String,
    accumulated_text: String,
    fallback_lines: Vec<String>,
    result_error: Option<String>,
    warned_vision: bool,
}

fn parse_agy_stream_line(
    line: &str,
    state: &mut StreamParseState,
    trace_buf: &Mutex<Vec<String>>,
    emit: &impl Fn(AgentStreamEvent),
) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        state.fallback_lines.push(line.to_string());
        emit(make_stream_event("text_delta", line, None, None));
        return;
    };

    match val.get("event").and_then(|v| v.as_str()).unwrap_or("") {
        "init" => {
            let model = val
                .pointer("/init/model")
                .and_then(|v| v.as_str())
                .unwrap_or("default");
            let msg = format!("agy 会话已就绪（模型：{}）", model);
            push_trace(trace_buf, msg.clone());
            emit(make_stream_event("status", msg, None, None));
        }
        "step_update" => {
            let Some(su) = val.get("step_update") else {
                return;
            };
            let step_type = su.get("step_type").and_then(|v| v.as_str()).unwrap_or("");
            let step_state = su.get("state").and_then(|v| v.as_str()).unwrap_or("");

            if step_type == "tool" {
                let tname = su
                    .get("tool_name")
                    .and_then(|v| v.as_str())
                    .or_else(|| su.pointer("/tool_info/name").and_then(|v| v.as_str()))
                    .unwrap_or("tool")
                    .to_string();
                let hint = format_tool_param_hint(su.pointer("/tool_info/parameters"));
                if step_state == "ACTIVE" {
                    let msg = format!("调用工具 {}{}", tname, hint);
                    push_trace(trace_buf, format!("TOOL START: {}", msg));
                    emit(make_stream_event("tool_start", msg, Some(tname), None));
                } else if step_state == "DONE" {
                    let dur_str = su
                        .get("duration_seconds")
                        .and_then(|v| v.as_f64())
                        .map(|d| format!(" ({:.1}s)", d))
                        .unwrap_or_default();
                    let err_msg = su
                        .pointer("/tool_info/error/message")
                        .and_then(|v| v.as_str())
                        .or_else(|| su.pointer("/tool_info/error").and_then(|v| v.as_str()));
                    if let Some(out_str) = su.pointer("/tool_info/output").and_then(|v| v.as_str()) {
                        check_vision_omitted_hint(out_str, &mut state.warned_vision, trace_buf, emit);
                    }
                    let msg = if let Some(em) = err_msg {
                        format!("工具异常 {}{}: {}", tname, dur_str, truncate_chars(em, 120))
                    } else {
                        format!("工具完成 {}{}{}", tname, hint, dur_str)
                    };
                    push_trace(trace_buf, format!("TOOL DONE: {}", msg));
                    emit(make_stream_event("tool_done", msg, Some(tname), None));
                }
            } else if step_type == "agent_response" {
                if let Some(delta) = su.get("text_delta").and_then(|v| v.as_str()) {
                    if !delta.is_empty() {
                        state.accumulated_text.push_str(delta);
                        check_vision_omitted_hint(delta, &mut state.warned_vision, trace_buf, emit);
                        emit(make_stream_event("text_delta", delta, None, None));
                    }
                }
                if let Some(total) = su.pointer("/usage/total_tokens").and_then(|v| v.as_u64()) {
                    let inp = su.pointer("/usage/input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let think = su.pointer("/usage/thinking_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let out = su.pointer("/usage/output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let msg = format!(
                        "本步 Token：输入 {} · 思考 {} · 输出 {}（累计 {}）",
                        inp, think, out, total
                    );
                    push_trace(trace_buf, msg.clone());
                    emit(make_stream_event("usage", msg, None, Some(total)));
                }
            } else if su.get("subagent_info").is_some() {
                let msg = format!("子代理步骤更新 ({})", step_state);
                push_trace(trace_buf, msg.clone());
                emit(make_stream_event("status", msg, None, None));
            }
        }
        "result" => {
            let Some(res) = val.get("result") else {
                return;
            };
            if let Some(resp) = res.get("response").and_then(|v| v.as_str()) {
                if !resp.is_empty() {
                    state.final_response = resp.to_string();
                    check_vision_omitted_hint(resp, &mut state.warned_vision, trace_buf, emit);
                }
            }
            let status = res.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(err) = res.get("error").and_then(|v| v.as_str()) {
                if !err.trim().is_empty() {
                    state.result_error = Some(err.trim().to_string());
                    let msg = format!("agy 返回错误 ({}): {}", status, truncate_chars(err.trim(), 200));
                    push_trace(trace_buf, format!("ERROR: {}", msg));
                    emit(make_stream_event("warning", msg, None, None));
                }
            }
            if let Some(total) = res.pointer("/usage/total_tokens").and_then(|v| v.as_u64()) {
                let dur = res
                    .get("duration_seconds")
                    .and_then(|v| v.as_f64())
                    .map(|d| format!(" · 耗时 {:.1}s", d))
                    .unwrap_or_default();
                let msg = format!("本批推理完成{} · 共消耗 {} tokens", dur, total);
                push_trace(trace_buf, msg.clone());
                emit(make_stream_event("usage", msg, None, Some(total)));
            }
        }
        _ => {}
    }
}

fn parse_claude_stream_line(
    line: &str,
    state: &mut StreamParseState,
    trace_buf: &Mutex<Vec<String>>,
    emit: &impl Fn(AgentStreamEvent),
) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        state.fallback_lines.push(line.to_string());
        emit(make_stream_event("text_delta", line, None, None));
        return;
    };

    match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "system" => {
            let model = val.get("model").and_then(|v| v.as_str()).unwrap_or("claude");
            let msg = format!("Claude Code 会话已就绪（模型：{}）", model);
            push_trace(trace_buf, msg.clone());
            emit(make_stream_event("status", msg, None, None));
        }
        "stream_event" => {
            if let Some(delta_text) = val
                .pointer("/event/delta/text")
                .and_then(|v| v.as_str())
            {
                if !delta_text.is_empty() {
                    state.accumulated_text.push_str(delta_text);
                    emit(make_stream_event("text_delta", delta_text, None, None));
                }
            } else if val
                .pointer("/event/content_block/type")
                .and_then(|v| v.as_str())
                == Some("tool_use")
            {
                let tname = val
                    .pointer("/event/content_block/name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool")
                    .to_string();
                let msg = format!("调用工具 {}", tname);
                push_trace(trace_buf, format!("TOOL START: {}", msg));
                emit(make_stream_event("tool_start", msg, Some(tname), None));
            }
        }
        "assistant" => {
            if let Some(arr) = val.pointer("/message/content").and_then(|v| v.as_array()) {
                for block in arr {
                    let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if btype == "tool_use" {
                        let tname = block
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool")
                            .to_string();
                        let hint = format_tool_param_hint(block.get("input"));
                        let msg = format!("执行工具 {}{}", tname, hint);
                        push_trace(trace_buf, format!("TOOL: {}", msg));
                        emit(make_stream_event("tool_start", msg, Some(tname), None));
                    } else if btype == "text" && state.accumulated_text.is_empty() {
                        if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                            if !t.is_empty() {
                                state.accumulated_text.push_str(t);
                                emit(make_stream_event("text_delta", t, None, None));
                            }
                        }
                    }
                }
            }
        }
        "result" => {
            if let Some(resp) = val.get("result").and_then(|v| v.as_str()) {
                if !resp.is_empty() {
                    state.final_response = resp.to_string();
                }
            }
            if val.get("is_error").and_then(|v| v.as_bool()) == Some(true) {
                if let Some(err) = val.get("result").and_then(|v| v.as_str()) {
                    state.result_error = Some(err.to_string());
                    emit(make_stream_event("warning", truncate_chars(err, 200), None, None));
                }
            }
            let inp = val.pointer("/usage/input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let out = val.pointer("/usage/output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let total = inp + out;
            if total > 0 {
                let msg = format!("本批完成 · 输入 {} · 输出 {} tokens", inp, out);
                push_trace(trace_buf, msg.clone());
                emit(make_stream_event("usage", msg, None, Some(total)));
            }
        }
        _ => {}
    }
}

fn parse_codex_stream_line(
    line: &str,
    state: &mut StreamParseState,
    trace_buf: &Mutex<Vec<String>>,
    emit: &impl Fn(AgentStreamEvent),
) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        state.fallback_lines.push(line.to_string());
        emit(make_stream_event("text_delta", line, None, None));
        return;
    };

    match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "thread.started" => {
            let msg = "Codex 会话已就绪".to_string();
            push_trace(trace_buf, msg.clone());
            emit(make_stream_event("status", msg, None, None));
        }
        "item.started" | "item.updated" | "item.completed" => {
            let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let Some(item) = val.get("item") else {
                return;
            };
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match item_type {
                "command_execution" => {
                    let cmd = item.get("command").and_then(|v| v.as_str()).unwrap_or("");
                    let kind = if ev_type == "item.completed" { "tool_done" } else { "tool_start" };
                    let msg = format!(
                        "{}: {}",
                        if kind == "tool_done" { "命令完成" } else { "执行命令" },
                        truncate_chars(cmd, 80)
                    );
                    push_trace(trace_buf, msg.clone());
                    emit(make_stream_event(kind, msg, Some("shell".into()), None));
                }
                "view_image" | "image_view" | "read_image" => {
                    let raw_path = item
                        .get("path")
                        .or_else(|| item.get("file_path"))
                        .or_else(|| item.get("image_path"))
                        .or_else(|| item.get("filename"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let short = raw_path
                        .rsplit(['/', '\\'])
                        .next()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("图片");
                    let kind = if ev_type == "item.completed" { "tool_done" } else { "tool_start" };
                    let msg = format!(
                        "{}: {}",
                        if kind == "tool_done" { "已查看图片" } else { "查看图片" },
                        truncate_chars(short, 80)
                    );
                    push_trace(trace_buf, msg.clone());
                    emit(make_stream_event(kind, msg, Some("view_image".into()), None));
                }
                "mcp_tool_call" | "tool_call" | "function_call" | "file_read" | "read_file" => {
                    let tool_name = item
                        .get("tool")
                        .or_else(|| item.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(item_type);
                    let target = item
                        .get("path")
                        .or_else(|| item.get("file_path"))
                        .or_else(|| item.pointer("/arguments/path"))
                        .or_else(|| item.pointer("/arguments/file_path"))
                        .and_then(|v| v.as_str())
                        .map(|p| p.rsplit(['/', '\\']).next().unwrap_or(p))
                        .unwrap_or("");
                    let kind = if ev_type == "item.completed" { "tool_done" } else { "tool_start" };
                    let msg = if target.is_empty() {
                        format!(
                            "{}: {}",
                            if kind == "tool_done" { "工具完成" } else { "调用工具" },
                            tool_name
                        )
                    } else {
                        format!(
                            "{}: {} ({})",
                            if kind == "tool_done" { "工具完成" } else { "调用工具" },
                            tool_name,
                            truncate_chars(target, 70)
                        )
                    };
                    push_trace(trace_buf, msg.clone());
                    emit(make_stream_event(kind, msg, Some(tool_name.to_string()), None));
                }
                "reasoning" => {
                    if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                        let t = txt.trim();
                        if !t.is_empty() {
                            let msg = format!("思考：{}", truncate_chars(t, 160));
                            push_trace(trace_buf, msg.clone());
                            emit(make_stream_event("status", msg, None, None));
                        }
                    }
                }
                "agent_message" => {
                    if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                        if !txt.is_empty() {
                            let phase = item.get("phase").and_then(|v| v.as_str());
                            if phase == Some("commentary") {
                                if ev_type == "item.completed" {
                                    let msg = format!("进度说明：{}", truncate_chars(txt.trim(), 200));
                                    push_trace(trace_buf, msg.clone());
                                    emit(make_stream_event("status", msg, None, None));
                                }
                            } else {
                                if ev_type == "item.completed" {
                                    state.final_response = txt.to_string();
                                }
                                if txt.len() > state.accumulated_text.len()
                                    && txt.starts_with(&state.accumulated_text)
                                {
                                    let delta = &txt[state.accumulated_text.len()..];
                                    state.accumulated_text = txt.to_string();
                                    emit(make_stream_event("text_delta", delta, None, None));
                                } else if ev_type == "item.completed" && state.accumulated_text != txt {
                                    state.accumulated_text = txt.to_string();
                                    emit(make_stream_event("text_delta", txt, None, None));
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        "turn.completed" => {
            let inp = val.pointer("/usage/input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let out = val.pointer("/usage/output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let total = inp + out;
            if total > 0 {
                let msg = format!("本批完成 · 输入 {} · 输出 {} tokens", inp, out);
                push_trace(trace_buf, msg.clone());
                emit(make_stream_event("usage", msg, None, Some(total)));
            }
        }
        "error" | "turn.failed" => {
            let err = val
                .get("message")
                .or_else(|| val.pointer("/error/message"))
                .and_then(|v| v.as_str())
                .unwrap_or("Codex 执行异常");
            state.result_error = Some(err.to_string());
            push_trace(trace_buf, format!("ERROR: {}", err));
            emit(make_stream_event("warning", truncate_chars(err, 200), None, None));
        }
        _ => {}
    }
}

/// Run a command with optional stdin, hard timeout, cooperative cancel, and real-time stdout/stderr streaming.
/// Returns `(exit_ok, final_stdout, stderr, duration_ms, execution_log)`.
#[allow(clippy::too_many_arguments)]
fn run_with_timeout_streaming(
    exe_path: &Path,
    args: &[String],
    cwd: Option<&Path>,
    stdin_text: Option<&str>,
    timeout_secs: u64,
    stream_mode: CliStreamMode,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Result<(bool, String, String, u64, String)> {
    let start = Instant::now();
    let mut cmd = build_exec_command(exe_path, args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.stdin(if stdin_text.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        VaultError::Internal(format!("无法启动 Agent CLI ({}): {}", exe_path.display(), e))
    })?;

    if let Some(input) = stdin_text {
        if let Some(mut stdin_pipe) = child.stdin.take() {
            let _ = stdin_pipe.write_all(input.as_bytes());
        }
    }

    let emit = |ev: AgentStreamEvent| {
        if let Some(cb) = on_stream {
            cb(ev);
        }
    };
    let trace_buf: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let trace_ref = &trace_buf;
    let emit_ref = &emit;
    let last_activity_ms = std::sync::atomic::AtomicU64::new(0);
    let last_activity_ref = &last_activity_ms;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let (exit_result, stdout_text, stderr_text) = std::thread::scope(|scope| {
        let stdout_handle = stdout_pipe.map(|pipe| {
            scope.spawn(move || -> (String, Option<String>) {
                if stream_mode == CliStreamMode::PlainText {
                    let mut reader = pipe;
                    let mut raw_bytes = Vec::new();
                    let mut pending_utf8 = Vec::new();
                    let mut chunk = [0u8; 1024];
                    let mut warned_vision = false;
                    loop {
                        match reader.read(&mut chunk) {
                            Ok(0) => break,
                            Ok(n) => {
                                last_activity_ref
                                    .store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                                raw_bytes.extend_from_slice(&chunk[..n]);
                                pending_utf8.extend_from_slice(&chunk[..n]);
                                loop {
                                    match std::str::from_utf8(&pending_utf8) {
                                        Ok(valid) => {
                                            if !valid.is_empty() {
                                                check_vision_omitted_hint(
                                                    valid,
                                                    &mut warned_vision,
                                                    trace_ref,
                                                    emit_ref,
                                                );
                                                emit_ref(make_stream_event("text_delta", valid, None, None));
                                            }
                                            pending_utf8.clear();
                                            break;
                                        }
                                        Err(err) => {
                                            let valid_up_to = err.valid_up_to();
                                            if valid_up_to > 0 {
                                                let valid =
                                                    std::str::from_utf8(&pending_utf8[..valid_up_to])
                                                        .unwrap_or("");
                                                if !valid.is_empty() {
                                                    check_vision_omitted_hint(
                                                        valid,
                                                        &mut warned_vision,
                                                        trace_ref,
                                                        emit_ref,
                                                    );
                                                    emit_ref(make_stream_event(
                                                        "text_delta",
                                                        valid,
                                                        None,
                                                        None,
                                                    ));
                                                }
                                            }
                                            if let Some(bad_len) = err.error_len() {
                                                pending_utf8.drain(..valid_up_to + bad_len);
                                            } else {
                                                pending_utf8.drain(..valid_up_to);
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    if !pending_utf8.is_empty() {
                        let tail = String::from_utf8_lossy(&pending_utf8).to_string();
                        emit_ref(make_stream_event("text_delta", tail, None, None));
                    }
                    return (String::from_utf8_lossy(&raw_bytes).to_string(), None);
                }

                let mut reader = BufReader::new(pipe);
                let mut line = String::new();
                let mut state = StreamParseState::default();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            last_activity_ref
                                .store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                            match stream_mode {
                                CliStreamMode::AgyStreamJson => {
                                    parse_agy_stream_line(&line, &mut state, trace_ref, emit_ref);
                                }
                                CliStreamMode::ClaudeStreamJson => {
                                    parse_claude_stream_line(&line, &mut state, trace_ref, emit_ref);
                                }
                                CliStreamMode::CodexJsonl => {
                                    parse_codex_stream_line(&line, &mut state, trace_ref, emit_ref);
                                }
                                CliStreamMode::PlainText => {}
                            }
                        }
                        Err(_) => break,
                    }
                }
                let final_out = if !state.final_response.trim().is_empty() {
                    state.final_response
                } else if !state.accumulated_text.trim().is_empty() {
                    state.accumulated_text
                } else {
                    state.fallback_lines.join("")
                };
                (final_out, state.result_error)
            })
        });

        let stderr_handle = stderr_pipe.map(|pipe| {
            scope.spawn(move || -> String {
                let mut reader = BufReader::new(pipe);
                let mut all = String::new();
                let mut line = String::new();
                let mut emitted_lines = 0usize;
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            all.push_str(&line);
                            let trimmed = line.trim();
                            let noisy = trimmed.is_empty()
                                || trimmed.contains("Z  INFO ")
                                || trimmed.contains("Z INFO ")
                                || trimmed == "Stack backtrace:"
                                || trimmed.contains("<unknown>")
                                || trimmed.contains("BaseThreadInitThunk")
                                || trimmed.contains("RtlUserThreadStart")
                                || trimmed.contains("jent_entropy_switch")
                                || trimmed.contains("codex_core_plugins::")
                                || trimmed.contains("codex_otel::")
                                || trimmed.contains("codex_features: unknown feature key")
                                || trimmed.contains("codex_skills::interface:")
                                || trimmed.contains("codex_skills_extension::");
                            if !noisy {
                                last_activity_ref
                                    .store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                                if emitted_lines < 200 {
                                    emitted_lines += 1;
                                    let compact = truncate_chars(trimmed, 300);
                                    push_trace(trace_ref, format!("STDERR: {}", compact));
                                    emit_ref(make_stream_event("stderr", compact, None, None));
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                all
            })
        });

        // Streaming agent reviews use activity-aware timeouts (inactivity ceiling + generous total cap)
        // so an agent actively inspecting images isn't killed mid-flight; short non-streaming CLI probes
        // keep a strict hard timeout.
        let use_activity_timeout = on_stream.is_some();
        let inactivity_limit_secs = timeout_secs.max(240);
        let hard_cap_secs = if use_activity_timeout {
            timeout_secs.saturating_mul(3).max(1800)
        } else {
            timeout_secs.max(10)
        };
        let wait_res: Result<bool> = loop {
            if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
                let _ = child.kill();
                let _ = child.wait();
                push_trace(trace_ref, "已由用户手动中止当前 Agent 进程".into());
                emit_ref(make_stream_event("status", "已中止当前 Agent 进程", None, None));
                break Err(VaultError::Internal("已取消 AI 审核任务".into()));
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status.success()),
                Ok(None) => {
                    let elapsed_ms = start.elapsed().as_millis() as u64;
                    let idle_ms = elapsed_ms.saturating_sub(last_activity_ms.load(Ordering::Relaxed));
                    let exceeded_hard = elapsed_ms >= hard_cap_secs.saturating_mul(1000);
                    let exceeded_idle = use_activity_timeout
                        && idle_ms >= inactivity_limit_secs.saturating_mul(1000);
                    if exceeded_hard || exceeded_idle {
                        let _ = child.kill();
                        let _ = child.wait();
                        let msg = if exceeded_idle && !exceeded_hard {
                            format!(
                                "Agent 审核连续 {} 秒无任何输出响应（已耗时 {} 秒），判定卡死并中止；可在设置中调大超时或更换模型",
                                inactivity_limit_secs,
                                elapsed_ms / 1000
                            )
                        } else {
                            format!(
                                "Agent 审核执行超时（超过 {} 秒上限），可在设置中调大超时或更换更快的模型",
                                hard_cap_secs
                            )
                        };
                        push_trace(trace_ref, format!("TIMEOUT: {}", msg));
                        emit_ref(make_stream_event("warning", msg.clone(), None, None));
                        break Err(VaultError::Internal(msg));
                    }
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(e) => break Err(VaultError::Io(e)),
            }
        };

        let (stdout, stream_err) = stdout_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        let mut stderr = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        if let Some(se) = stream_err {
            if stderr.trim().is_empty() {
                stderr = se;
            }
        }
        (wait_res, stdout, stderr)
    });

    let exit_ok = exit_result?;
    let execution_log = trace_buf
        .into_inner()
        .unwrap_or_default()
        .join("\n");
    Ok((
        exit_ok,
        stdout_text,
        stderr_text,
        start.elapsed().as_millis() as u64,
        execution_log,
    ))
}

/// Run a command with optional stdin input and hard timeout, capturing UTF-8 stdout + stderr cleanly.
fn run_with_timeout(
    exe_path: &Path,
    args: &[String],
    cwd: Option<&Path>,
    stdin_text: Option<&str>,
    timeout_secs: u64,
) -> Result<(bool, String, String, u64)> {
    let (ok, stdout, stderr, dur, _) = run_with_timeout_streaming(
        exe_path,
        args,
        cwd,
        stdin_text,
        timeout_secs,
        CliStreamMode::PlainText,
        None,
        None,
    )?;
    Ok((ok, stdout, stderr, dur))
}

/// No hardcoded fallback models — always read real model lists from each CLI or its local config.
pub fn suggested_models_for(_tool: AgentToolKind) -> Vec<AgentModelOption> {
    Vec::new()
}

fn user_home_dir() -> Option<PathBuf> {
    if let Some(base) = directories::BaseDirs::new() {
        return Some(base.home_dir().to_path_buf());
    }
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn push_unique_model_with_effort(
    out: &mut Vec<AgentModelOption>,
    id: &str,
    label: &str,
    reasoning_levels: Vec<String>,
    default_reasoning_level: Option<String>,
) {
    let clean_id = id.trim();
    if clean_id.is_empty() {
        return;
    }
    let clean_label = label.trim();
    let final_label = if clean_label.is_empty() {
        clean_id
    } else {
        clean_label
    };
    if let Some(existing) = out.iter_mut().find(|m| m.id == clean_id) {
        if existing.label == existing.id && final_label != clean_id {
            existing.label = final_label.to_string();
        }
        if existing.reasoning_levels.is_empty() && !reasoning_levels.is_empty() {
            existing.reasoning_levels = reasoning_levels;
        }
        if existing.default_reasoning_level.is_none() && default_reasoning_level.is_some() {
            existing.default_reasoning_level = default_reasoning_level;
        }
        return;
    }
    out.push(AgentModelOption {
        id: clean_id.to_string(),
        label: final_label.to_string(),
        reasoning_levels,
        default_reasoning_level,
    });
}

fn push_unique_model(out: &mut Vec<AgentModelOption>, id: &str, label: &str) {
    push_unique_model_with_effort(out, id, label, Vec::new(), None);
}

fn unquote_scalar(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\'')))
    {
        t[1..t.len() - 1].to_string()
    } else {
        t.to_string()
    }
}

fn parse_codex_models_cache(json_str: &str) -> Vec<AgentModelOption> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) else {
        return Vec::new();
    };
    let Some(arr) = val.get("models").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut rows: Vec<(i64, usize, String, String, Vec<String>, Option<String>)> = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let visibility = item
            .get("visibility")
            .and_then(|v| v.as_str())
            .unwrap_or("list");
        if visibility.eq_ignore_ascii_case("hide") {
            continue;
        }
        let Some(slug) = item
            .get("slug")
            .or_else(|| item.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let display_name = item
            .get("display_name")
            .or_else(|| item.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(slug);
        let priority = item
            .get("priority")
            .and_then(|v| v.as_i64())
            .unwrap_or(i64::MAX);
        let mut levels: Vec<String> = Vec::new();
        if let Some(lv_arr) = item
            .get("supported_reasoning_levels")
            .and_then(|v| v.as_array())
        {
            for lv in lv_arr {
                if let Some(eff) = lv
                    .get("effort")
                    .and_then(|v| v.as_str())
                    .or_else(|| lv.as_str())
                {
                    let clean = eff.trim().to_ascii_lowercase();
                    if !clean.is_empty() && !levels.contains(&clean) {
                        levels.push(clean);
                    }
                }
            }
        }
        let default_level = item
            .get("default_reasoning_level")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        rows.push((
            priority,
            idx,
            slug.to_string(),
            display_name.to_string(),
            levels,
            default_level,
        ));
    }
    rows.sort_by_key(|(prio, idx, _, _, _, _)| (*prio, *idx));
    let mut out = Vec::new();
    for (_, _, slug, label, levels, def_lv) in rows {
        push_unique_model_with_effort(&mut out, &slug, &label, levels, def_lv);
    }
    out
}

fn parse_codex_config_toml_catalog_path(toml_str: &str) -> Option<String> {
    let mut section = String::new();
    for raw_line in toml_str.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        if !section.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            if k.trim() == "model_catalog_json" {
                let val_no_comment = v.split('#').next().unwrap_or("").trim();
                let path = unquote_scalar(val_no_comment);
                if !path.is_empty() {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn parse_codex_config_toml_models(toml_str: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut section = String::new();
    for raw_line in toml_str.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        // Only inspect top-level or [profiles.*] sections
        if !section.is_empty() && !section.starts_with("profiles.") {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            if k.trim() == "model" {
                let val_no_comment = v.split('#').next().unwrap_or("").trim();
                let model = unquote_scalar(val_no_comment);
                if !model.is_empty() && !out.contains(&model) {
                    out.push(model);
                }
            }
        }
    }
    out
}

fn fetch_codex_models() -> Vec<AgentModelOption> {
    let codex_dir = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".codex")));
    let Some(dir) = codex_dir else {
        return Vec::new();
    };

    let raw_toml = fs::read_to_string(dir.join("config.toml")).ok();
    let mut out = Vec::new();

    // 1. Prefer custom `model_catalog_json` (e.g. magpie-desktop-models.json) if configured in config.toml
    if let Some(ref toml_str) = raw_toml {
        if let Some(catalog_rel) = parse_codex_config_toml_catalog_path(toml_str) {
            let catalog_path = {
                let p = PathBuf::from(&catalog_rel);
                if p.is_absolute() { p } else { dir.join(p) }
            };
            if let Ok(raw_cat) = fs::read_to_string(&catalog_path) {
                for m in parse_codex_models_cache(&raw_cat) {
                    push_unique_model_with_effort(
                        &mut out,
                        &m.id,
                        &m.label,
                        m.reasoning_levels,
                        m.default_reasoning_level,
                    );
                }
            }
        }
    }

    // 2. Merge default models_cache.json
    if let Ok(raw_cache) = fs::read_to_string(dir.join("models_cache.json")) {
        for m in parse_codex_models_cache(&raw_cache) {
            push_unique_model_with_effort(
                &mut out,
                &m.id,
                &m.label,
                m.reasoning_levels,
                m.default_reasoning_level,
            );
        }
    }

    // 3. Ensure configured default/profile models are present
    if let Some(ref toml_str) = raw_toml {
        let cfg_models = parse_codex_config_toml_models(toml_str);
        for (i, m) in cfg_models.into_iter().enumerate() {
            if !out.iter().any(|x| x.id == m) {
                let item = AgentModelOption {
                    id: m.clone(),
                    label: m,
                    reasoning_levels: Vec::new(),
                    default_reasoning_level: None,
                };
                if i == 0 {
                    out.insert(0, item);
                } else {
                    out.push(item);
                }
            }
        }
    }
    out
}

fn parse_claude_settings_models(json_str: &str, out: &mut Vec<AgentModelOption>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) else {
        return;
    };
    // 1. modelPicker.options (authoritative picker list with friendly labels)
    if let Some(opts) = val
        .get("modelPicker")
        .and_then(|p| p.get("options"))
        .and_then(|o| o.as_array())
    {
        for item in opts {
            let model_id = item
                .get("model")
                .or_else(|| item.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let label = item
                .get("label")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or(model_id);
            push_unique_model(out, model_id, label);
        }
    }
    // 2. Top-level default "model"
    if let Some(m) = val.get("model").and_then(|v| v.as_str()) {
        push_unique_model(out, m, m);
    }
    // 3. Configured env model overrides / capabilities
    if let Some(env_obj) = val.get("env").and_then(|v| v.as_object()) {
        for key in [
            "ANTHROPIC_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_SMALL_FAST_MODEL",
        ] {
            if let Some(m) = env_obj.get(key).and_then(|v| v.as_str()) {
                push_unique_model(out, m, m);
            }
        }
        if let Some(caps) = env_obj
            .get("CLAUDE_CODE_MODEL_CAPABILITIES")
            .and_then(|v| v.as_str())
        {
            for entry in caps.split(';') {
                let id = entry.split('=').next().unwrap_or("").trim();
                push_unique_model(out, id, id);
            }
        }
    }
}

fn fetch_claude_models() -> Vec<AgentModelOption> {
    let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".claude")));
    let Some(dir) = claude_dir else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for file in ["settings.json", "settings.local.json"] {
        if let Ok(raw) = fs::read_to_string(dir.join(file)) {
            parse_claude_settings_models(&raw, &mut out);
        }
    }
    out
}

fn is_non_chat_model(kind: Option<&str>, api: Option<&str>) -> bool {
    if let Some(k) = kind {
        if matches!(
            k.trim().to_ascii_lowercase().as_str(),
            "image" | "audio" | "embedding" | "tts" | "stt" | "video"
        ) {
            return true;
        }
    }
    if let Some(a) = api {
        let lower = a.trim().to_ascii_lowercase();
        if lower.contains("images") || lower.contains("audio") || lower.contains("embedding") {
            return true;
        }
    }
    false
}

fn format_provider_model_id(provider: &str, id: &str) -> String {
    let p = provider.trim();
    let m = id.trim();
    if p.is_empty() {
        m.to_string()
    } else if m.starts_with(&format!("{}/", p)) {
        m.to_string()
    } else {
        format!("{}/{}", p, m)
    }
}

fn parse_provider_models_json(json_str: &str, out: &mut Vec<AgentModelOption>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) else {
        return;
    };
    let Some(providers) = val.get("providers").and_then(|v| v.as_object()) else {
        return;
    };
    for (provider, cfg) in providers {
        let provider_api = cfg.get("api").and_then(|v| v.as_str());
        let Some(models) = cfg.get("models").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in models {
            let kind = item.get("kind").and_then(|v| v.as_str());
            let api = item.get("api").and_then(|v| v.as_str()).or(provider_api);
            if is_non_chat_model(kind, api) {
                continue;
            }
            let Some(id) = item.get("id").and_then(|v| v.as_str()).map(str::trim) else {
                continue;
            };
            if id.is_empty() {
                continue;
            }
            let full_id = format_provider_model_id(provider, id);
            let label = item
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&full_id);
            push_unique_model(out, &full_id, label);
        }
    }
}

/// Lightweight indentation-based parser for OMP `~/.omp/agent/models.yml`.
fn parse_omp_models_yml(yml_str: &str) -> Vec<AgentModelOption> {
    #[derive(Default)]
    struct ItemBuf {
        id: String,
        name: String,
        kind: String,
        api: String,
    }

    let mut out = Vec::new();
    let mut in_providers = false;
    let mut providers_indent: usize = 0;
    let mut cur_provider: Option<(String, usize)> = None;
    let mut cur_provider_api = String::new();
    let mut in_models = false;
    let mut models_indent: usize = 0;
    let mut item_indent: Option<usize> = None;
    let mut cur_item: Option<ItemBuf> = None;

    let flush_item = |cur_item: &mut Option<ItemBuf>,
                      cur_provider: &Option<(String, usize)>,
                      cur_provider_api: &str,
                      out: &mut Vec<AgentModelOption>| {
        if let (Some(item), Some((prov, _))) = (cur_item.take(), cur_provider) {
            if !item.id.is_empty() {
                let api_eff = if item.api.is_empty() {
                    cur_provider_api
                } else {
                    item.api.as_str()
                };
                if !is_non_chat_model(
                    if item.kind.is_empty() {
                        None
                    } else {
                        Some(item.kind.as_str())
                    },
                    if api_eff.is_empty() {
                        None
                    } else {
                        Some(api_eff)
                    },
                ) {
                    let full_id = format_provider_model_id(prov, &item.id);
                    let label = if item.name.is_empty() {
                        full_id.as_str()
                    } else {
                        item.name.as_str()
                    };
                    push_unique_model(out, &full_id, label);
                }
            }
        }
    };

    for raw_line in yml_str.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.chars().take_while(|c| *c == ' ').count();

        if !in_providers {
            if trimmed == "providers:" {
                in_providers = true;
                providers_indent = indent;
            }
            continue;
        }
        if indent <= providers_indent && !trimmed.starts_with('-') {
            flush_item(&mut cur_item, &cur_provider, &cur_provider_api, &mut out);
            in_providers = false;
            continue;
        }

        // Entering a new provider block (direct child of providers:)
        if let Some((_, p_indent)) = cur_provider {
            if indent <= p_indent && !trimmed.starts_with('-') {
                flush_item(&mut cur_item, &cur_provider, &cur_provider_api, &mut out);
                cur_provider = None;
                cur_provider_api.clear();
                in_models = false;
                item_indent = None;
            }
        }

        if cur_provider.is_none() {
            if let Some(key) = trimmed.strip_suffix(':') {
                let pname = unquote_scalar(key);
                if !pname.is_empty() {
                    cur_provider = Some((pname, indent));
                }
            }
            continue;
        }

        let p_indent = cur_provider.as_ref().unwrap().1;

        if in_models && indent <= models_indent && !trimmed.starts_with('-') {
            flush_item(&mut cur_item, &cur_provider, &cur_provider_api, &mut out);
            in_models = false;
            item_indent = None;
        }

        if !in_models {
            if indent > p_indent {
                if trimmed == "models:" {
                    in_models = true;
                    models_indent = indent;
                    item_indent = None;
                } else if let Some((k, v)) = trimmed.split_once(':') {
                    if k.trim() == "api" && !v.trim().is_empty() {
                        cur_provider_api = unquote_scalar(v);
                    }
                }
            }
            continue;
        }

        // Inside providers.<prov>.models:
        if let Some(rest) = trimmed.strip_prefix("- ") {
            let expected = item_indent.unwrap_or(indent);
            if indent == expected {
                item_indent = Some(indent);
                flush_item(&mut cur_item, &cur_provider, &cur_provider_api, &mut out);
                let mut buf = ItemBuf::default();
                if let Some((k, v)) = rest.split_once(':') {
                    let key = k.trim();
                    let val = unquote_scalar(v);
                    match key {
                        "id" => buf.id = val,
                        "name" => buf.name = val,
                        "kind" => buf.kind = val,
                        "api" => buf.api = val,
                        _ => {}
                    }
                }
                cur_item = Some(buf);
                continue;
            }
        }

        if let (Some(buf), Some(base_item_indent)) = (cur_item.as_mut(), item_indent) {
            // Direct fields of the list item sit at `base_item_indent + 2` (same level as after "- ")
            if indent == base_item_indent + 2 {
                if let Some((k, v)) = trimmed.split_once(':') {
                    let key = k.trim();
                    let val = unquote_scalar(v);
                    if !val.is_empty() {
                        match key {
                            "id" => buf.id = val,
                            "name" => buf.name = val,
                            "kind" => buf.kind = val,
                            "api" => buf.api = val,
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    flush_item(&mut cur_item, &cur_provider, &cur_provider_api, &mut out);
    out
}

fn fetch_omp_models() -> Vec<AgentModelOption> {
    let omp_dir = std::env::var_os("OMP_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".omp").join("agent")));
    let Some(dir) = omp_dir else {
        return Vec::new();
    };

    let mut out = Vec::new();
    // 1. Custom provider configs in models.yml / models.yaml / models.json
    for fname in ["models.yml", "models.yaml"] {
        if let Ok(raw) = fs::read_to_string(dir.join(fname)) {
            for m in parse_omp_models_yml(&raw) {
                push_unique_model(&mut out, &m.id, &m.label);
            }
        }
    }
    if let Ok(raw) = fs::read_to_string(dir.join("models.json")) {
        parse_provider_models_json(&raw, &mut out);
    }

    // 2. Authenticated built-in providers stored in agent.db -> cached models in models.db
    let agent_db_path = dir.join("agent.db");
    let models_db_path = dir.join("models.db");
    if agent_db_path.is_file() && models_db_path.is_file() {
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        if let (Ok(agent_conn), Ok(models_conn)) = (
            rusqlite::Connection::open_with_flags(&agent_db_path, flags),
            rusqlite::Connection::open_with_flags(&models_db_path, flags),
        ) {
            let mut authed_providers: Vec<String> = Vec::new();
            if let Ok(mut stmt) = agent_conn.prepare(
                "SELECT DISTINCT provider FROM auth_credentials WHERE disabled_cause IS NULL",
            ) {
                if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                    for p in rows.flatten() {
                        if !p.starts_with("mcp_oauth:") && !p.trim().is_empty() {
                            authed_providers.push(p);
                        }
                    }
                }
            }
            for prov in authed_providers {
                if let Ok(models_json) = models_conn.query_row(
                    "SELECT models FROM model_cache WHERE provider_id = ?1 ORDER BY updated_at DESC LIMIT 1",
                    [&prov],
                    |r| r.get::<_, String>(0),
                ) {
                    if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&models_json) {
                        for item in arr {
                            let kind = item.get("kind").and_then(|v| v.as_str());
                            let api = item.get("api").and_then(|v| v.as_str());
                            if is_non_chat_model(kind, api) {
                                continue;
                            }
                            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                                let full_id = format_provider_model_id(&prov, id);
                                let label = item
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(&full_id);
                                push_unique_model(&mut out, &full_id, label);
                            }
                        }
                    }
                }
            }
        }
    }

    out
}

fn parse_pi_list_models(stdout: &str) -> Vec<AgentModelOption> {
    let mut out = Vec::new();
    let mut saw_header = false;
    for line in stdout.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("---") {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if lower.starts_with("warning:")
            || lower.starts_with("no models available")
            || lower.starts_with("use /login")
            || lower.starts_with("see:")
            || lower.starts_with("error:")
            || t.contains(":\\")
            || t.contains("node_modules")
        {
            continue;
        }
        let cols: Vec<&str> = t.split_whitespace().collect();
        if cols.len() >= 2
            && cols[0].eq_ignore_ascii_case("provider")
            && cols[1].eq_ignore_ascii_case("model")
        {
            saw_header = true;
            continue;
        }
        if !saw_header {
            // Guard against prose lines when pi outputs status/help messages instead of a model table
            continue;
        }
        if cols.len() >= 2 {
            let prov = cols[0];
            let model = cols[1];
            let valid_prov = prov
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
            if valid_prov && !model.is_empty() {
                let id = format_provider_model_id(prov, model);
                push_unique_model(&mut out, &id, &id);
            }
        }
    }
    out
}

fn fetch_pi_models(exe: Option<&Path>) -> Vec<AgentModelOption> {
    let mut out = Vec::new();
    if let Some(bin) = exe {
        let args = vec!["--list-models".to_string()];
        if let Ok((true, stdout, _, _)) = run_with_timeout(bin, &args, None, None, 20) {
            for m in parse_pi_list_models(&stdout) {
                push_unique_model(&mut out, &m.id, &m.label);
            }
        }
    }
    let pi_dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".pi").join("agent")));
    if let Some(dir) = pi_dir {
        if let Ok(raw) = fs::read_to_string(dir.join("models.json")) {
            parse_provider_models_json(&raw, &mut out);
        }
    }
    out
}

pub fn detect_agent_tools(cfg: &AgentReviewConfig) -> Vec<AgentToolStatus> {
    AgentToolKind::all()
        .iter()
        .map(|&tool| {
            let custom = cfg
                .profiles
                .get(tool.as_str())
                .map(|p| p.executable_path.as_str());
            let resolved = resolve_executable(tool, custom);
            let installed = resolved.is_some();
            AgentToolStatus {
                tool,
                display_name: tool.display_name().to_string(),
                installed,
                resolved_path: resolved.map(|p| p.to_string_lossy().to_string()),
                version_hint: None,
                supports_model_list: true,
                suggested_models: Vec::new(),
            }
        })
        .collect()
}

/// Read real configured/available models directly from each agent's CLI or local configuration files.
/// Never falls back to hardcoded/built-in recommendation lists.
pub fn fetch_agent_models(
    tool: AgentToolKind,
    custom_path: Option<&str>,
) -> Result<Vec<AgentModelOption>> {
    let exe = resolve_executable(tool, custom_path);

    match tool {
        AgentToolKind::Agy => {
            let Some(exe) = exe else {
                return Ok(Vec::new());
            };
            let args_headless = vec![
                "--settings".to_string(),
                AGY_HEADLESS_SETTINGS.to_string(),
                "models".to_string(),
            ];
            let run_out = match run_with_timeout(&exe, &args_headless, None, None, 20) {
                Ok((true, stdout, _, _)) => Some(stdout),
                _ => run_with_timeout(&exe, &["models".to_string()], None, None, 20)
                    .ok()
                    .and_then(|(ok, stdout, _, _)| if ok { Some(stdout) } else { None }),
            };
            let mut out = Vec::new();
            if let Some(stdout) = run_out {
                for line in stdout.lines() {
                    let trimmed = line.trim();
                    if trimmed.is_empty() || trimmed.starts_with("Fetching") {
                        continue;
                    }
                    if let Some((id, label)) = trimmed.split_once('\t') {
                        push_unique_model(&mut out, id, label);
                    } else if !trimmed.contains(' ') {
                        push_unique_model(&mut out, trimmed, trimmed);
                    }
                }
            }
            Ok(out)
        }
        AgentToolKind::Codex => Ok(fetch_codex_models()),
        AgentToolKind::Claude => Ok(fetch_claude_models()),
        AgentToolKind::Omp => Ok(fetch_omp_models()),
        AgentToolKind::Pi => Ok(fetch_pi_models(exe.as_deref())),
    }
}

fn split_extra_args(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in raw.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ' ' | '\t' if !in_quotes => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Build tool-specific CLI arguments and optional stdin payload for a prompt + staged image attachments.
fn build_agent_invocation(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    staging_dir: &Path,
    prompt: &str,
    staged_images: &[String], // filenames inside staging_dir, e.g. ["old.png", "new.png", "pixel_diff.png"]
) -> Result<(Vec<String>, Option<String>)> {
    build_agent_invocation_with_options(tool, profile, staging_dir, prompt, staged_images, false)
}

/// Map a configured reasoning/thinking effort string to the tool's supported CLI value.
/// Empty / `"default"` / `"auto"` returns `None` so the CLI uses its own configured default.
fn normalize_effort_for_tool(tool: AgentToolKind, raw: &str) -> Option<String> {
    let eff = raw.trim().to_ascii_lowercase();
    if eff.is_empty() || eff == "default" || eff == "auto" {
        return None;
    }
    let mapped = match tool {
        AgentToolKind::Codex => match eff.as_str() {
            "off" => "none",
            other => other,
        },
        AgentToolKind::Claude => match eff.as_str() {
            "off" | "none" | "minimal" => "low",
            "ultra" | "persistent" => "max",
            other => other,
        },
        AgentToolKind::Agy => match eff.as_str() {
            "off" => "none",
            "minimal" => "low",
            "ultra" | "persistent" => "max",
            other => other,
        },
        AgentToolKind::Omp => match eff.as_str() {
            "none" => "off",
            "ultra" => "max",
            other => other,
        },
        AgentToolKind::Pi => match eff.as_str() {
            "none" => "off",
            "ultra" | "persistent" => "max",
            other => other,
        },
    };
    Some(mapped.to_string())
}

fn linked_project_role_label(role: &str) -> &'static str {
    match role.trim().to_ascii_lowercase().as_str() {
        "client_code" => "客户端代码工程",
        "engine_host" => "引擎宿主工程",
        "docs" => "规范与文档库",
        _ => "关联参考工程",
    }
}

/// Format read-only linked projects into a prompt section and return existing directories
/// that tool-based CLIs (Claude / Agy) should authorize via `--add-dir`.
/// Note: Codex in `-s read-only` mode must NOT receive `--add-dir` (which grants write access
/// in Codex) and can already read external local paths strictly read-only.
pub fn format_linked_projects_context(
    linked_projects: &[LinkedProjectConfig],
) -> (String, Vec<PathBuf>, usize) {
    let mut lines: Vec<String> = Vec::new();
    let mut extra_dirs: Vec<PathBuf> = Vec::new();
    let mut active_count = 0usize;

    for lp in linked_projects {
        if !lp.ai_readonly {
            continue;
        }
        let clean_path = lp.path.trim();
        if clean_path.is_empty() {
            continue;
        }
        let p = PathBuf::from(clean_path);
        let exists = p.is_dir();
        if exists {
            if !extra_dirs.iter().any(|d| d == &p) {
                extra_dirs.push(p.clone());
            }
            active_count += 1;
        }
        let label = if lp.name.trim().is_empty() {
            p.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(clean_path)
        } else {
            lp.name.trim()
        };
        let role_zh = linked_project_role_label(&lp.role);
        let note_part = if lp.note.trim().is_empty() {
            String::new()
        } else {
            format!(" — {}", lp.note.trim())
        };
        let status_tag = if exists { "" } else { " [⚠ 本地路径暂不可访问]" };
        lines.push(format!(
            "- **{}** [{}]：`{}`{}{}",
            label, role_zh, clean_path, status_tag, note_part
        ));
    }

    if lines.is_empty() {
        return (String::new(), Vec::new(), 0);
    }

    let mut out = String::new();
    out.push_str("\n### 关联参考工程（严格只读，严禁修改任何文件）\n");
    out.push_str(
        "以下关联工程已向你开放只读参考权限。如在核验切图命名、状态完整性（例如按钮置灰/高亮是否由代码或 Shader 处理）、资源引用路径或项目开发规范（如 `Documentation~/`、`AGENTS.md`）时有疑问，可按需只读查阅：\n",
    );
    out.push_str(&lines.join("\n"));
    out.push('\n');
    (out, extra_dirs, active_count)
}

fn build_agent_invocation_with_options(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    staging_dir: &Path,
    prompt: &str,
    staged_images: &[String],
    streaming: bool,
) -> Result<(Vec<String>, Option<String>)> {
    build_agent_invocation_full(tool, profile, staging_dir, prompt, staged_images, &[], streaming)
}

fn build_agent_invocation_full(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    staging_dir: &Path,
    prompt: &str,
    staged_images: &[String],
    extra_readonly_dirs: &[PathBuf],
    streaming: bool,
) -> Result<(Vec<String>, Option<String>)> {
    let model = profile.model.trim();
    let extras = split_extra_args(&profile.extra_args);
    let effort = normalize_effort_for_tool(tool, &profile.reasoning_effort);
    let mut args: Vec<String> = Vec::new();

    match tool {
        AgentToolKind::Omp => {
            args.push("-p".into());
            args.push("--no-session".into());
            args.push("--no-tools".into());
            args.push("--mode=text".into());
            if !model.is_empty() {
                args.push(format!("--model={}", model));
            }
            let has_thinking = extras
                .iter()
                .any(|a| a == "--thinking" || a.starts_with("--thinking="));
            if !has_thinking {
                if let Some(eff) = effort {
                    args.push(format!("--thinking={}", eff));
                }
            }
            args.extend(extras);
            // Write prompt to file inside staging dir so Chinese/multiline prompt avoids shell escaping issues
            fs::write(staging_dir.join("prompt.md"), prompt)?;
            for img in staged_images {
                args.push(format!("@{}", img));
            }
            args.push("@prompt.md".into());
            args.push("请严格按照 @prompt.md 中的要求完成审核，仅输出 JSON 结果。".into());
            Ok((args, None))
        }
        AgentToolKind::Pi => {
            args.push("-p".into());
            args.push("--no-session".into());
            args.push("--no-tools".into());
            args.push("--mode".into());
            args.push("text".into());
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let has_thinking = extras
                .iter()
                .any(|a| a == "--thinking" || a.starts_with("--thinking="));
            if !has_thinking {
                if let Some(eff) = effort {
                    args.push("--thinking".into());
                    args.push(eff);
                }
            }
            args.extend(extras);
            fs::write(staging_dir.join("prompt.md"), prompt)?;
            for img in staged_images {
                args.push(format!("@{}", img));
            }
            args.push("@prompt.md".into());
            args.push("请严格按照 @prompt.md 中的要求完成审核，仅输出 JSON 结果。".into());
            Ok((args, None))
        }
        AgentToolKind::Codex => {
            let has_approval_cfg = extras.iter().any(|a| a.contains("approval_policy"));
            let has_mcp_cfg = extras.iter().any(|a| a.contains("mcp_servers"));
            let has_effort_cfg = extras.iter().any(|a| a.contains("model_reasoning_effort"));
            args.push("exec".into());
            if !has_approval_cfg {
                args.push("-c".into());
                args.push("approval_policy=\"never\"".into());
            }
            if !has_mcp_cfg {
                args.push("-c".into());
                args.push("mcp_servers={}".into());
            }
            if !has_effort_cfg {
                if let Some(eff) = effort {
                    args.push("-c".into());
                    args.push(format!("model_reasoning_effort=\"{}\"", eff));
                }
            }
            args.push("--skip-git-repo-check".into());
            args.push("--ephemeral".into());
            args.push("--color".into());
            args.push("never".into());
            if streaming {
                args.push("--json".into());
            }
            args.push("-s".into());
            args.push("read-only".into());
            if !model.is_empty() {
                args.push("-m".into());
                args.push(model.to_string());
            }
            for img in staged_images {
                args.push("-i".into());
                args.push(staging_dir.join(img).to_string_lossy().to_string());
            }
            args.extend(extras);
            args.push("--".into());
            args.push("-".into()); // Read prompt from UTF-8 stdin without `-i` swallowing `-`
            Ok((args, Some(prompt.to_string())))
        }
        AgentToolKind::Claude => {
            args.push("-p".into());
            args.push("--no-session-persistence".into());
            args.push("--output-format".into());
            if streaming {
                args.push("stream-json".into());
                args.push("--verbose".into());
                args.push("--include-partial-messages".into());
            } else {
                args.push("text".into());
            }
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let has_effort = extras
                .iter()
                .any(|a| a == "--effort" || a.starts_with("--effort="));
            if !has_effort {
                if let Some(eff) = effort {
                    args.push("--effort".into());
                    args.push(eff);
                }
            }
            if !staged_images.is_empty() || !extra_readonly_dirs.is_empty() {
                if !staged_images.is_empty() {
                    args.push("--add-dir".into());
                    args.push(staging_dir.to_string_lossy().to_string());
                }
                for dir in extra_readonly_dirs {
                    args.push("--add-dir".into());
                    args.push(dir.to_string_lossy().to_string());
                }
                args.push("--allowed-tools".into());
                args.push(if extra_readonly_dirs.is_empty() {
                    "Read".into()
                } else {
                    "Read,Glob,Grep".into()
                });
            } else {
                args.push("--tools".into());
                args.push("".into());
            }
            args.extend(extras);
            Ok((args, Some(prompt.to_string())))
        }
        AgentToolKind::Agy => {
            // In `agy.exe`, `-p` / `--print` takes the prompt as its flag value (not stdin).
            // Windows CreateProcess caps command lines at ~32K chars, so stage long prompts or
            // multimodal review briefs into `staging_dir/prompt.md` and pass a compact `-p` pointer.
            let has_custom_settings = extras
                .iter()
                .any(|a| a == "--settings" || a.starts_with("--settings="));
            if !has_custom_settings {
                args.push("--settings".into());
                args.push(AGY_HEADLESS_SETTINGS.into());
            }
            args.push("--output-format".into());
            args.push(if streaming { "stream-json" } else { "text" }.into());
            args.push("--disable-slash-commands".into());
            args.push("--dangerously-skip-permissions".into());
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let has_effort = extras
                .iter()
                .any(|a| a == "--effort" || a.starts_with("--effort="));
            if !has_effort {
                if let Some(eff) = effort {
                    args.push("--effort".into());
                    args.push(eff);
                }
            }
            let use_prompt_file =
                prompt.len() > 2000 || !staged_images.is_empty() || !extra_readonly_dirs.is_empty();
            if use_prompt_file {
                let prompt_file = staging_dir.join("prompt.md");
                fs::write(&prompt_file, prompt)?;
                args.push("--add-dir".into());
                args.push(staging_dir.to_string_lossy().to_string());
                for dir in extra_readonly_dirs {
                    args.push("--add-dir".into());
                    args.push(dir.to_string_lossy().to_string());
                }
                args.extend(extras);
                args.push("-p".into());
                args.push(format!(
                    "请先使用读文件工具完整阅读 {} 中的审核任务说明与图片路径（不要修改任何文件），严格按照其中要求完成审阅，最终只输出规定的 JSON 结果。",
                    prompt_file.display()
                ));
            } else {
                args.extend(extras);
                args.push("-p".into());
                args.push(prompt.to_string());
            }
            Ok((args, None))
        }
    }
}

/// Whether the given CLI supports autonomous read-only workspace directory exploration
/// (browsing subdirectories and viewing images on its own in a single unified session).
pub fn tool_supports_workspace_mode(tool: AgentToolKind) -> bool {
    matches!(
        tool,
        AgentToolKind::Codex | AgentToolKind::Claude | AgentToolKind::Agy
    )
}

/// Build CLI invocation for autonomous workspace directory review.
/// Writes `REVIEW_BRIEF.md` inside `workspace_dir` so the agent can always inspect the complete
/// inventory on disk, and configures read-only directory access without `-i` attachment caps.
#[cfg(test)]
fn build_workspace_agent_invocation(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    workspace_dir: &Path,
    brief_markdown: &str,
    streaming: bool,
) -> Result<(Vec<String>, Option<String>)> {
    build_workspace_agent_invocation_with_dirs(
        tool,
        profile,
        workspace_dir,
        brief_markdown,
        &[],
        streaming,
    )
}

fn build_workspace_agent_invocation_with_dirs(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    workspace_dir: &Path,
    brief_markdown: &str,
    extra_readonly_dirs: &[PathBuf],
    streaming: bool,
) -> Result<(Vec<String>, Option<String>)> {
    let model = profile.model.trim();
    let extras = split_extra_args(&profile.extra_args);
    let effort = normalize_effort_for_tool(tool, &profile.reasoning_effort);
    let mut args: Vec<String> = Vec::new();

    let brief_file = workspace_dir.join("REVIEW_BRIEF.md");
    fs::write(&brief_file, brief_markdown)?;

    let compact_pointer = format!(
        "当前工作区已完整挂载本次待审核目录（目录结构与真实项目一致）及配套参考/标注基准图，完整审核清单与输出规范已写入工作区根目录下的 `REVIEW_BRIEF.md`（路径：{}）。\n请先完整阅读 `REVIEW_BRIEF.md`，然后像代码 Agent 一样自主浏览工作区目录、先查看各模块的基准图（效果图/标注图/示意图），再对照逐一核查待审切图（只读操作，不要修改任何文件），最终只输出符合 `REVIEW_BRIEF.md` 规范的单个完整 JSON 对象。",
        brief_file.display()
    );
    let inline_stdin = if brief_markdown.len() <= 48_000 {
        brief_markdown.to_string()
    } else {
        compact_pointer.clone()
    };

    match tool {
        AgentToolKind::Codex => {
            let has_approval_cfg = extras.iter().any(|a| a.contains("approval_policy"));
            let has_mcp_cfg = extras.iter().any(|a| a.contains("mcp_servers"));
            let has_effort_cfg = extras.iter().any(|a| a.contains("model_reasoning_effort"));
            args.push("exec".into());
            if !has_approval_cfg {
                args.push("-c".into());
                args.push("approval_policy=\"never\"".into());
            }
            if !has_mcp_cfg {
                args.push("-c".into());
                args.push("mcp_servers={}".into());
            }
            if !has_effort_cfg {
                if let Some(eff) = effort {
                    args.push("-c".into());
                    args.push(format!("model_reasoning_effort=\"{}\"", eff));
                }
            }
            args.push("--skip-git-repo-check".into());
            args.push("--ephemeral".into());
            args.push("--color".into());
            args.push("never".into());
            if streaming {
                args.push("--json".into());
            }
            args.push("-s".into());
            args.push("read-only".into());
            args.push("-C".into());
            args.push(workspace_dir.to_string_lossy().to_string());
            if !model.is_empty() {
                args.push("-m".into());
                args.push(model.to_string());
            }
            args.extend(extras);
            args.push("--".into());
            args.push("-".into());
            Ok((args, Some(inline_stdin)))
        }
        AgentToolKind::Claude => {
            args.push("-p".into());
            args.push("--no-session-persistence".into());
            args.push("--output-format".into());
            if streaming {
                args.push("stream-json".into());
                args.push("--verbose".into());
                args.push("--include-partial-messages".into());
            } else {
                args.push("text".into());
            }
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let has_effort = extras
                .iter()
                .any(|a| a == "--effort" || a.starts_with("--effort="));
            if !has_effort {
                if let Some(eff) = effort {
                    args.push("--effort".into());
                    args.push(eff);
                }
            }
            args.push("--add-dir".into());
            args.push(workspace_dir.to_string_lossy().to_string());
            for dir in extra_readonly_dirs {
                args.push("--add-dir".into());
                args.push(dir.to_string_lossy().to_string());
            }
            args.push("--allowed-tools".into());
            args.push("Read,Glob,Grep".into());
            args.extend(extras);
            Ok((args, Some(inline_stdin)))
        }
        AgentToolKind::Agy => {
            let has_custom_settings = extras
                .iter()
                .any(|a| a == "--settings" || a.starts_with("--settings="));
            if !has_custom_settings {
                args.push("--settings".into());
                args.push(AGY_HEADLESS_SETTINGS.into());
            }
            args.push("--output-format".into());
            args.push(if streaming { "stream-json" } else { "text" }.into());
            args.push("--disable-slash-commands".into());
            args.push("--dangerously-skip-permissions".into());
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let has_effort = extras
                .iter()
                .any(|a| a == "--effort" || a.starts_with("--effort="));
            if !has_effort {
                if let Some(eff) = effort {
                    args.push("--effort".into());
                    args.push(eff);
                }
            }
            args.push("--add-dir".into());
            args.push(workspace_dir.to_string_lossy().to_string());
            for dir in extra_readonly_dirs {
                args.push("--add-dir".into());
                args.push(dir.to_string_lossy().to_string());
            }
            args.extend(extras);
            args.push("-p".into());
            args.push(compact_pointer);
            Ok((args, None))
        }
        AgentToolKind::Omp | AgentToolKind::Pi => Err(VaultError::Internal(format!(
            "{} 运行于无工具附件模式，不支持工作区自主探索，请切换为按模块分批模式或选用 Codex / Claude / Agy",
            tool.display_name()
        ))),
    }
}

/// Quick connectivity & auth smoke test for the selected Agent + model.
pub fn test_agent_connection(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    timeout_secs: u64,
) -> AgentTestResult {
    let model_label = if profile.model.trim().is_empty() {
        "(默认模型)".to_string()
    } else {
        profile.model.trim().to_string()
    };

    let Some(exe) = resolve_executable(tool, Some(&profile.executable_path)) else {
        return AgentTestResult {
            ok: false,
            tool: tool.as_str().to_string(),
            model: model_label,
            duration_ms: 0,
            output: String::new(),
            error: Some(format!(
                "未找到 {} 可执行文件，请检查 PATH 或手动指定路径",
                tool.display_name()
            )),
        };
    };

    let staging = std::env::temp_dir().join(format!("artvault-ping-{}", uuid::Uuid::new_v4()));
    let _ = fs::create_dir_all(&staging);
    let ping_prompt = "Reply with exactly: ARTVAULT_OK";

    let res = match build_agent_invocation(tool, profile, &staging, ping_prompt, &[]) {
        Ok((args, stdin)) => {
            match run_with_timeout(&exe, &args, Some(&staging), stdin.as_deref(), timeout_secs.min(60)) {
                Ok((ok, stdout, stderr, ms)) => {
                    let combined = stdout.trim().to_string();
                    AgentTestResult {
                        ok,
                        tool: tool.as_str().to_string(),
                        model: model_label,
                        duration_ms: ms,
                        output: combined.chars().take(400).collect(),
                        error: if ok {
                            None
                        } else {
                            Some(
                                if !stderr.trim().is_empty() {
                                    stderr.trim().chars().take(400).collect()
                                } else {
                                    stdout.trim().chars().take(400).collect()
                                },
                            )
                        },
                    }
                }
                Err(e) => AgentTestResult {
                    ok: false,
                    tool: tool.as_str().to_string(),
                    model: model_label,
                    duration_ms: 0,
                    output: String::new(),
                    error: Some(e.to_string()),
                },
            }
        }
        Err(e) => AgentTestResult {
            ok: false,
            tool: tool.as_str().to_string(),
            model: model_label,
            duration_ms: 0,
            output: String::new(),
            error: Some(e.to_string()),
        },
    };

    let _ = fs::remove_dir_all(&staging);
    res
}

#[derive(Debug, Deserialize)]
struct ParsedAgentJson {
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    risk: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    findings: Vec<String>,
    #[serde(default)]
    suggested_note: String,
}

/// Robustly extract structured review JSON from an Agent's stdout (handles fenced ```json``` blocks,
/// surrounding prose, or gracefully degrades to raw text if the model replied in plain prose).
pub fn parse_agent_review_output(raw: &str) -> (AgentVerdict, AgentRiskLevel, String, Vec<String>, String) {
    let trimmed = raw.trim();

    // 1. Try fenced ```json ... ``` blocks first
    let mut candidates: Vec<&str> = Vec::new();
    let mut search = trimmed;
    while let Some(start) = search.find("```") {
        let rest = &search[start + 3..];
        let body = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        if let Some(end) = body.find("```") {
            candidates.push(body[..end].trim());
            search = &body[end + 3..];
        } else {
            break;
        }
    }

    // 2. Also try outermost { ... } slice in the full response
    if let (Some(first_brace), Some(last_brace)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last_brace > first_brace {
            candidates.push(&trimmed[first_brace..=last_brace]);
        }
    }

    // Try last candidate first (models sometimes show reasoning before final JSON)
    for cand in candidates.into_iter().rev() {
        if let Ok(parsed) = serde_json::from_str::<ParsedAgentJson>(cand) {
            let verdict = AgentVerdict::from_str(&parsed.verdict);
            let risk = if parsed.risk.trim().is_empty() {
                if verdict == AgentVerdict::Approve {
                    AgentRiskLevel::Low
                } else {
                    AgentRiskLevel::Medium
                }
            } else {
                AgentRiskLevel::from_str(&parsed.risk)
            };
            let summary = if parsed.summary.trim().is_empty() {
                "已完成审核".to_string()
            } else {
                parsed.summary.trim().to_string()
            };
            return (
                verdict,
                risk,
                summary,
                parsed.findings,
                parsed.suggested_note.trim().to_string(),
            );
        }
    }

    // Fallback: preserve model's prose as summary so user never loses insights
    let fallback_summary: String = trimmed
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(220)
        .collect();

    (
        AgentVerdict::NeedsReview,
        AgentRiskLevel::Medium,
        if fallback_summary.is_empty() {
            "Agent 返回为空，请检查模型配置或重试".into()
        } else {
            fallback_summary
        },
        Vec::new(),
        String::new(),
    )
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ParsedAgentAnnotation {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub w: f64,
    #[serde(default)]
    pub h: f64,
    #[serde(default)]
    pub comment: String,
}

#[derive(Debug, Clone, Default)]
pub struct ParsedAgentExtras {
    pub annotations: Vec<ParsedAgentAnnotation>,
    pub resolved_annotation_ids: Vec<i64>,
    pub suggested_tags: Vec<String>,
}

fn format_annotations_context(
    existing: &[AssetAnnotation],
    current_fingerprint: &str,
) -> String {
    let unresolved_hist: Vec<&AssetAnnotation> = existing
        .iter()
        .filter(|a| a.content_fingerprint != current_fingerprint && !a.resolved)
        .collect();
    let current_anns: Vec<&AssetAnnotation> = existing
        .iter()
        .filter(|a| a.content_fingerprint == current_fingerprint)
        .collect();

    let mut out = String::new();
    if !unresolved_hist.is_empty() {
        out.push_str("- 【历史未结返修批注 — 请重点逐条核验新版是否已修复；若视觉确认已修好，请将其 id 填入 resolved_annotation_ids】：\n");
        for a in unresolved_hist {
            let loc = if a.kind == "rect" && a.w > 0.005 && a.h > 0.005 {
                format!(
                    "区域 x={:.2},y={:.2},w={:.2},h={:.2}",
                    a.x, a.y, a.w, a.h
                )
            } else {
                format!("坐标 x={:.2},y={:.2}", a.x, a.y)
            };
            out.push_str(&format!(
                "  * [id={}] #{} ({}, 来源:{}): {}\n",
                a.id, a.seq_no, loc, a.author, a.comment
            ));
        }
    }
    if !current_anns.is_empty() {
        out.push_str("- 【当前版本已有画布批注（请勿重复标注同一问题）】：\n");
        for a in current_anns {
            out.push_str(&format!(
                "  * [id={}] #{}{} ({}): {}\n",
                a.id,
                a.seq_no,
                if a.resolved { " 已修" } else { "" },
                a.author,
                a.comment
            ));
        }
    }
    out
}

/// Persist AI-suggested canvas annotations, resolved historical IDs, and semantic tags cleanly.
pub fn apply_agent_annotations_and_tags(
    engine: &VaultEngine,
    project_id: &str,
    rel_path: &str,
    content_fingerprint: &str,
    author: &str,
    existing: &[AssetAnnotation],
    extras: &ParsedAgentExtras,
) {
    // 1. Resolve historical annotations belonging strictly to this asset
    if !extras.resolved_annotation_ids.is_empty() {
        let valid_hist_ids: std::collections::HashSet<i64> = existing
            .iter()
            .filter(|a| a.content_fingerprint != content_fingerprint && !a.resolved)
            .map(|a| a.id)
            .collect();
        for &id in &extras.resolved_annotation_ids {
            if valid_hist_ids.contains(&id) {
                let _ = engine.update_annotation(id, None, Some(true));
            }
        }
    }

    // 2. Insert new AI canvas pins/rects (deduplicated against existing comments on this fingerprint)
    if !extras.annotations.is_empty() {
        let mut seen_comments: std::collections::HashSet<String> = existing
            .iter()
            .filter(|a| a.content_fingerprint == content_fingerprint)
            .map(|a| a.comment.trim().to_lowercase())
            .collect();
        for ann in extras.annotations.iter().take(6) {
            let comment = ann.comment.trim();
            if comment.is_empty() {
                continue;
            }
            if !seen_comments.insert(comment.to_lowercase()) {
                continue;
            }
            let kind = if ann.kind.eq_ignore_ascii_case("rect") && ann.w > 0.005 && ann.h > 0.005 {
                "rect"
            } else {
                "pin"
            };
            let _ = engine.add_annotation(&CreateAnnotationRequest {
                project_id: project_id.to_string(),
                rel_path: rel_path.to_string(),
                content_fingerprint: content_fingerprint.to_string(),
                kind: kind.to_string(),
                x: ann.x.clamp(0.0, 1.0),
                y: ann.y.clamp(0.0, 1.0),
                w: ann.w.clamp(0.0, 1.0),
                h: ann.h.clamp(0.0, 1.0),
                comment: comment.to_string(),
                author: author.to_string(),
            });
        }
    }

    // 3. Persist AI-suggested semantic tags
    if !extras.suggested_tags.is_empty() {
        let single_path = vec![rel_path.to_string()];
        for tag in extras.suggested_tags.iter().take(5) {
            let _ = engine.batch_add_asset_tag(project_id, &single_path, tag, "ai");
        }
    }
}

fn build_review_prompt(
    project_name: &str,
    item: &DiffItem,
    existing_annotations: &[AssetAnnotation],
    tool: AgentToolKind,
    staging_dir: &Path,
    staged_images: &[String],
    pixel_diff_pct: Option<f64>,
    base_prompt: &str,
    custom_prompt: &str,
) -> String {
    let mut p = String::new();
    let effective_base = if base_prompt.trim().is_empty() {
        crate::models::DEFAULT_BASE_REVIEW_PROMPT
    } else {
        base_prompt.trim()
    };
    p.push_str(effective_base);
    p.push_str("\n\n### 本次资源变更上下文\n");
    p.push_str(&format!("- 项目：{}\n", project_name));
    p.push_str(&format!("- 相对路径：{}\n", item.rel_path));
    if let Some(op) = &item.old_path {
        p.push_str(&format!("- 原路径（重命名/移动）：{}\n", op));
    }
    p.push_str(&format!("- 变更类型：{}\n", item.change_type.as_str()));
    p.push_str(&format!("- 资源类型：{} ({})\n", item.asset_kind.as_str(), item.mime_type));

    let old_dim = item
        .old_meta
        .as_ref()
        .and_then(|m| m.image.as_ref())
        .map(|i| format!("{}×{}", i.width, i.height));
    let new_dim = item
        .new_meta
        .as_ref()
        .and_then(|m| m.image.as_ref())
        .map(|i| format!("{}×{}", i.width, i.height));
    if old_dim.is_some() || new_dim.is_some() {
        p.push_str(&format!(
            "- 分辨率：{} -> {}{}\n",
            old_dim.as_deref().unwrap_or("无"),
            new_dim.as_deref().unwrap_or("无"),
            if item.dimension_changed {
                " [⚠ 尺寸发生变化，需关注 UI 锚点与九宫格布局影响]"
            } else {
                ""
            }
        ));
    }
    if let Some(pct) = pixel_diff_pct {
        p.push_str(&format!("- 逐像素差异占比：{:.2}%\n", pct));
    }
    p.push_str(&format!(
        "- 文件体积：{} B -> {} B\n",
        item.old_size.map(|s| s.to_string()).unwrap_or_else(|| "-".into()),
        item.new_size.map(|s| s.to_string()).unwrap_or_else(|| "-".into())
    ));

    if let (Some(op), Some(np)) = (
        item.old_meta.as_ref().and_then(|m| m.psd.as_ref()),
        item.new_meta.as_ref().and_then(|m| m.psd.as_ref()),
    ) {
        p.push_str(&format!(
            "- PSD 图层数：{} -> {}\n",
            op.layer_count, np.layer_count
        ));
    } else if let Some(np) = item.new_meta.as_ref().and_then(|m| m.psd.as_ref()) {
        p.push_str(&format!(
            "- PSD 信息：{} {}-bit，{} 图层\n",
            np.color_mode, np.depth, np.layer_count
        ));
    }

    if !item.lint_warnings.is_empty() {
        p.push_str("- 自动体检告警：\n");
        for w in &item.lint_warnings {
            p.push_str(&format!("  * [{}] {}\n", w.code, w.message));
        }
    } else {
        p.push_str("- 自动体检：全部通过\n");
    }

    if !item.human_note.is_empty() {
        p.push_str(&format!("- 人工备注：{}\n", item.human_note));
    }
    if let Some(prev_sync) = &item.last_consumer_note {
        p.push_str(&format!("- 历史 Unity 同步路径参考：{}\n", prev_sync));
    }
    let ann_ctx = format_annotations_context(existing_annotations, &item.content_fingerprint);
    if !ann_ctx.is_empty() {
        p.push_str(&ann_ctx);
    }

    if !staged_images.is_empty() {
        p.push_str("\n### 附带视觉审阅图片\n");
        let need_tool_read = matches!(tool, AgentToolKind::Claude | AgentToolKind::Agy);
        if need_tool_read {
            p.push_str("请使用你的文件读取工具查看以下本地图片进行视觉比对（不要修改任何文件）：\n");
            for img in staged_images {
                p.push_str(&format!("- {} (完整路径: {})\n", img, staging_dir.join(img).display()));
            }
        } else {
            p.push_str("图片已随消息附上：");
            p.push_str(&staged_images.join(", "));
            p.push_str("（old.png 为旧版，new.png 为新版，pixel_diff.png 为洋红高亮像素差异图）。\n");
        }
    }

    if !custom_prompt.trim().is_empty() {
        p.push_str("\n### 团队自定义审核规范\n");
        p.push_str(custom_prompt.trim());
        p.push('\n');
    }

    p.push_str(
        r#"
### 输出格式要求（系统解析用，请严格遵守）
请只返回一个合法的 JSON 对象（可用 ```json ``` 包裹），字段如下：
{
  "verdict": "approve" | "needs_review" | "ignore",
  "risk": "low" | "medium" | "high",
  "summary": "一句简明中文结论（描述具体改了什么及是否可安全放行）",
  "findings": ["发现点1（视觉变化/尺寸风险/规范建议）", "发现点2"],
  "suggested_note": "可选：建议留给后续 Unity 同步 Agent 的注意事项，无则为空字符串",
  "annotations": [
    {"kind": "pin" | "rect", "x": 0.85, "y": 0.15, "w": 0.12, "h": 0.12, "comment": "可选：仅当图上有明确局部缺陷时填写（归一化 0~1 坐标，无缺陷留空数组 []）"}
  ],
  "resolved_annotation_ids": [],
  "suggested_tags": []
}
"#,
    );
    p
}

/// Stage renderable PNGs (old/new/pixel_diff) into a temp directory for multimodal Agent review.
fn stage_images_for_item(
    engine: &VaultEngine,
    item: &DiffItem,
    staging_dir: &Path,
) -> (Vec<String>, Option<f64>) {
    let vault_root = engine.vault_root();
    let mut staged = Vec::new();
    let mut pixel_pct = None;

    let copy_visual = |sha_opt: Option<&str>, preview_opt: Option<&str>, rel: &str, dest_name: &str| -> Option<String> {
        // 1. Prefer rendered preview (e.g., PSD — `.jpg` or `.png`)
        if let Some(pk) = preview_opt {
            if let Some(p) = existing_preview_path(vault_root, pk) {
                let final_name = if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                    dest_name.replacen(".png", ".jpg", 1)
                } else {
                    dest_name.to_string()
                };
                if fs::copy(&p, staging_dir.join(&final_name)).is_ok() {
                    return Some(final_name);
                }
            }
        }
        // 2. Otherwise decode raster/SVG image from CAS and save normalized PNG
        if item.asset_kind == crate::models::AssetKind::Image {
            if let Some(sha) = sha_opt {
                let bp = blob_path(vault_root, sha);
                if bp.exists() {
                    if let Ok((img, _)) = crate::handler::ImageHandler::decode_to_rgba(rel, &bp) {
                        let resized = if img.width() > 1536 || img.height() > 1536 {
                            img.resize(1536, 1536, image::imageops::FilterType::Triangle)
                        } else {
                            img
                        };
                        if resized
                            .save_with_format(staging_dir.join(dest_name), image::ImageFormat::Png)
                            .is_ok()
                        {
                            return Some(dest_name.to_string());
                        }
                    }
                }
            }
        }
        None
    };

    if let Some(f) = copy_visual(
        item.old_sha256.as_deref(),
        item.old_preview_key.as_deref(),
        item.old_path.as_deref().unwrap_or(&item.rel_path),
        "old.png",
    ) {
        staged.push(f);
    }
    if let Some(f) = copy_visual(
        item.new_sha256.as_deref(),
        item.new_preview_key.as_deref(),
        &item.rel_path,
        "new.png",
    ) {
        staged.push(f);
    }

    // Generate pixel_diff.png when both old & new exist and item was modified
    if item.change_type == ChangeType::Modified {
        if let (Some(old_sha), Some(new_sha)) = (item.old_sha256.as_deref(), item.new_sha256.as_deref()) {
            if let Ok(pd) = engine.compute_pixel_diff_by_sha(
                item.old_path.as_deref().unwrap_or(&item.rel_path),
                old_sha,
                &item.rel_path,
                new_sha,
                2,
            ) {
                pixel_pct = Some(pd.changed_pct);
                if let Ok(bytes) = base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    &pd.png_base64,
                ) {
                    if fs::write(staging_dir.join("pixel_diff.png"), bytes).is_ok() {
                        staged.push("pixel_diff.png".to_string());
                    }
                }
            }
        }
    }

    (staged, pixel_pct)
}

/// Run an AI Agent review on a single `DiffItem`, persist the result in SQLite,
/// and optionally apply status transitions according to `cfg.apply_mode`.
pub fn run_agent_review_for_item(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    item: &DiffItem,
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
) -> Result<AgentReviewRecord> {
    run_agent_review_for_item_with_stream(
        engine,
        project_id,
        project_name,
        item,
        cfg,
        override_tool,
        override_model,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn run_agent_review_for_item_with_stream(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    item: &DiffItem,
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Result<AgentReviewRecord> {
    let tool = override_tool.unwrap_or(cfg.active_tool);
    let mut profile = cfg
        .profiles
        .get(tool.as_str())
        .cloned()
        .unwrap_or_default();
    if let Some(m) = override_model {
        if !m.trim().is_empty() {
            profile.model = m.trim().to_string();
        }
    }

    let exe = resolve_executable(tool, Some(&profile.executable_path)).ok_or_else(|| {
        VaultError::NotFound(format!(
            "未找到 {} 可执行程序，请先在「全局设置 → Agent 审核」中检查安装状态或配置路径",
            tool.display_name()
        ))
    })?;

    let staging = std::env::temp_dir().join(format!("artvault-review-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging)?;

    let (staged_images, pixel_pct) = if cfg.attach_images {
        stage_images_for_item(engine, item, &staging)
    } else {
        (Vec::new(), None)
    };

    let existing_annotations = engine
        .list_annotations(project_id, &item.rel_path)
        .unwrap_or_default();

    let mut prompt = build_review_prompt(
        project_name,
        item,
        &existing_annotations,
        tool,
        &staging,
        &staged_images,
        pixel_pct,
        &cfg.base_prompt,
        &cfg.custom_prompt,
    );
    let linked_projects = engine
        .get_project(project_id)
        .ok()
        .map(|p| p.config.linked_projects)
        .unwrap_or_default();
    let (linked_section, extra_readonly_dirs, _) =
        format_linked_projects_context(&linked_projects);
    if !linked_section.is_empty() {
        prompt.push_str(&linked_section);
    }

    let use_stream = on_stream.is_some();
    let (args, stdin_payload) = build_agent_invocation_full(
        tool,
        &profile,
        &staging,
        &prompt,
        &staged_images,
        &extra_readonly_dirs,
        use_stream,
    )?;

    if let Some(cb) = on_stream {
        cb(make_stream_event(
            "status",
            format!(
                "启动 {} 审核单条资产：{}（附带 {} 张视觉图片）",
                tool.display_name(),
                item.rel_path,
                staged_images.len()
            ),
            None,
            None,
        ));
    }

    let run_res = run_with_timeout_streaming(
        &exe,
        &args,
        Some(&staging),
        stdin_payload.as_deref(),
        cfg.timeout_secs.max(15),
        if use_stream {
            stream_mode_for_tool(tool)
        } else {
            CliStreamMode::PlainText
        },
        cancel,
        on_stream,
    );
    let _ = fs::remove_dir_all(&staging);

    let (ok, stdout, stderr, duration_ms, _exec_log) = run_res?;
    if !ok && stdout.trim().is_empty() {
        return Err(VaultError::Internal(format!(
            "{} 执行失败: {}",
            tool.display_name(),
            stderr.trim().chars().take(500).collect::<String>()
        )));
    }

    let raw_output = if stdout.trim().is_empty() {
        stderr.clone()
    } else {
        stdout.clone()
    };

    let (verdict, risk, summary, findings, suggested_note) = parse_agent_review_output(&raw_output);
    let extras = extract_agent_extras(&raw_output);
    apply_agent_annotations_and_tags(
        engine,
        project_id,
        &item.rel_path,
        &item.content_fingerprint,
        &format!("agent:{}", tool.as_str()),
        &existing_annotations,
        &extras,
    );

    let applied_status = match cfg.apply_mode {
        AgentApplyMode::SuggestOnly => None,
        AgentApplyMode::AutoApproveSafe => {
            if verdict == AgentVerdict::Approve && risk == AgentRiskLevel::Low {
                Some(ReviewStatus::Approved)
            } else {
                None
            }
        }
        AgentApplyMode::AutoApplyAll => match verdict {
            AgentVerdict::Approve => Some(ReviewStatus::Approved),
            AgentVerdict::Ignore => Some(ReviewStatus::Ignored),
            AgentVerdict::NeedsReview => None,
        },
    };

    let model_used = if profile.model.trim().is_empty() {
        "default".to_string()
    } else {
        profile.model.trim().to_string()
    };

    if let Some(new_st) = applied_status {
        let note_to_write = if !suggested_note.is_empty() {
            Some(format!("[AI:{}/{}] {}", tool.as_str(), model_used, suggested_note))
        } else {
            Some(format!("[AI:{}/{}] {}", tool.as_str(), model_used, summary))
        };
        engine.update_review(&ReviewUpdateRequest {
            project_id: project_id.to_string(),
            rel_path: item.rel_path.clone(),
            content_fingerprint: item.content_fingerprint.clone(),
            status: Some(new_st),
            human_note: if item.human_note.is_empty() {
                note_to_write
            } else {
                None
            },
            consumer_note: None,
            actor: format!("agent:{}", tool.as_str()),
        })?;
    }

    engine.record_agent_review(
        project_id,
        &item.rel_path,
        &item.content_fingerprint,
        tool.as_str(),
        &model_used,
        verdict,
        risk,
        &summary,
        &findings,
        &suggested_note,
        &raw_output,
        applied_status,
        duration_ms,
    )
}

/// Extract optional `annotations`, `resolved_annotation_ids`, and `suggested_tags` from single-item Agent JSON.
pub fn extract_agent_extras(raw: &str) -> ParsedAgentExtras {
    let trimmed = raw.trim();
    let mut candidates: Vec<&str> = Vec::new();
    let mut search = trimmed;
    while let Some(start) = search.find("```") {
        let rest = &search[start + 3..];
        let body = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        if let Some(end) = body.find("```") {
            candidates.push(body[..end].trim());
            search = &body[end + 3..];
        } else {
            break;
        }
    }
    if let (Some(first_brace), Some(last_brace)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last_brace > first_brace {
            candidates.push(&trimmed[first_brace..=last_brace]);
        }
    }
    for cand in candidates.into_iter().rev() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(cand) {
            let mut extras = ParsedAgentExtras::default();
            if let Some(arr) = v.get("annotations").and_then(|x| x.as_array()) {
                for el in arr {
                    if let Ok(ann) = serde_json::from_value::<ParsedAgentAnnotation>(el.clone()) {
                        if !ann.comment.trim().is_empty() {
                            extras.annotations.push(ann);
                        }
                    }
                }
            }
            if let Some(arr) = v.get("resolved_annotation_ids").and_then(|x| x.as_array()) {
                for el in arr {
                    if let Some(id) = el.as_i64() {
                        extras.resolved_annotation_ids.push(id);
                    }
                }
            }
            if let Some(arr) = v.get("suggested_tags").and_then(|x| x.as_array()) {
                for el in arr {
                    if let Some(s) = el.as_str() {
                        let t = s.trim().to_string();
                        if !t.is_empty() {
                            extras.suggested_tags.push(t);
                        }
                    }
                }
            }
            return extras;
        }
    }
    ParsedAgentExtras::default()
}

fn extract_batch_item_extras(raw: &str) -> std::collections::HashMap<String, ParsedAgentExtras> {
    let mut map = std::collections::HashMap::new();
    let trimmed = raw.trim();
    let Some(first_brace) = trimmed.find('{') else {
        return map;
    };
    let Some(last_brace) = trimmed.rfind('}') else {
        return map;
    };
    if last_brace <= first_brace {
        return map;
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&trimmed[first_brace..=last_brace])
    else {
        return map;
    };
    let Some(items) = v.get("items").and_then(|x| x.as_array()) else {
        return map;
    };
    for it in items {
        let Some(rel) = it.get("rel_path").and_then(|x| x.as_str()) else {
            continue;
        };
        let norm_rel = rel.trim().replace('\\', "/");
        let mut extras = ParsedAgentExtras::default();
        if let Some(arr) = it.get("annotations").and_then(|x| x.as_array()) {
            for el in arr {
                if let Ok(ann) = serde_json::from_value::<ParsedAgentAnnotation>(el.clone()) {
                    if !ann.comment.trim().is_empty() {
                        extras.annotations.push(ann);
                    }
                }
            }
        }
        if let Some(arr) = it.get("resolved_annotation_ids").and_then(|x| x.as_array()) {
            for el in arr {
                if let Some(id) = el.as_i64() {
                    extras.resolved_annotation_ids.push(id);
                }
            }
        }
        if let Some(arr) = it.get("suggested_tags").and_then(|x| x.as_array()) {
            for el in arr {
                if let Some(s) = el.as_str() {
                    let t = s.trim().to_string();
                    if !t.is_empty() {
                        extras.suggested_tags.push(t);
                    }
                }
            }
        }
        if !extras.annotations.is_empty()
            || !extras.resolved_annotation_ids.is_empty()
            || !extras.suggested_tags.is_empty()
        {
            map.insert(norm_rel, extras);
        }
    }
    map
}

#[derive(Debug, Deserialize)]
struct ParsedBatchItemJson {
    #[serde(default)]
    rel_path: String,
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    risk: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    findings: Vec<String>,
    #[serde(default)]
    suggested_note: String,
}

#[derive(Debug, Deserialize)]
struct ParsedBatchEnvelope {
    #[serde(default)]
    batch_summary: String,
    #[serde(default)]
    items: Vec<ParsedBatchItemJson>,
}

/// Extract per-file structured review results from a multi-item batch Agent JSON response.
pub fn parse_agent_batch_output(
    raw: &str,
) -> Option<(String, Vec<(String, AgentVerdict, AgentRiskLevel, String, Vec<String>, String)>)> {
    let trimmed = raw.trim();
    let mut candidates: Vec<&str> = Vec::new();
    let mut search = trimmed;
    while let Some(start) = search.find("```") {
        let rest = &search[start + 3..];
        let body = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        if let Some(end) = body.find("```") {
            candidates.push(body[..end].trim());
            search = &body[end + 3..];
        } else {
            break;
        }
    }
    if let (Some(first_brace), Some(last_brace)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last_brace > first_brace {
            candidates.push(&trimmed[first_brace..=last_brace]);
        }
    }
    if let (Some(first_br), Some(last_br)) = (trimmed.find('['), trimmed.rfind(']')) {
        if last_br > first_br {
            candidates.push(&trimmed[first_br..=last_br]);
        }
    }

    // Prefer full envelope `{ batch_summary, items }` over bare `[...]` arrays
    for cand in candidates.iter().rev() {
        if let Ok(env) = serde_json::from_str::<ParsedBatchEnvelope>(cand) {
            if !env.items.is_empty() {
                let mapped = env
                    .items
                    .into_iter()
                    .map(|it| {
                        let v = AgentVerdict::from_str(&it.verdict);
                        let r = if it.risk.trim().is_empty() {
                            if v == AgentVerdict::Approve {
                                AgentRiskLevel::Low
                            } else {
                                AgentRiskLevel::Medium
                            }
                        } else {
                            AgentRiskLevel::from_str(&it.risk)
                        };
                        let sum = if it.summary.trim().is_empty() {
                            "已完成批次审核".to_string()
                        } else {
                            it.summary.trim().to_string()
                        };
                        (
                            it.rel_path.trim().replace('\\', "/"),
                            v,
                            r,
                            sum,
                            it.findings,
                            it.suggested_note.trim().to_string(),
                        )
                    })
                    .collect();
                return Some((env.batch_summary.trim().to_string(), mapped));
            }
        }
    }

    for cand in candidates.iter().rev() {
        if let Ok(list) = serde_json::from_str::<Vec<ParsedBatchItemJson>>(cand) {
            if !list.is_empty() {
                let mapped = list
                    .into_iter()
                    .map(|it| {
                        let v = AgentVerdict::from_str(&it.verdict);
                        let r = if it.risk.trim().is_empty() {
                            if v == AgentVerdict::Approve {
                                AgentRiskLevel::Low
                            } else {
                                AgentRiskLevel::Medium
                            }
                        } else {
                            AgentRiskLevel::from_str(&it.risk)
                        };
                        let sum = if it.summary.trim().is_empty() {
                            "已完成批次审核".to_string()
                        } else {
                            it.summary.trim().to_string()
                        };
                        (
                            it.rel_path.trim().replace('\\', "/"),
                            v,
                            r,
                            sum,
                            it.findings,
                            it.suggested_note.trim().to_string(),
                        )
                    })
                    .collect();
                return Some((String::new(), mapped));
            }
        }
    }
    None
}

fn rel_dir_of(rel_path: &str) -> &str {
    rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

fn filename_of(rel_path: &str) -> &str {
    rel_path.rsplit('/').next().unwrap_or(rel_path)
}

fn file_stem_lower(rel_path: &str) -> String {
    let fname = filename_of(rel_path);
    let stem = fname.rsplit_once('.').map(|(s, _)| s).unwrap_or(fname);
    stem.trim().to_lowercase()
}

/// Identify design reference / mockup / spec images by filename
/// (e.g. `效果图`, `标注`, `示意图`, `说明`, `规范`, `参考`, `设计稿`, `mockup`, `spec`).
pub fn is_reference_asset(rel_path: &str) -> bool {
    let fname = filename_of(rel_path).to_lowercase();
    const CN_KEYWORDS: &[&str] = &[
        "效果图",
        "标注",
        "示意图",
        "说明",
        "规范",
        "参考",
        "设计稿",
        "标准图",
        "总览",
        "全图",
        "合图",
        "预览图",
    ];
    if CN_KEYWORDS.iter().any(|k| fname.contains(k)) {
        return true;
    }

    let stem = file_stem_lower(rel_path);
    let tokens: Vec<&str> = stem
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    const STRONG_EN_TOKENS: &[&str] = &[
        "mockup",
        "mockups",
        "wireframe",
        "spec",
        "specs",
        "overview",
        "reference",
    ];
    if tokens.iter().any(|t| STRONG_EN_TOKENS.contains(t)) {
        return true;
    }

    // Softer English tokens (`layout`, `preview`, `ref`) only count when the asset
    // does not look like a regular UI slice widget (e.g. `btn_preview.png`, `icon_ref.png`).
    const SOFT_EN_TOKENS: &[&str] = &["layout", "preview", "ref"];
    const UI_WIDGET_TOKENS: &[&str] = &[
        "btn", "button", "icon", "ic", "tab", "frame", "bar", "slot", "slider", "toggle",
        "check", "badge", "tag", "title", "text", "label", "img", "bg", "item",
    ];
    if tokens.iter().any(|t| SOFT_EN_TOKENS.contains(t))
        && !tokens.iter().any(|t| UI_WIDGET_TOKENS.contains(t))
    {
        return true;
    }

    false
}

/// Richer entry-level reference/spec image detector combining:
/// 1. Filename keyword rules (`is_reference_asset`)
/// 2. Paired base-mockup detection (e.g. `角色-好感度提升.png` next to `角色-好感度提升标注.png`,
///    or `抽卡-确认弹窗.png` next to `抽卡-确认弹窗-标注.png`)
/// 3. Full-screen Chinese design sheet heuristic (e.g. `1080×2400` `抽卡-新角色获得.png`)
pub fn is_reference_entry(entry: &RevisionEntry, same_dir_siblings: &[&RevisionEntry]) -> bool {
    if !matches!(
        entry.asset_kind,
        crate::models::AssetKind::Image | crate::models::AssetKind::Psd
    ) {
        return false;
    }
    if is_reference_asset(&entry.rel_path) {
        return true;
    }

    // Rule 2: Paired clean mockup sitting beside `<stem>标注` / `<stem>-标注` / `<stem>效果图` / `<stem>说明`
    let entry_dir = rel_dir_of(&entry.rel_path);
    let stem = file_stem_lower(&entry.rel_path);
    if stem.chars().count() >= 2 {
        const PAIR_SUFFIXES: &[&str] = &[
            "标注",
            "效果图",
            "示意图",
            "说明",
            "规范",
            "spec",
            "annotated",
            "markup",
        ];
        for sib in same_dir_siblings {
            if sib.rel_path == entry.rel_path
                || rel_dir_of(&sib.rel_path) != entry_dir
                || !matches!(
                    sib.asset_kind,
                    crate::models::AssetKind::Image | crate::models::AssetKind::Psd
                )
            {
                continue;
            }
            let sib_stem = file_stem_lower(&sib.rel_path);
            if let Some(rest) = sib_stem.strip_prefix(&stem) {
                let trimmed = rest.trim_start_matches(['-', '_', ' ', '（', '(', '【']);
                if !trimmed.is_empty()
                    && PAIR_SUFFIXES.iter().any(|suf| trimmed.starts_with(suf))
                {
                    return true;
                }
            }
        }
    }

    // Rule 3: Full-screen non-ASCII design sheet (e.g. 1080x2400 Chinese mockup without "效果图" suffix)
    if let Some(im) = &entry.meta.image {
        let is_fullscreen_sheet =
            (im.width >= 1000 && im.height >= 1800) || (im.width >= 1800 && im.height >= 1000);
        if is_fullscreen_sheet {
            let fname = filename_of(&entry.rel_path);
            let has_non_ascii = fname.chars().any(|c| !c.is_ascii());
            let lower = fname.to_lowercase();
            const EXCLUDE_FULLSCREEN: &[&str] = &[
                "背景",
                "底图",
                "底板",
                "立绘",
                "原画",
                "特效",
                "临时",
                "遮罩",
                "蒙版",
                "贴图",
                "bg",
                "background",
                "temp",
                "spine",
                "cg",
                "mask",
                "effect",
                "fx",
            ];
            if has_non_ascii && !EXCLUDE_FULLSCREEN.iter().any(|k| lower.contains(k)) {
                return true;
            }
        }
    }

    false
}

/// Priority score for ordering reference images (lower = higher priority: 标注 > 效果图 > 示意图 > 说明 > other).
fn reference_priority_rank(rel_path: &str) -> u8 {
    let lower = filename_of(rel_path).to_lowercase();
    if lower.contains("标注") || lower.contains("spec") || lower.contains("annotated") {
        0
    } else if lower.contains("效果图") || lower.contains("mockup") {
        1
    } else if lower.contains("示意图") || lower.contains("wireframe") || lower.contains("总览") {
        2
    } else if lower.contains("说明") || lower.contains("规范") {
        3
    } else {
        4
    }
}

fn strip_ref_suffixes_for_match(raw: &str) -> String {
    let mut s = raw.to_lowercase();
    for kw in ["效果图", "示意图", "标注", "设计稿", "标准图", "预览图", "规范", "参考"] {
        s = s.replace(kw, "");
    }
    s.trim_matches(['-', '_', ' ', '（', '）', '(', ')', '【', '】'])
        .to_string()
}

fn split_folder_tokens(folder_name: &str) -> Vec<String> {
    folder_name
        .split(|c: char| matches!(c, '-' | '_' | ' ' | '/' | '（' | '）' | '(' | ')' | '【' | '】' | '、' | ','))
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

fn cjk_overlap_matches(token: &str, candidate: &str) -> bool {
    let tok_chars: Vec<char> = token.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if tok_chars.len() < 3 {
        return false;
    }
    let shared = tok_chars.iter().filter(|&&c| candidate.contains(c)).count();
    let needed = ((tok_chars.len() * 3) + 3) / 4; // >= 75% character overlap, min 3 chars
    shared >= 3 && shared >= needed
}

/// Determine whether a reference image sitting in the parent directory matches a child folder name.
/// Handles patterns such as:
/// - `抽卡-主界面` <-> `抽卡-主界面-效果图.png`, `抽卡-主界面-标注.png`
/// - `抽卡-获得新角色` <-> `抽卡-新角色获得.png` (reordered CJK overlap)
/// - `抽卡-卡池说明  抽奖记录` <-> `抽卡-奖池说明.png`, `抽卡-抽卡记录.png`
fn parent_ref_matches_folder(
    ref_rel_path: &str,
    folder_name: &str,
    common_parent_prefix: Option<&str>,
) -> bool {
    let ref_stem = file_stem_lower(ref_rel_path);
    let mut ref_core = strip_ref_suffixes_for_match(&ref_stem);
    if let Some(pref) = common_parent_prefix {
        if let Some(rest) = ref_core.strip_prefix(pref) {
            let trimmed = rest.trim_start_matches(['-', '_', ' ']);
            if !trimmed.is_empty() {
                ref_core = trimmed.to_string();
            }
        }
    }

    let raw_tokens = split_folder_tokens(folder_name);
    if raw_tokens.is_empty() {
        return false;
    }

    // If the folder has multiple tokens and starts with a prefix shared across sibling parent refs
    // (e.g. `抽卡` in `抽卡-主界面`), match against the more specific tokens so we don't match every `抽卡-*` file.
    let specific_tokens: Vec<&str> = if raw_tokens.len() > 1 {
        if let Some(pref) = common_parent_prefix {
            let pref_clean = pref.trim_end_matches(['-', '_', ' ']);
            let filtered: Vec<&str> = raw_tokens
                .iter()
                .map(|s| s.as_str())
                .filter(|&t| t != pref_clean)
                .collect();
            if filtered.is_empty() {
                raw_tokens.iter().map(|s| s.as_str()).collect()
            } else {
                filtered
            }
        } else {
            raw_tokens.iter().map(|s| s.as_str()).collect()
        }
    } else {
        raw_tokens.iter().map(|s| s.as_str()).collect()
    };

    for tok in specific_tokens {
        if tok.chars().count() < 2 {
            continue;
        }
        if ref_core.contains(tok) || ref_stem.contains(tok) {
            return true;
        }
        // Check against each segment of `ref_core` AND full `ref_core` for CJK reorder / near-synonym overlap
        if cjk_overlap_matches(tok, &ref_core) {
            return true;
        }
        for seg in split_folder_tokens(&ref_core) {
            if cjk_overlap_matches(tok, &seg) {
                return true;
            }
        }
    }
    false
}

fn detect_common_prefix_token(parent_refs: &[&RevisionEntry]) -> Option<String> {
    if parent_refs.len() < 2 {
        return None;
    }
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for e in parent_refs {
        let stem = file_stem_lower(&e.rel_path);
        if let Some((first, _)) = stem.split_once(['-', '_', ' ']) {
            if first.chars().count() >= 2 {
                *counts.entry(first.to_string()).or_insert(0) += 1;
            }
        }
    }
    let threshold = (parent_refs.len() + 1) / 2;
    counts
        .into_iter()
        .filter(|(_, c)| *c >= threshold && *c >= 2)
        .max_by_key(|(_, c)| *c)
        .map(|(k, _)| k)
}

#[derive(Debug, Clone)]
pub struct CollectedDirectoryReferences<'a> {
    /// Deduplicated, priority-sorted reference/spec/annotation entries for this directory review.
    pub refs: Vec<&'a RevisionEntry>,
    /// Relative paths inside `refs` that were inherited from outside `dir_entries` (e.g. parent dir).
    pub inherited_parent_paths: Vec<String>,
}

/// Collect reference/spec/annotation images for a directory review:
/// - If `explicit_ref_paths` is `Some(list)`, resolves those exact entries (even if empty).
/// - Otherwise auto-detects in-directory reference images (keywords, paired mockups, full-screen sheets)
///   AND inherits matching reference sheets from the immediate parent directory (e.g. `gacha/抽卡-主界面/`
///   automatically inherits `gacha/抽卡-主界面-效果图.png` and `gacha/抽卡-主界面-标注.png`).
pub fn collect_directory_references<'a>(
    norm_dir: &str,
    dir_entries: &[&'a RevisionEntry],
    all_revision_entries: &'a [RevisionEntry],
    explicit_ref_paths: Option<&[String]>,
) -> CollectedDirectoryReferences<'a> {
    let dir_path_set: std::collections::HashSet<&str> =
        dir_entries.iter().map(|e| e.rel_path.as_str()).collect();

    if let Some(explicit) = explicit_ref_paths {
        let mut seen = std::collections::HashSet::new();
        let mut refs = Vec::new();
        let mut inherited = Vec::new();
        let by_path: std::collections::HashMap<&str, &'a RevisionEntry> = all_revision_entries
            .iter()
            .map(|e| (e.rel_path.as_str(), e))
            .collect();
        for raw in explicit {
            let norm = raw.trim().replace('\\', "/");
            if norm.is_empty() || !seen.insert(norm.clone()) {
                continue;
            }
            if let Some(&entry) = by_path.get(norm.as_str()) {
                if !dir_path_set.contains(entry.rel_path.as_str()) {
                    inherited.push(entry.rel_path.clone());
                }
                refs.push(entry);
            }
        }
        return CollectedDirectoryReferences {
            refs,
            inherited_parent_paths: inherited,
        };
    }

    // 1. Group dir_entries by exact parent dir so paired-mockup detection compares true siblings
    let mut by_dir: std::collections::HashMap<&str, Vec<&'a RevisionEntry>> =
        std::collections::HashMap::new();
    for &e in dir_entries {
        by_dir.entry(rel_dir_of(&e.rel_path)).or_default().push(e);
    }

    let mut refs: Vec<&'a RevisionEntry> = Vec::new();
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for &e in dir_entries {
        let siblings = by_dir
            .get(rel_dir_of(&e.rel_path))
            .map(|v| v.as_slice())
            .unwrap_or(&[]);
        if is_reference_entry(e, siblings) && seen.insert(e.rel_path.as_str()) {
            refs.push(e);
        }
    }

    // 2. Parent-directory reference inheritance (critical for layouts like `gacha/抽卡-主界面/`
    //    where all spec sheets live in `gacha/` while slices live in child subdirs)
    let mut inherited_parent_paths: Vec<String> = Vec::new();
    if !norm_dir.is_empty() {
        let (parent_dir, leaf_name) = match norm_dir.rsplit_once('/') {
            Some((p, l)) => (p, l),
            None => ("", norm_dir),
        };
        let parent_direct: Vec<&'a RevisionEntry> = all_revision_entries
            .iter()
            .filter(|e| {
                rel_dir_of(&e.rel_path) == parent_dir && !dir_path_set.contains(e.rel_path.as_str())
            })
            .collect();
        let parent_refs: Vec<&'a RevisionEntry> = parent_direct
            .iter()
            .copied()
            .filter(|e| is_reference_entry(e, &parent_direct))
            .collect();

        if !parent_refs.is_empty() {
            let common_prefix = detect_common_prefix_token(&parent_refs);
            let mut matched_parent: Vec<&'a RevisionEntry> = parent_refs
                .iter()
                .copied()
                .filter(|e| {
                    parent_ref_matches_folder(&e.rel_path, leaf_name, common_prefix.as_deref())
                })
                .collect();

            // If this directory has NO in-dir refs and token matching found nothing,
            // inherit all parent refs only when parent has a small, focused set (<= 6).
            if matched_parent.is_empty() && refs.is_empty() && parent_refs.len() <= 6 {
                matched_parent = parent_refs;
            }

            for e in matched_parent {
                if seen.insert(e.rel_path.as_str()) {
                    inherited_parent_paths.push(e.rel_path.clone());
                    refs.push(e);
                }
            }
        }
    }

    refs.sort_by(|a, b| {
        reference_priority_rank(&a.rel_path)
            .cmp(&reference_priority_rank(&b.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });

    CollectedDirectoryReferences {
        refs,
        inherited_parent_paths,
    }
}

/// Given a subfolder path (e.g. `UI/和风/gacha/抽卡-主界面` or `UI/和风/character-all/skin`) and the
/// full set of collected directory references, return only the references relevant to that subfolder
/// (its own direct refs + ancestor refs whose filename matches that subfolder).
pub fn match_references_for_subfolder<'a>(
    sub_dir: &str,
    all_refs: &[&'a RevisionEntry],
) -> Vec<&'a RevisionEntry> {
    let mut own: Vec<&'a RevisionEntry> = Vec::new();
    let mut ancestor_refs: Vec<&'a RevisionEntry> = Vec::new();

    for &r in all_refs {
        let r_dir = rel_dir_of(&r.rel_path);
        if r_dir == sub_dir {
            own.push(r);
        } else if !sub_dir.is_empty()
            && (r_dir.is_empty() || sub_dir.starts_with(&format!("{}/", r_dir)))
        {
            ancestor_refs.push(r);
        }
    }

    if !ancestor_refs.is_empty() {
        let leaf = sub_dir.rsplit('/').next().unwrap_or(sub_dir);
        let common_prefix = detect_common_prefix_token(&ancestor_refs);
        let matched: Vec<&'a RevisionEntry> = ancestor_refs
            .iter()
            .copied()
            .filter(|r| parent_ref_matches_folder(&r.rel_path, leaf, common_prefix.as_deref()))
            .collect();
        if !matched.is_empty() {
            own.extend(matched);
        } else if own.is_empty() && ancestor_refs.len() <= 6 {
            own.extend(ancestor_refs);
        }
    }

    own.sort_by(|a, b| {
        reference_priority_rank(&a.rel_path)
            .cmp(&reference_priority_rank(&b.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    own
}

/// Module-isolated chunk grouping for Chunked directory review:
/// never mixes slices from different subdirectories into the same chunk, so every chunk
/// is cleanly anchored to its own module's reference/annotation sheets.
pub fn group_paths_by_module_chunks(paths: &[String], chunk_size: usize) -> Vec<Vec<String>> {
    if paths.is_empty() {
        return Vec::new();
    }
    let mut by_dir: std::collections::BTreeMap<String, Vec<String>> =
        std::collections::BTreeMap::new();
    for p in paths {
        by_dir
            .entry(rel_dir_of(p).to_string())
            .or_default()
            .push(p.clone());
    }
    let mut chunks = Vec::new();
    for (_dir, mut group) in by_dir {
        group.sort();
        if chunk_size == 0 || group.len() <= chunk_size {
            chunks.push(group);
        } else {
            for slice in group.chunks(chunk_size) {
                chunks.push(slice.to_vec());
            }
        }
    }
    chunks
}

/// Group paths into review batches:
/// - `chunk_size == 0` or `paths.len() <= chunk_size`: keep everything together in ONE unified batch
///   so cross-directory shared assets (e.g. `General/` + `growth/`) are reviewed with full context!
/// - `chunk_size == 1`: single-file review.
/// - `paths.len() > chunk_size`: cluster by parent directory and pack into chunks up to `chunk_size`.
pub fn group_paths_into_chunks(paths: &[String], chunk_size: usize) -> Vec<Vec<String>> {
    if paths.is_empty() {
        return Vec::new();
    }
    if chunk_size == 0 || (chunk_size > 1 && paths.len() <= chunk_size) {
        let mut sorted = paths.to_vec();
        sorted.sort();
        return vec![sorted];
    }
    if chunk_size == 1 {
        return paths.iter().map(|p| vec![p.clone()]).collect();
    }
    let cap = chunk_size;
    let mut by_dir: std::collections::BTreeMap<String, Vec<String>> =
        std::collections::BTreeMap::new();
    for p in paths {
        let dir = p
            .rsplit_once('/')
            .map(|(d, _)| d.to_string())
            .unwrap_or_default();
        by_dir.entry(dir).or_default().push(p.clone());
    }

    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut carry: Vec<String> = Vec::new();

    for (_dir, mut group) in by_dir {
        group.sort();
        if group.len() >= cap {
            for slice in group.chunks(cap) {
                chunks.push(slice.to_vec());
            }
        } else {
            if carry.len() + group.len() > cap && !carry.is_empty() {
                chunks.push(std::mem::take(&mut carry));
            }
            carry.extend(group);
        }
    }
    if !carry.is_empty() {
        chunks.push(carry);
    }
    chunks
}

fn copy_visual_for_staging(
    engine: &VaultEngine,
    item: &DiffItem,
    sha_opt: Option<&str>,
    preview_opt: Option<&str>,
    rel: &str,
    staging_dir: &Path,
    dest_name: &str,
    max_edge: u32,
) -> Option<String> {
    let vault_root = engine.vault_root();
    if let Some(pk) = preview_opt {
        if let Some(p) = existing_preview_path(vault_root, pk) {
            let final_name = if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                dest_name.replacen(".png", ".jpg", 1)
            } else {
                dest_name.to_string()
            };
            if fs::copy(&p, staging_dir.join(&final_name)).is_ok() {
                return Some(final_name);
            }
        }
    }
    if item.asset_kind == crate::models::AssetKind::Image {
        if let Some(sha) = sha_opt {
            let bp = blob_path(vault_root, sha);
            if bp.exists() {
                if let Ok((img, _)) = crate::handler::ImageHandler::decode_to_rgba(rel, &bp) {
                    let resized = if img.width() > max_edge || img.height() > max_edge {
                        img.resize(max_edge, max_edge, image::imageops::FilterType::Triangle)
                    } else {
                        img
                    };
                    if resized
                        .save_with_format(staging_dir.join(dest_name), image::ImageFormat::Png)
                        .is_ok()
                    {
                        return Some(dest_name.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Collect cached PP-OCRv5 text extractions for reference/annotation images when enabled & ready.
/// Silently skips (and returns empty) if OCR is disabled or PP-OCRv5 model weights are not installed yet.
fn collect_reference_ocr_results(
    engine: &VaultEngine,
    ref_entries: &[&RevisionEntry],
    cfg: &AgentReviewConfig,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Vec<(String, crate::models::OcrImageResult)> {
    if !cfg.ocr.enabled || ref_entries.is_empty() || !crate::ocr::is_ocr_ready(&cfg.ocr) {
        return Vec::new();
    }

    if let Some(cb) = on_stream {
        cb(make_stream_event(
            "status",
            format!(
                "正在对 {} 张参考/标注基准图运行 PP-OCRv5 ({}) 原图文字识别...",
                ref_entries.len(),
                cfg.ocr.variant.as_str()
            ),
            None,
            None,
        ));
    }

    let mut out = Vec::new();
    let mut cache_hits = 0usize;
    let mut total_lines = 0usize;
    for &entry in ref_entries {
        if let Ok(res) = crate::ocr::ocr_revision_entry_cached(engine, entry, &cfg.ocr, false) {
            if res.from_cache {
                cache_hits += 1;
            }
            total_lines += res.lines.len();
            out.push((entry.rel_path.clone(), res));
        }
    }

    if let Some(cb) = on_stream {
        if !out.is_empty() {
            cb(make_stream_event(
                "status",
                format!(
                    "PP-OCRv5 标注图识别完成：{} 张基准图共提取 {} 条文字（缓存命中 {} 张）",
                    out.len(),
                    total_lines,
                    cache_hits
                ),
                None,
                None,
            ));
        }
    }

    out
}

fn format_reference_ocr_section(
    ocr_entries: &[(String, crate::models::OcrImageResult)],
    max_lines_per_image: usize,
    workspace_file_hint: bool,
) -> String {
    let non_empty: Vec<&(String, crate::models::OcrImageResult)> = ocr_entries
        .iter()
        .filter(|(_, r)| !r.lines.is_empty())
        .collect();
    if non_empty.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    out.push_str("\n### 【★ 标注图 / 基准图 PP-OCRv5 原图精确文字清单】\n");
    out.push_str(
        "> 以下文字由本地 PP-OCRv5 直接对高分辨率原图提取（含归一化 `[x,y,w,h]` 坐标与置信度），**字面与数值精度高于缩略图目测**；请结合视觉看图中的箭头/线框指向，优先以此清单核对切图尺寸、字号、色值、间距与命名规格。",
    );
    if workspace_file_hint {
        out.push_str("完整无截断像素坐标表已同步写入工作区根目录 `OCR_REFERENCES.md`。\n\n");
    } else {
        out.push_str("\n\n");
    }
    for (rel_path, res) in non_empty {
        out.push_str(&crate::ocr::format_ocr_for_agent_prompt(
            rel_path,
            res,
            max_lines_per_image,
        ));
    }
    out
}

/// Run one combined multi-asset Agent review for a unified batch / chunk of DiffItems.
/// Automatically anchors directory reference/mockup/spec images and injects a lightweight text
/// inventory of existing shared/common assets from `all_revision_entries` to avoid false-positive
/// "missing slice" reports on shared UI buttons/panels.
/// Returns `(batch_summary, per_item_results)`.
pub fn run_agent_review_for_chunk(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    items: &[&DiffItem],
    all_revision_entries: &[RevisionEntry],
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
) -> Result<(String, Vec<(String, std::result::Result<AgentReviewRecord, String>)>)> {
    run_agent_review_for_chunk_with_stream(
        engine,
        project_id,
        project_name,
        items,
        all_revision_entries,
        cfg,
        override_tool,
        override_model,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn run_agent_review_for_chunk_with_stream(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    items: &[&DiffItem],
    all_revision_entries: &[RevisionEntry],
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Result<(String, Vec<(String, std::result::Result<AgentReviewRecord, String>)>)> {
    if items.len() <= 1 {
        if let Some(&single) = items.first() {
            let res = run_agent_review_for_item_with_stream(
                engine,
                project_id,
                project_name,
                single,
                cfg,
                override_tool,
                override_model,
                cancel,
                on_stream,
            )
            .map_err(|e| e.to_string());
            return Ok((String::new(), vec![(single.rel_path.clone(), res)]));
        }
        return Ok((String::new(), Vec::new()));
    }

    let tool = override_tool.unwrap_or(cfg.active_tool);
    let mut profile = cfg
        .profiles
        .get(tool.as_str())
        .cloned()
        .unwrap_or_default();
    if let Some(m) = override_model {
        if !m.trim().is_empty() {
            profile.model = m.trim().to_string();
        }
    }

    let exe = resolve_executable(tool, Some(&profile.executable_path)).ok_or_else(|| {
        VaultError::NotFound(format!(
            "未找到 {} 可执行程序，请先在「全局设置 → Agent 审核」中检查安装状态或配置路径",
            tool.display_name()
        ))
    })?;

    let staging = std::env::temp_dir().join(format!("artvault-batch-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging)?;

    let mut all_staged_images: Vec<String> = Vec::new();
    let mut item_blocks = String::new();
    let need_tool_read = matches!(tool, AgentToolKind::Claude | AgentToolKind::Agy);
    let mut ref_files_in_batch: Vec<String> = Vec::new();
    let batch_path_set: std::collections::HashSet<&str> =
        items.iter().map(|i| i.rel_path.as_str()).collect();
    let batch_dirs: std::collections::BTreeSet<String> = items
        .iter()
        .map(|i| {
            i.rel_path
                .rsplit_once('/')
                .map(|(d, _)| d.to_string())
                .unwrap_or_default()
        })
        .collect();

    // Organize items visually by directory so cross-directory batches (e.g. General/ + growth/) stay crystal clear
    let mut by_dir: std::collections::BTreeMap<String, Vec<(usize, &DiffItem)>> =
        std::collections::BTreeMap::new();
    for (idx, item) in items.iter().enumerate() {
        let dir = item
            .rel_path
            .rsplit_once('/')
            .map(|(d, _)| d.to_string())
            .unwrap_or_else(|| "(根目录)".into());
        by_dir.entry(dir).or_default().push((idx + 1, *item));
    }

    for (dir_name, dir_items) in &by_dir {
        item_blocks.push_str(&format!("\n### 目录：`{}`（{} 项）\n", dir_name, dir_items.len()));
        for (num, item) in dir_items {
            let is_ref = is_reference_asset(&item.rel_path);
            if is_ref {
                ref_files_in_batch.push(item.rel_path.clone());
            }
            item_blocks.push_str(&format!(
                "\n#### [{:02}] `{}`{}\n",
                num,
                item.rel_path,
                if is_ref { " 【★ 参考/标注基准图】" } else { "" }
            ));
            if let Some(op) = &item.old_path {
                item_blocks.push_str(&format!("- 原路径：{}\n", op));
            }
            item_blocks.push_str(&format!(
                "- 变更类型：{} | 资源类型：{} | 体积：{} B -> {} B\n",
                item.change_type.as_str(),
                item.asset_kind.as_str(),
                item.old_size.map(|s| s.to_string()).unwrap_or_else(|| "-".into()),
                item.new_size.map(|s| s.to_string()).unwrap_or_else(|| "-".into()),
            ));

            let old_dim = item
                .old_meta
                .as_ref()
                .and_then(|m| m.image.as_ref())
                .map(|i| format!("{}×{}", i.width, i.height));
            let new_dim = item
                .new_meta
                .as_ref()
                .and_then(|m| m.image.as_ref())
                .map(|i| format!("{}×{}", i.width, i.height));
            if old_dim.is_some() || new_dim.is_some() {
                item_blocks.push_str(&format!(
                    "- 分辨率：{} -> {}{}\n",
                    old_dim.as_deref().unwrap_or("无"),
                    new_dim.as_deref().unwrap_or("无"),
                    if item.dimension_changed { " [⚠尺寸变化]" } else { "" }
                ));
            }
            if !item.lint_warnings.is_empty() {
                let ws: Vec<String> = item
                    .lint_warnings
                    .iter()
                    .map(|w| format!("[{}]{}", w.code, w.message))
                    .collect();
                item_blocks.push_str(&format!("- 体检告警：{}\n", ws.join("; ")));
            }
            if !item.human_note.is_empty() {
                item_blocks.push_str(&format!("- 人工备注：{}\n", item.human_note));
            }
            let existing_anns = engine
                .list_annotations(project_id, &item.rel_path)
                .unwrap_or_default();
            let ann_ctx = format_annotations_context(&existing_anns, &item.content_fingerprint);
            if !ann_ctx.is_empty() {
                item_blocks.push_str(&ann_ctx);
            }

            if cfg.attach_images {
                let mut local_imgs = Vec::new();
                // Keep reference/spec images slightly sharper (up to 1600px) so annotations/numbers remain readable
                let edge_cap = if is_ref { 1600 } else { 1024 };
                if item.change_type == ChangeType::Modified || item.change_type == ChangeType::Deleted {
                    let name = format!("{:02}_old.png", num);
                    if let Some(f) = copy_visual_for_staging(
                        engine,
                        item,
                        item.old_sha256.as_deref(),
                        item.old_preview_key.as_deref(),
                        item.old_path.as_deref().unwrap_or(&item.rel_path),
                        &staging,
                        &name,
                        edge_cap,
                    ) {
                        local_imgs.push(f.clone());
                        all_staged_images.push(f);
                    }
                }
                if item.change_type != ChangeType::Deleted {
                    let name = format!("{:02}_new.png", num);
                    if let Some(f) = copy_visual_for_staging(
                        engine,
                        item,
                        item.new_sha256.as_deref(),
                        item.new_preview_key.as_deref(),
                        &item.rel_path,
                        &staging,
                        &name,
                        edge_cap,
                    ) {
                        local_imgs.push(f.clone());
                        all_staged_images.push(f);
                    }
                }
                if !local_imgs.is_empty() {
                    if need_tool_read {
                        let fulls: Vec<String> = local_imgs
                            .iter()
                            .map(|f| staging.join(f).to_string_lossy().to_string())
                            .collect();
                        item_blocks.push_str(&format!("- 审阅图片（只读查看）：{}\n", fulls.join(" , ")));
                    } else {
                        item_blocks.push_str(&format!("- 附带图片：{}\n", local_imgs.join(", ")));
                    }
                }
            }
        }
    }

    // If a large directory was split, automatically attach its reference/spec images from all_revision_entries as shared context
    let mut extra_ref_block = String::new();
    let mut ref_entries_for_ocr: Vec<&RevisionEntry> = Vec::new();
    for entry in all_revision_entries {
        if batch_path_set.contains(entry.rel_path.as_str()) && is_reference_asset(&entry.rel_path) {
            ref_entries_for_ocr.push(entry);
        }
    }
    if cfg.attach_images {
        let mut ref_idx = 0usize;
        for entry in all_revision_entries {
            if batch_path_set.contains(entry.rel_path.as_str()) {
                continue;
            }
            let ed = entry
                .rel_path
                .rsplit_once('/')
                .map(|(d, _)| d.to_string())
                .unwrap_or_default();
            if batch_dirs.contains(&ed) && is_reference_asset(&entry.rel_path) {
                ref_entries_for_ocr.push(entry);
                ref_idx += 1;
                let mut dest = format!("ref_{:02}.png", ref_idx);
                let vault_root = engine.vault_root();
                let copied = if let Some(pk) = &entry.preview_key {
                    if let Some(p) = existing_preview_path(vault_root, pk) {
                        if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                            dest = format!("ref_{:02}.jpg", ref_idx);
                        }
                        fs::copy(&p, staging.join(&dest)).is_ok()
                    } else {
                        false
                    }
                } else if entry.asset_kind == crate::models::AssetKind::Image {
                    let bp = blob_path(vault_root, &entry.sha256);
                    bp.exists()
                        && crate::handler::ImageHandler::decode_to_rgba(&entry.rel_path, &bp)
                            .map(|(img, _)| {
                                let r = if img.width() > 1600 || img.height() > 1600 {
                                    img.resize(1600, 1600, image::imageops::FilterType::Triangle)
                                } else {
                                    img
                                };
                                r.save_with_format(staging.join(&dest), image::ImageFormat::Png)
                                    .is_ok()
                            })
                            .unwrap_or(false)
                } else {
                    false
                };
                if copied {
                    all_staged_images.push(dest.clone());
                    if need_tool_read {
                        extra_ref_block.push_str(&format!(
                            "- `{}` (只读参考图: {})\n",
                            entry.rel_path,
                            staging.join(&dest).display()
                        ));
                    } else {
                        extra_ref_block.push_str(&format!("- `{}` (附带参考图: {})\n", entry.rel_path, dest));
                    }
                }
            }
        }
    }

    // Build lightweight text inventory of existing shared/common assets in the snapshot (avoids false "missing slice" alerts)
    let shared_glob_set = compile_globs(&cfg.shared_asset_globs);
    let mut shared_lines: Vec<String> = Vec::new();
    for entry in all_revision_entries {
        if batch_path_set.contains(entry.rel_path.as_str()) {
            continue;
        }
        if shared_glob_set.is_match(&entry.rel_path) {
            let dim = entry
                .meta
                .image
                .as_ref()
                .map(|i| format!(" ({}×{})", i.width, i.height))
                .unwrap_or_default();
            shared_lines.push(format!("- `{}`{}", entry.rel_path, dim));
            if shared_lines.len() >= 150 {
                break;
            }
        }
    }

    let effective_base = if cfg.base_prompt.trim().is_empty() {
        crate::models::DEFAULT_BASE_REVIEW_PROMPT
    } else {
        cfg.base_prompt.trim()
    };

    let mut prompt = String::new();
    prompt.push_str(effective_base);
    prompt.push_str(&format!(
        "\n\n### 联合批次审核任务（项目：{}，本批共 {} 项，涉及 {} 个目录）\n",
        project_name,
        items.len(),
        by_dir.len()
    ));
    prompt.push_str(
        "请把本批资源作为一个有关联的整体来联合审核：\n\
         1. **参考图/标注图验收**：若本批或同目录包含【参考/标注基准图】（如效果图、标注图、说明图），请先看参考图，再对照检查同组切图是否存在漏切、尺寸与标注不符、风格不一致；参考/标注图本身不需要进 Unity，通常应判 `ignore`（并注明为设计参考图）。\n\
         2. **跨目录与成套关联**：检查成套序列切图（如 lv1~lv4 等级框）、配对元件（如 track+fill、bg+icon）、文件名拼写与命名规范一致性，以及跨目录公共资源与业务界面之间的配合（注意：美术交付的 `temporary` 文件视为正式可用资源，无需因临时命名报错；不要纠结 `open`/`close` 等箭头或开关的动作/状态命名口径）。\n\
         3. **避免误报公共复用件**：若效果图里出现的通用按钮/底板/角色立绘已在下方「仓库已有公共资源清单」中存在，属于正常复用，请勿误报漏切。\n",
    );
    if need_tool_read && !all_staged_images.is_empty() {
        prompt.push_str("请使用你的读文件工具查看下面列出的本地图片进行视觉比对（不要修改任何文件）。\n");
    }
    if !ref_files_in_batch.is_empty() {
        prompt.push_str(&format!(
            "\n> 本批内检测到的参考/标注基准图：{}\n",
            ref_files_in_batch.join("、")
        ));
    }
    if !extra_ref_block.is_empty() {
        prompt.push_str("\n### 同目录共享参考/标注图（仅作基准参考，无需输出在 items 中）\n");
        prompt.push_str(&extra_ref_block);
    }
    let batch_ocr = collect_reference_ocr_results(engine, &ref_entries_for_ocr, cfg, on_stream);
    let batch_ocr_section =
        format_reference_ocr_section(&batch_ocr, cfg.ocr.max_lines_in_prompt, false);
    if !batch_ocr_section.is_empty() {
        prompt.push_str(&batch_ocr_section);
    }
    prompt.push_str(&item_blocks);

    if !shared_lines.is_empty() {
        prompt.push_str(&format!(
            "\n### 仓库已有公共资源清单（共列出 {} 项，仅作复用查重参考，无需输出在 items 中）\n",
            shared_lines.len()
        ));
        prompt.push_str(&shared_lines.join("\n"));
        prompt.push('\n');
    }

    if !cfg.custom_prompt.trim().is_empty() {
        prompt.push_str("\n### 团队自定义审核规范\n");
        prompt.push_str(cfg.custom_prompt.trim());
        prompt.push('\n');
    }

    prompt.push_str(
        r#"
### 输出格式要求（系统解析用，请严格遵守）
请只返回一个合法的 JSON 对象（可用 ```json ``` 包裹），必须覆盖本批全部待审资源的准确 `rel_path`（不含上面的公共资源清单）：
{
  "batch_summary": "简明中文总评：概括本批整体质量、对照效果图/标注图的漏切核对结论、成套元件一致性、临时占位图及公共资源复用情况",
  "items": [
    {
      "rel_path": "必须与上面待审列表中的相对路径完全一致",
      "verdict": "approve" | "needs_review" | "ignore",
      "risk": "low" | "medium" | "high",
      "summary": "针对该文件的简明中文结论",
      "findings": ["发现点1", "发现点2"],
      "suggested_note": "可选：给后续 Unity 同步的提醒，无则为空字符串",
      "annotations": [],
      "resolved_annotation_ids": [],
      "suggested_tags": []
    }
  ]
}
"#,
    );

    let linked_projects = engine
        .get_project(project_id)
        .ok()
        .map(|p| p.config.linked_projects)
        .unwrap_or_default();
    let (linked_section, extra_readonly_dirs, _) =
        format_linked_projects_context(&linked_projects);
    if !linked_section.is_empty() {
        prompt.push_str(&linked_section);
    }

    let use_stream = on_stream.is_some();
    let (args, stdin_payload) = build_agent_invocation_full(
        tool,
        &profile,
        &staging,
        &prompt,
        &all_staged_images,
        &extra_readonly_dirs,
        use_stream,
    )?;

    if let Some(cb) = on_stream {
        cb(make_stream_event(
            "status",
            format!(
                "已准备本批 {} 项资产与 {} 张图片，正在启动 {}...",
                items.len(),
                all_staged_images.len(),
                tool.display_name()
            ),
            None,
            None,
        ));
    }

    let chunk_timeout = cfg
        .timeout_secs
        .max(60)
        .saturating_add((items.len() as u64) * 12)
        .min(600);
    let run_res = run_with_timeout_streaming(
        &exe,
        &args,
        Some(&staging),
        stdin_payload.as_deref(),
        chunk_timeout,
        if use_stream {
            stream_mode_for_tool(tool)
        } else {
            CliStreamMode::PlainText
        },
        cancel,
        on_stream,
    );
    let _ = fs::remove_dir_all(&staging);

    let (ok, stdout, stderr, duration_ms, _exec_log) = run_res?;
    if !ok && stdout.trim().is_empty() {
        let msg = format!(
            "{} 批次执行失败: {}",
            tool.display_name(),
            stderr.trim().chars().take(500).collect::<String>()
        );
        return Err(VaultError::Internal(msg));
    }

    let raw_output = if stdout.trim().is_empty() {
        stderr
    } else {
        stdout
    };

    let model_used = if profile.model.trim().is_empty() {
        "default".to_string()
    } else {
        profile.model.trim().to_string()
    };

    let parsed_opt = parse_agent_batch_output(&raw_output);
    let batch_extras = extract_batch_item_extras(&raw_output);
    let mut out_results = Vec::with_capacity(items.len());
    let per_item_ms = duration_ms / (items.len().max(1) as u64);
    let returned_batch_summary;

    if let Some((batch_summary, parsed_items)) = parsed_opt {
        returned_batch_summary = batch_summary.clone();
        for item in items {
            if let Some(extras) = batch_extras.get(&item.rel_path) {
                let existing_anns = engine
                    .list_annotations(project_id, &item.rel_path)
                    .unwrap_or_default();
                apply_agent_annotations_and_tags(
                    engine,
                    project_id,
                    &item.rel_path,
                    &item.content_fingerprint,
                    &format!("agent:{}", tool.as_str()),
                    &existing_anns,
                    extras,
                );
            }
            let matched = parsed_items.iter().find(|p| p.0 == item.rel_path).or_else(|| {
                let fname = item.rel_path.rsplit('/').next().unwrap_or(&item.rel_path);
                parsed_items
                    .iter()
                    .find(|p| p.0.rsplit('/').next().unwrap_or(&p.0) == fname)
            });

            if let Some((_, verdict, risk, summary, findings, suggested_note)) = matched {
                let mut full_findings = findings.clone();
                if !batch_summary.is_empty() {
                    full_findings.push(format!("整批总评：{}", batch_summary));
                }
                let applied_status = match cfg.apply_mode {
                    AgentApplyMode::SuggestOnly => None,
                    AgentApplyMode::AutoApproveSafe => {
                        if *verdict == AgentVerdict::Approve && *risk == AgentRiskLevel::Low {
                            Some(ReviewStatus::Approved)
                        } else {
                            None
                        }
                    }
                    AgentApplyMode::AutoApplyAll => match verdict {
                        AgentVerdict::Approve => Some(ReviewStatus::Approved),
                        AgentVerdict::Ignore => Some(ReviewStatus::Ignored),
                        AgentVerdict::NeedsReview => None,
                    },
                };

                if let Some(new_st) = applied_status {
                    let note_to_write = if !suggested_note.is_empty() {
                        Some(format!("[AI:{}/{}] {}", tool.as_str(), model_used, suggested_note))
                    } else {
                        Some(format!("[AI:{}/{}] {}", tool.as_str(), model_used, summary))
                    };
                    let _ = engine.update_review(&ReviewUpdateRequest {
                        project_id: project_id.to_string(),
                        rel_path: item.rel_path.clone(),
                        content_fingerprint: item.content_fingerprint.clone(),
                        status: Some(new_st),
                        human_note: if item.human_note.is_empty() {
                            note_to_write
                        } else {
                            None
                        },
                        consumer_note: None,
                        actor: format!("agent:{}", tool.as_str()),
                    });
                }

                let rec = engine
                    .record_agent_review(
                        project_id,
                        &item.rel_path,
                        &item.content_fingerprint,
                        tool.as_str(),
                        &model_used,
                        *verdict,
                        *risk,
                        summary,
                        &full_findings,
                        suggested_note,
                        &raw_output,
                        applied_status,
                        per_item_ms,
                    )
                    .map_err(|e| e.to_string());
                out_results.push((item.rel_path.clone(), rec));
            } else {
                out_results.push((
                    item.rel_path.clone(),
                    Err("该项未包含在 Agent 批次返回列表中，可单独点击重新审核".into()),
                ));
            }
        }
    } else {
        let fallback_sum: String = raw_output
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .take(3)
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(220)
            .collect();
        returned_batch_summary = fallback_sum.clone();
        for item in items {
            let rec = engine
                .record_agent_review(
                    project_id,
                    &item.rel_path,
                    &item.content_fingerprint,
                    tool.as_str(),
                    &model_used,
                    AgentVerdict::NeedsReview,
                    AgentRiskLevel::Medium,
                    if fallback_sum.is_empty() {
                        "Agent 批次返回非标准 JSON，请人工复核"
                    } else {
                        &fallback_sum
                    },
                    &[],
                    "",
                    &raw_output,
                    None,
                    per_item_ms,
                )
                .map_err(|e| e.to_string());
            out_results.push((item.rel_path.clone(), rec));
        }
    }

    Ok((returned_batch_summary, out_results))
}

/// Identify non-visual Unity / metadata noise files (e.g. `.meta`, `.mat`, `.asset`, `.prefab`).
pub fn is_noise_asset_path(rel_path: &str) -> bool {
    let ext = rel_path
        .rsplit('/')
        .next()
        .and_then(|n| n.rsplit_once('.'))
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "meta"
            | "mat"
            | "asset"
            | "prefab"
            | "controller"
            | "anim"
            | "playable"
            | "overridecontroller"
            | "lighting"
            | "physicmaterial"
    )
}

#[derive(Debug, Deserialize)]
struct ParsedBoxJson {
    #[serde(default)]
    x: f32,
    #[serde(default)]
    y: f32,
    #[serde(default)]
    w: f32,
    #[serde(default)]
    h: f32,
    #[serde(default)]
    label: String,
}

#[derive(Debug, Deserialize)]
struct ParsedDirectoryIssueJson {
    #[serde(default)]
    severity: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    module_path: String,
    #[serde(default)]
    target_path: String,
    #[serde(default)]
    reference_path: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    fix_action: String,
    #[serde(default)]
    target_boxes: Vec<ParsedBoxJson>,
    #[serde(default)]
    reference_boxes: Vec<ParsedBoxJson>,
}

#[derive(Debug, Deserialize)]
struct ParsedDirectoryEnvelope {
    #[serde(default)]
    overall_verdict: String,
    #[serde(default)]
    overall_risk: String,
    #[serde(default)]
    batch_summary: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    missing_assets: Vec<String>,
    #[serde(default)]
    consistency_issues: Vec<String>,
    #[serde(default)]
    recommendations: Vec<String>,
    #[serde(default)]
    art_feedback: String,
    #[serde(default)]
    issues: Vec<ParsedDirectoryIssueJson>,
    #[serde(default)]
    items: Vec<ParsedBatchItemJson>,
}

#[derive(Debug, Clone)]
pub struct ParsedDirectoryOutput {
    pub overall_verdict: Option<AgentVerdict>,
    pub overall_risk: Option<AgentRiskLevel>,
    pub summary: String,
    pub missing_assets: Vec<String>,
    pub consistency_issues: Vec<String>,
    pub recommendations: Vec<String>,
    pub art_feedback: String,
    pub issues: Vec<crate::models::DirectoryReviewIssue>,
    pub items: Vec<(String, AgentVerdict, AgentRiskLevel, String, Vec<String>, String)>,
}

fn convert_parsed_boxes(raw: Vec<ParsedBoxJson>) -> Vec<crate::models::NormalizedBBox> {
    raw.into_iter()
        .filter_map(|b| {
            let x = b.x.clamp(0.0, 1.0);
            let y = b.y.clamp(0.0, 1.0);
            let w = b.w.clamp(0.0, 1.0 - x);
            let h = b.h.clamp(0.0, 1.0 - y);
            if w <= 0.002 && h <= 0.002 {
                return None;
            }
            Some(crate::models::NormalizedBBox {
                x,
                y,
                w: w.max(0.015),
                h: h.max(0.015),
                label: b.label.trim().to_string(),
            })
        })
        .collect()
}

/// Extract directory-level report fields + per-file reviews from an Agent's JSON response.
pub fn parse_agent_directory_output(raw: &str) -> Option<ParsedDirectoryOutput> {
    let trimmed = raw.trim();
    let mut candidates: Vec<&str> = Vec::new();
    let mut search = trimmed;
    while let Some(start) = search.find("```") {
        let rest = &search[start + 3..];
        let body = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest);
        if let Some(end) = body.find("```") {
            candidates.push(body[..end].trim());
            search = &body[end + 3..];
        } else {
            break;
        }
    }
    if let (Some(first_brace), Some(last_brace)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last_brace > first_brace {
            candidates.push(&trimmed[first_brace..=last_brace]);
        }
    }

    for cand in candidates.iter().rev() {
        if let Ok(env) = serde_json::from_str::<ParsedDirectoryEnvelope>(cand) {
            if !env.items.is_empty()
                || !env.batch_summary.trim().is_empty()
                || !env.summary.trim().is_empty()
            {
                let items = env
                    .items
                    .into_iter()
                    .map(|it| {
                        let v = AgentVerdict::from_str(&it.verdict);
                        let r = if it.risk.trim().is_empty() {
                            if v == AgentVerdict::Approve {
                                AgentRiskLevel::Low
                            } else {
                                AgentRiskLevel::Medium
                            }
                        } else {
                            AgentRiskLevel::from_str(&it.risk)
                        };
                        let sum = if it.summary.trim().is_empty() {
                            "已完成目录审核".to_string()
                        } else {
                            it.summary.trim().to_string()
                        };
                        (
                            it.rel_path.trim().replace('\\', "/"),
                            v,
                            r,
                            sum,
                            it.findings,
                            it.suggested_note.trim().to_string(),
                        )
                    })
                    .collect();
                let summary = if !env.batch_summary.trim().is_empty() {
                    env.batch_summary.trim().to_string()
                } else {
                    env.summary.trim().to_string()
                };
                let overall_verdict = if env.overall_verdict.trim().is_empty() {
                    None
                } else {
                    Some(AgentVerdict::from_str(&env.overall_verdict))
                };
                let overall_risk = if env.overall_risk.trim().is_empty() {
                    None
                } else {
                    Some(AgentRiskLevel::from_str(&env.overall_risk))
                };
                let parsed_issues: Vec<crate::models::DirectoryReviewIssue> = env
                    .issues
                    .into_iter()
                    .filter_map(|raw_iss| {
                        let title = raw_iss.title.trim().to_string();
                        let detail = raw_iss.detail.trim().to_string();
                        if title.is_empty() && detail.is_empty() {
                            return None;
                        }
                        let category = crate::models::ReviewIssueCategory::from_str(&raw_iss.category);
                        let severity = if raw_iss.severity.trim().is_empty() {
                            match category {
                                crate::models::ReviewIssueCategory::MissingSlice
                                | crate::models::ReviewIssueCategory::WrongSlice => {
                                    crate::models::ReviewIssueSeverity::P0
                                }
                                _ => crate::models::ReviewIssueSeverity::P1,
                            }
                        } else {
                            crate::models::ReviewIssueSeverity::from_str(&raw_iss.severity)
                        };
                        Some(crate::models::DirectoryReviewIssue {
                            id: String::new(),
                            severity,
                            category,
                            module_path: raw_iss.module_path.trim().replace('\\', "/"),
                            target_path: raw_iss.target_path.trim().replace('\\', "/"),
                            reference_path: raw_iss.reference_path.trim().replace('\\', "/"),
                            title: if title.is_empty() {
                                detail.chars().take(48).collect()
                            } else {
                                title
                            },
                            detail: if detail.is_empty() {
                                raw_iss.title.trim().to_string()
                            } else {
                                detail
                            },
                            fix_action: raw_iss.fix_action.trim().to_string(),
                            source: "ai".to_string(),
                            target_boxes: convert_parsed_boxes(raw_iss.target_boxes),
                            reference_boxes: convert_parsed_boxes(raw_iss.reference_boxes),
                            pixel_overlay: "none".to_string(),
                            annotated_slice_rel: None,
                            annotated_ref_rel: None,
                            included: true,
                        })
                    })
                    .collect();

                return Some(ParsedDirectoryOutput {
                    overall_verdict,
                    overall_risk,
                    summary,
                    missing_assets: env
                        .missing_assets
                        .into_iter()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                    consistency_issues: env
                        .consistency_issues
                        .into_iter()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                    recommendations: env
                        .recommendations
                        .into_iter()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                    art_feedback: env.art_feedback.trim().to_string(),
                    issues: parsed_issues,
                    items,
                });
            }
        }
    }

    parse_agent_batch_output(raw).map(|(sum, items)| ParsedDirectoryOutput {
        overall_verdict: None,
        overall_risk: None,
        summary: sum,
        missing_assets: Vec::new(),
        consistency_issues: Vec::new(),
        recommendations: Vec::new(),
        art_feedback: String::new(),
        issues: Vec::new(),
        items,
    })
}

#[derive(Debug)]
pub struct DirectoryChunkOutcome {
    pub tool_used: String,
    pub model_used: String,
    pub overall_verdict: Option<AgentVerdict>,
    pub overall_risk: Option<AgentRiskLevel>,
    pub summary: String,
    pub missing_assets: Vec<String>,
    pub consistency_issues: Vec<String>,
    pub recommendations: Vec<String>,
    pub art_feedback: String,
    pub issues: Vec<crate::models::DirectoryReviewIssue>,
    pub duration_ms: u64,
    pub raw_output: String,
    pub execution_log: String,
    pub item_results: Vec<(String, std::result::Result<AgentReviewRecord, String>)>,
}

/// One functional submodule slice of a large directory workspace review.
#[derive(Debug, Clone)]
pub struct SubmoduleWorkspacePlan<'a> {
    pub module_dir: String,
    pub label: String,
    pub target_entries: Vec<&'a RevisionEntry>,
    pub ref_entries: Vec<&'a RevisionEntry>,
    pub inherited_parent_paths: Vec<String>,
    pub all_module_entries: Vec<&'a RevisionEntry>,
}

/// Partition a directory review into functional submodule workspaces so multi-module directories
/// (e.g. `UI/和风/character-all` containing `character/`, `growth/`, `info/`, `skin/`, `show/`, `voice/`)
/// can run in parallel with lean per-module image context and zero timeout blowups.
pub fn plan_workspace_submodules<'a>(
    norm_dir: &str,
    target_entries: &[&'a RevisionEntry],
    ref_entries: &[&'a RevisionEntry],
    inherited_parent_paths: &[String],
    all_dir_entries: &[&'a RevisionEntry],
) -> Vec<SubmoduleWorkspacePlan<'a>> {
    if target_entries.is_empty() {
        return Vec::new();
    }

    let prefix = if norm_dir.is_empty() {
        String::new()
    } else {
        format!("{}/", norm_dir.trim_matches('/'))
    };

    let module_key_for = |rel_path: &str| -> String {
        let ed = rel_dir_of(rel_path);
        if ed == norm_dir {
            return norm_dir.to_string();
        }
        let rest = if prefix.is_empty() {
            ed
        } else {
            ed.strip_prefix(&prefix).unwrap_or(ed)
        };
        let first_seg = rest.split('/').next().unwrap_or("");
        if first_seg.is_empty() {
            norm_dir.to_string()
        } else if norm_dir.is_empty() {
            first_seg.to_string()
        } else {
            format!("{}/{}", norm_dir, first_seg)
        }
    };

    let mut by_mod: std::collections::BTreeMap<String, Vec<&'a RevisionEntry>> =
        std::collections::BTreeMap::new();
    for &e in target_entries {
        by_mod.entry(module_key_for(&e.rel_path)).or_default().push(e);
    }

    // Small single-module or compact directory: keep unified in 1 workspace session
    if by_mod.len() <= 1 || (target_entries.len() <= 16 && ref_entries.len() <= 8) {
        return vec![SubmoduleWorkspacePlan {
            module_dir: norm_dir.to_string(),
            label: if norm_dir.is_empty() {
                "(根目录)".to_string()
            } else {
                norm_dir.to_string()
            },
            target_entries: target_entries.to_vec(),
            ref_entries: ref_entries.to_vec(),
            inherited_parent_paths: inherited_parent_paths.to_vec(),
            all_module_entries: all_dir_entries.to_vec(),
        }];
    }

    let inherited_set: std::collections::HashSet<&str> =
        inherited_parent_paths.iter().map(|s| s.as_str()).collect();
    let mut plans = Vec::with_capacity(by_mod.len());

    for (mod_dir, mut mod_targets) in by_mod {
        mod_targets.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        let mod_prefix = if mod_dir.is_empty() {
            String::new()
        } else {
            format!("{}/", mod_dir)
        };

        // Collect all reference sheets inside this submodule (including nested subdirs like growth/growth_UP)
        // plus ancestor refs matched to this submodule name.
        let mut mod_refs: Vec<&'a RevisionEntry> = Vec::new();
        let mut seen_refs: std::collections::HashSet<&str> = std::collections::HashSet::new();
        let mut mod_inherited: Vec<String> = Vec::new();

        for &r in ref_entries {
            let rd = rel_dir_of(&r.rel_path);
            let inside_mod = if mod_dir == norm_dir {
                rd == mod_dir
            } else {
                rd == mod_dir || rd.starts_with(&mod_prefix)
            };
            if inside_mod && seen_refs.insert(r.rel_path.as_str()) {
                if inherited_set.contains(r.rel_path.as_str()) {
                    mod_inherited.push(r.rel_path.clone());
                }
                mod_refs.push(r);
            }
        }

        // Also match ancestor/parent refs (e.g. `UI/和风/gacha/抽卡-主界面-标注.png` for `UI/和风/gacha/抽卡-主界面`)
        for r in match_references_for_subfolder(&mod_dir, ref_entries) {
            if seen_refs.insert(r.rel_path.as_str()) {
                mod_inherited.push(r.rel_path.clone());
                mod_refs.push(r);
            }
        }
        mod_refs.sort_by(|a, b| {
            reference_priority_rank(&a.rel_path)
                .cmp(&reference_priority_rank(&b.rel_path))
                .then_with(|| a.rel_path.cmp(&b.rel_path))
        });

        let mod_all: Vec<&'a RevisionEntry> = all_dir_entries
            .iter()
            .copied()
            .filter(|e| {
                let ed = rel_dir_of(&e.rel_path);
                if mod_dir == norm_dir {
                    ed == mod_dir
                } else {
                    ed == mod_dir || ed.starts_with(&mod_prefix)
                }
            })
            .collect();

        let label = mod_dir
            .strip_prefix(&prefix)
            .filter(|s| !s.is_empty())
            .unwrap_or(if mod_dir.is_empty() { "(根目录)" } else { &mod_dir })
            .to_string();

        plans.push(SubmoduleWorkspacePlan {
            module_dir: mod_dir,
            label,
            target_entries: mod_targets,
            ref_entries: mod_refs,
            inherited_parent_paths: mod_inherited,
            all_module_entries: mod_all,
        });
    }

    plans
}

fn sanitize_rel_path_for_workspace(rel_path: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for seg in rel_path.replace('\\', "/").split('/') {
        let s = seg.trim();
        if s.is_empty() || s == "." || s == ".." {
            continue;
        }
        // Guard against drive letters or invalid path prefixes
        if s.contains(':') {
            continue;
        }
        out.push(s);
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn is_direct_copy_image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "webp")
}

/// Stage an entry inside `workspace_root` while preserving its exact relative directory tree.
/// - Standard PNG/JPG/WebP images within `max_edge` are copied losslessly directly from the CAS blob.
/// - Larger or non-native images (TGA/BMP/TIFF) are decoded and resized to PNG.
/// - PSD/PSB files copy their rendered preview side-by-side (`<rel_path>.preview.png/.jpg`).
/// - Small text/JSON/atlas sidecars (`<= 256 KB`) are copied as-is so the agent can inspect them.
/// Returns the workspace-relative `/` path of the staged file.
pub fn stage_entry_into_workspace(
    engine: &VaultEngine,
    entry: &RevisionEntry,
    workspace_root: &Path,
    max_edge: u32,
) -> Option<String> {
    let rel_buf = sanitize_rel_path_for_workspace(&entry.rel_path)?;
    let vault_root = engine.vault_root();
    let ext = rel_buf
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    // 1. Direct lossless copy for browser/model-native image blobs within max_edge
    if entry.asset_kind == crate::models::AssetKind::Image
        && entry.storage_state != crate::models::StorageState::MetadataOnly
        && is_direct_copy_image_ext(&ext)
    {
        let within_cap = entry
            .meta
            .image
            .as_ref()
            .map(|i| i.width <= max_edge && i.height <= max_edge)
            .unwrap_or(false);
        if within_cap {
            let bp = blob_path(vault_root, &entry.sha256);
            if bp.exists() {
                let dest = workspace_root.join(&rel_buf);
                if let Some(parent) = dest.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if fs::copy(&bp, &dest).is_ok() {
                    return Some(rel_buf.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }

    // 2. Rendered preview (PSD/PSB/TGA or metadata-only assets with cached preview)
    if let Some(pk) = &entry.preview_key {
        if let Some(p) = existing_preview_path(vault_root, pk) {
            let p_ext = p
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("png");
            let staged_rel = if is_direct_copy_image_ext(&ext) && ext == p_ext {
                rel_buf.clone()
            } else {
                PathBuf::from(format!("{}.preview.{}", rel_buf.to_string_lossy(), p_ext))
            };
            let dest = workspace_root.join(&staged_rel);
            if let Some(parent) = dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if fs::copy(&p, &dest).is_ok() {
                return Some(staged_rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }

    // 3. Decode & resize image blobs exceeding max_edge or in non-native formats (TGA/BMP/etc.)
    if entry.asset_kind == crate::models::AssetKind::Image
        && entry.storage_state != crate::models::StorageState::MetadataOnly
    {
        let bp = blob_path(vault_root, &entry.sha256);
        if bp.exists() {
            if let Ok((img, _)) = crate::handler::ImageHandler::decode_to_rgba(&entry.rel_path, &bp)
            {
                let resized = if img.width() > max_edge || img.height() > max_edge {
                    let filter = if max_edge >= 2000 {
                        image::imageops::FilterType::Lanczos3
                    } else {
                        image::imageops::FilterType::Triangle
                    };
                    img.resize(max_edge, max_edge, filter)
                } else {
                    img
                };
                let staged_rel = if ext == "png" {
                    rel_buf.clone()
                } else {
                    PathBuf::from(format!("{}.png", rel_buf.to_string_lossy()))
                };
                let dest = workspace_root.join(&staged_rel);
                if let Some(parent) = dest.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if resized
                    .save_with_format(&dest, image::ImageFormat::Png)
                    .is_ok()
                {
                    return Some(staged_rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }

    // 4. Small readable text/config/atlas sidecars (e.g. Spine .atlas/.json)
    if entry.storage_state != crate::models::StorageState::MetadataOnly
        && entry.size <= 256 * 1024
        && matches!(ext.as_str(), "json" | "atlas" | "txt" | "md" | "yaml" | "yml")
    {
        let bp = blob_path(vault_root, &entry.sha256);
        if bp.exists() {
            let dest = workspace_root.join(&rel_buf);
            if let Some(parent) = dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if fs::copy(&bp, &dest).is_ok() {
                return Some(rel_buf.to_string_lossy().replace('\\', "/"));
            }
        }
    }

    None
}

fn copy_entry_visual_for_staging(
    engine: &VaultEngine,
    entry: &RevisionEntry,
    staging_dir: &Path,
    dest_name: &str,
    max_edge: u32,
) -> Option<String> {
    let vault_root = engine.vault_root();
    let ext = entry
        .rel_path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();

    // Fast lossless path for standard PNG/JPG/WebP within max_edge
    if entry.asset_kind == crate::models::AssetKind::Image
        && entry.storage_state != crate::models::StorageState::MetadataOnly
        && is_direct_copy_image_ext(&ext)
    {
        let within_cap = entry
            .meta
            .image
            .as_ref()
            .map(|i| i.width <= max_edge && i.height <= max_edge)
            .unwrap_or(false);
        if within_cap {
            let bp = blob_path(vault_root, &entry.sha256);
            if bp.exists() {
                let final_name = if ext == "png" {
                    dest_name.to_string()
                } else {
                    dest_name.replacen(".png", &format!(".{}", ext), 1)
                };
                if fs::copy(&bp, staging_dir.join(&final_name)).is_ok() {
                    return Some(final_name);
                }
            }
        }
    }

    if let Some(pk) = &entry.preview_key {
        if let Some(p) = existing_preview_path(vault_root, pk) {
            let final_name = if p.extension().and_then(|s| s.to_str()) == Some("jpg") {
                dest_name.replacen(".png", ".jpg", 1)
            } else {
                dest_name.to_string()
            };
            if fs::copy(&p, staging_dir.join(&final_name)).is_ok() {
                return Some(final_name);
            }
        }
    }
    if entry.asset_kind == crate::models::AssetKind::Image
        && entry.storage_state != crate::models::StorageState::MetadataOnly
    {
        let bp = blob_path(vault_root, &entry.sha256);
        if bp.exists() {
            if let Ok((img, _)) = crate::handler::ImageHandler::decode_to_rgba(&entry.rel_path, &bp)
            {
                let resized = if img.width() > max_edge || img.height() > max_edge {
                    let filter = if max_edge >= 2000 {
                        image::imageops::FilterType::Lanczos3
                    } else {
                        image::imageops::FilterType::Triangle
                    };
                    img.resize(max_edge, max_edge, filter)
                } else {
                    img
                };
                if resized
                    .save_with_format(staging_dir.join(dest_name), image::ImageFormat::Png)
                    .is_ok()
                {
                    return Some(dest_name.to_string());
                }
            }
        }
    }
    None
}

fn format_entry_metadata_lines(
    engine: &VaultEngine,
    project_id: &str,
    entry: &RevisionEntry,
    staged_note: Option<&str>,
) -> String {
    let mut out = String::new();
    let dim = entry
        .meta
        .image
        .as_ref()
        .map(|i| format!("{}×{}", i.width, i.height))
        .unwrap_or_else(|| "-".into());
    out.push_str(&format!(
        "- 类型：{} | 分辨率：{} | 体积：{} B{}\n",
        entry.asset_kind.as_str(),
        dim,
        entry.size,
        if entry.storage_state == crate::models::StorageState::MetadataOnly {
            " [仅元数据]"
        } else {
            ""
        }
    ));
    if let Some(note) = staged_note {
        out.push_str(note);
        out.push('\n');
    }
    if let Some(psd) = &entry.meta.psd {
        out.push_str(&format!(
            "- PSD 信息：{} {}-bit，{} 图层\n",
            psd.color_mode, psd.depth, psd.layer_count
        ));
    }
    if !entry.lint_warnings.is_empty() {
        let ws: Vec<String> = entry
            .lint_warnings
            .iter()
            .map(|w| format!("[{}]{}", w.code, w.message))
            .collect();
        out.push_str(&format!("- 体检告警：{}\n", ws.join("; ")));
    }
    if !entry.human_note.is_empty() {
        out.push_str(&format!("- 人工备注：{}\n", entry.human_note));
    }
    let existing_anns = engine
        .list_annotations(project_id, &entry.rel_path)
        .unwrap_or_default();
    let ann_ctx = format_annotations_context(&existing_anns, &entry.sha256);
    if !ann_ctx.is_empty() {
        out.push_str(&ann_ctx);
    }
    if let Some(prev) = &entry.last_consumer_note {
        out.push_str(&format!("- 历史 Unity 路径：{}\n", prev));
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn persist_directory_review_outcome(
    engine: &VaultEngine,
    project_id: &str,
    target_entries: &[&RevisionEntry],
    cfg: &AgentReviewConfig,
    tool: AgentToolKind,
    model_used: String,
    duration_ms: u64,
    raw_output: String,
    execution_log: String,
) -> DirectoryChunkOutcome {
    let parsed_opt = parse_agent_directory_output(&raw_output);
    let batch_extras = extract_batch_item_extras(&raw_output);
    let mut item_results = Vec::with_capacity(target_entries.len());
    let per_item_ms = duration_ms / (target_entries.len().max(1) as u64);

    // Track basename uniqueness across target_entries so basename fallback never collides across folders
    let mut basename_counts: std::collections::HashMap<&str, usize> =
        std::collections::HashMap::new();
    for entry in target_entries {
        *basename_counts
            .entry(filename_of(&entry.rel_path))
            .or_insert(0) += 1;
    }

    if let Some(parsed) = parsed_opt {
        for entry in target_entries {
            if let Some(extras) = batch_extras.get(&entry.rel_path) {
                let existing_anns = engine
                    .list_annotations(project_id, &entry.rel_path)
                    .unwrap_or_default();
                apply_agent_annotations_and_tags(
                    engine,
                    project_id,
                    &entry.rel_path,
                    &entry.sha256,
                    &format!("agent:{}", tool.as_str()),
                    &existing_anns,
                    extras,
                );
            }

            let entry_norm = entry.rel_path.trim_start_matches("./");
            let fname = filename_of(&entry.rel_path);
            let is_unique_basename = basename_counts.get(fname).copied().unwrap_or(0) == 1;

            let matched = parsed
                .items
                .iter()
                .find(|p| p.0.trim_start_matches("./") == entry_norm)
                .or_else(|| {
                    parsed.items.iter().find(|p| {
                        let pn = p.0.trim_start_matches("./");
                        entry_norm.ends_with(&format!("/{}", pn))
                            || pn.ends_with(&format!("/{}", entry_norm))
                    })
                })
                .or_else(|| {
                    if is_unique_basename {
                        parsed.items.iter().find(|p| filename_of(&p.0) == fname)
                    } else {
                        None
                    }
                });

            if let Some((_, verdict, risk, summary, findings, suggested_note)) = matched {
                let mut full_findings = findings.clone();
                if !parsed.summary.is_empty() {
                    full_findings.push(format!("目录总评：{}", parsed.summary));
                }
                let applied_status = match cfg.apply_mode {
                    AgentApplyMode::SuggestOnly => None,
                    AgentApplyMode::AutoApproveSafe => {
                        if *verdict == AgentVerdict::Approve && *risk == AgentRiskLevel::Low {
                            Some(ReviewStatus::Approved)
                        } else {
                            None
                        }
                    }
                    AgentApplyMode::AutoApplyAll => match verdict {
                        AgentVerdict::Approve => Some(ReviewStatus::Approved),
                        AgentVerdict::Ignore => Some(ReviewStatus::Ignored),
                        AgentVerdict::NeedsReview => None,
                    },
                };

                if let Some(new_st) = applied_status {
                    let note_to_write = if !suggested_note.is_empty() {
                        Some(format!("[AI:{}/{}] {}", tool.as_str(), model_used, suggested_note))
                    } else {
                        Some(format!("[AI:{}/{}] {}", tool.as_str(), model_used, summary))
                    };
                    let _ = engine.update_review(&ReviewUpdateRequest {
                        project_id: project_id.to_string(),
                        rel_path: entry.rel_path.clone(),
                        content_fingerprint: entry.sha256.clone(),
                        status: Some(new_st),
                        human_note: if entry.human_note.is_empty() {
                            note_to_write
                        } else {
                            None
                        },
                        consumer_note: None,
                        actor: format!("agent:{}", tool.as_str()),
                    });
                }

                let rec = engine
                    .record_agent_review(
                        project_id,
                        &entry.rel_path,
                        &entry.sha256,
                        tool.as_str(),
                        &model_used,
                        *verdict,
                        *risk,
                        summary,
                        &full_findings,
                        suggested_note,
                        &raw_output,
                        applied_status,
                        per_item_ms,
                    )
                    .map_err(|e| e.to_string());
                item_results.push((entry.rel_path.clone(), rec));
            } else {
                item_results.push((
                    entry.rel_path.clone(),
                    Err("该项未包含在目录审核返回列表中，可单独重审".into()),
                ));
            }
        }

        DirectoryChunkOutcome {
            tool_used: tool.as_str().to_string(),
            model_used,
            overall_verdict: parsed.overall_verdict,
            overall_risk: parsed.overall_risk,
            summary: parsed.summary,
            missing_assets: parsed.missing_assets,
            consistency_issues: parsed.consistency_issues,
            recommendations: parsed.recommendations,
            art_feedback: parsed.art_feedback,
            issues: parsed.issues,
            duration_ms,
            raw_output,
            execution_log,
            item_results,
        }
    } else {
        let fallback_sum: String = raw_output
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .take(3)
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(260)
            .collect();
        for entry in target_entries {
            let rec = engine
                .record_agent_review(
                    project_id,
                    &entry.rel_path,
                    &entry.sha256,
                    tool.as_str(),
                    &model_used,
                    AgentVerdict::NeedsReview,
                    AgentRiskLevel::Medium,
                    if fallback_sum.is_empty() {
                        "Agent 目录审核返回非标准 JSON，请人工复核"
                    } else {
                        &fallback_sum
                    },
                    &[],
                    "",
                    &raw_output,
                    None,
                    per_item_ms,
                )
                .map_err(|e| e.to_string());
            item_results.push((entry.rel_path.clone(), rec));
        }
        DirectoryChunkOutcome {
            tool_used: tool.as_str().to_string(),
            model_used,
            overall_verdict: Some(AgentVerdict::NeedsReview),
            overall_risk: Some(AgentRiskLevel::Medium),
            summary: if fallback_sum.is_empty() {
                "Agent 返回非标准 JSON，请检查配置或重试".into()
            } else {
                fallback_sum
            },
            missing_assets: Vec::new(),
            consistency_issues: Vec::new(),
            recommendations: Vec::new(),
            art_feedback: String::new(),
            issues: Vec::new(),
            duration_ms,
            raw_output,
            execution_log,
            item_results,
        }
    }
}

/// Autonomous single-session Workspace directory review for tool-capable coding agents
/// (Codex / Claude / Agy). Mounts the real directory tree + matched parent reference sheets into
/// a read-only temp workspace, writes `REVIEW_BRIEF.md`, and lets the agent explore modules &
/// inspect images on its own with 100% unified context.
#[allow(clippy::too_many_arguments)]
pub fn run_agent_review_directory_workspace_with_stream(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    dir_path: &str,
    target_entries: &[&RevisionEntry],
    ref_entries: &[&RevisionEntry],
    inherited_parent_paths: &[String],
    all_dir_entries: &[&RevisionEntry],
    all_revision_entries: &[RevisionEntry],
    linked_projects: &[LinkedProjectConfig],
    review_standard: &crate::models::ReviewStandardConfig,
    precheck: Option<&crate::review_precheck::PrecheckResult>,
    exclude_references_from_items: bool,
    extra_instruction: &str,
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Result<DirectoryChunkOutcome> {
    let tool = override_tool.unwrap_or(cfg.active_tool);
    let mut profile = cfg
        .profiles
        .get(tool.as_str())
        .cloned()
        .unwrap_or_default();
    if let Some(m) = override_model {
        if !m.trim().is_empty() {
            profile.model = m.trim().to_string();
        }
    }
    let model_used = if profile.model.trim().is_empty() {
        "default".to_string()
    } else {
        profile.model.trim().to_string()
    };

    let exe = resolve_executable(tool, Some(&profile.executable_path)).ok_or_else(|| {
        VaultError::NotFound(format!(
            "未找到 {} 可执行程序，请先在「全局设置 → Agent 审核」中检查安装状态或配置路径",
            tool.display_name()
        ))
    })?;

    // Place read-only review workspaces inside `<vault_root>/.agent_workspaces/` instead of
    // Windows `%TEMP%` (`AppData\Local\Temp`), because Codex's Windows restricted sandbox blocks
    // reading inside per-user AppData\Local\Temp (`os error 5`).
    let ws_root = engine.vault_root().join(".agent_workspaces");
    let workspace = if fs::create_dir_all(&ws_root).is_ok() {
        ws_root.join(format!("ws-{}", uuid::Uuid::new_v4()))
    } else {
        std::env::temp_dir().join(format!("artvault-dir-ws-{}", uuid::Uuid::new_v4()))
    };
    fs::create_dir_all(&workspace)?;

    let inherited_set: std::collections::HashSet<&str> =
        inherited_parent_paths.iter().map(|s| s.as_str()).collect();
    let target_path_set: std::collections::HashSet<&str> =
        target_entries.iter().map(|e| e.rel_path.as_str()).collect();
    let ref_path_set: std::collections::HashSet<&str> =
        ref_entries.iter().map(|e| e.rel_path.as_str()).collect();

    // 1. Stage all reference/spec/annotation images at crisp resolution (<= 2560px lossless)
    let mut staged_ref_map: std::collections::HashMap<&str, String> =
        std::collections::HashMap::new();
    let mut staged_ref_count = 0usize;
    if cfg.attach_images {
        for &r in ref_entries {
            if let Some(ws_path) = stage_entry_into_workspace(engine, r, &workspace, 2560) {
                staged_ref_map.insert(r.rel_path.as_str(), ws_path);
                staged_ref_count += 1;
            }
        }
    }

    // 2. Stage all target slice assets preserving exact directory hierarchy (<= 1536px lossless)
    let mut staged_target_map: std::collections::HashMap<&str, String> =
        std::collections::HashMap::new();
    let mut staged_slice_count = 0usize;
    if cfg.attach_images {
        for &entry in target_entries {
            if let Some(existing) = staged_ref_map.get(entry.rel_path.as_str()) {
                staged_target_map.insert(entry.rel_path.as_str(), existing.clone());
                continue;
            }
            if let Some(ws_path) = stage_entry_into_workspace(engine, entry, &workspace, 1536) {
                staged_target_map.insert(entry.rel_path.as_str(), ws_path);
                staged_slice_count += 1;
            }
        }
    }

    // 3. Build module-grouped brief markdown (REVIEW_BRIEF.md)
    let effective_base = if cfg.base_prompt.trim().is_empty() {
        crate::models::DEFAULT_BASE_REVIEW_PROMPT
    } else {
        cfg.base_prompt.trim()
    };
    let dir_display = if dir_path.is_empty() {
        "(根目录)"
    } else {
        dir_path
    };

    let mut by_subdir: std::collections::BTreeMap<String, Vec<&RevisionEntry>> =
        std::collections::BTreeMap::new();
    for &entry in target_entries {
        by_subdir
            .entry(rel_dir_of(&entry.rel_path).to_string())
            .or_default()
            .push(entry);
    }

    let mut brief = String::new();
    brief.push_str(effective_base);
    brief.push_str(&format!(
        "\n\n### 工作区自主探索目录验收任务（项目：{}，目标目录：`{}`）\n",
        project_name, dir_display
    ));
    brief.push_str(&format!(
        "- 执行模式：**工作区自主探索（单会话全局上下文）**\n\
         - 本次待审切图：**{} 项**（分布在 {} 个目录/子模块）\n\
         - 配套核验基准图（效果图/标注图/示意图）：**{} 张**{}\n",
        target_entries.len(),
        by_subdir.len(),
        ref_entries.len(),
        if !inherited_parent_paths.is_empty() {
            format!("（含 {} 张自动从父目录匹配的基准图）", inherited_parent_paths.len())
        } else {
            String::new()
        }
    ));

    if exclude_references_from_items {
        brief.push_str(
            "\n#### 工作方式（请像代码 Agent 一样高效自主浏览工作区）\n\
             工作区根目录已经按真实项目相对路径挂载了本模块的基准图、待审切图与公共复用目录，请按以下步骤只读验收：\n\
             1. **直接按清单相对路径用内置看图工具查图（严格分批，禁止循环重开）**：下方清单已给出精确相对路径，请直接使用内置看图工具按路径查看，无需先用 PowerShell/shell 递归列目录。**每次调用看图工具建议只同时看 2～4 张图**，看完立刻在思考/笔记中记下该批图的元件、标注规格或缺陷结论；**后续上下文若自动折叠较早的图片附件属于正常现象，切勿反复重新打开已经看过的图片**。\n\
             2. **先读基准图，再审本模块切图，重点查“有没有”和“存不存在差异”**：分批查看【★ 核验基准图】（效果图与标注图），核对所需切图是否齐全、切图与基准图之间以及效果图与标注图之间是否存在实质差异，再核对命名拼写/冲突。\n\
             3. **严格遵守下方 P0 / P1 / 禁止挑刺标准**：美术效果图怎么设计我们就怎么用——绝不审美术半透明效果、绝不报 `temporary` 临时命名、绝不审效果图固有内容/错别字/审美、绝不输出已关闭的 0px 贴边/透明留白/九宫格不对称告警，也不要报按钮显隐逻辑或策划文案分歧。\n\
             4. **高效查阅公共复用目录（不要遍历全量打开）**：下方文本清单已完整列出 `General/` 等公共复用件的文件名与尺寸；请先按文件名/尺寸检索，**仅在高度怀疑某元素属于公共件且无法从文件名确认时，才按需看单张图**，不要批量遍历打开全部公共目录图片。\n\
             5. **精准标注问题坐标（严禁盲估与冗余框选）**：仅对需要视觉定位的问题（如 `missing_slice`、`wrong_slice`、`text_spec_conflict`）填写 `target_boxes` 或 `reference_boxes`。填写 `reference_boxes` 时，**务必参考 OCR 文本坐标或用轻量 Python/PIL 像素定位核实 `[0..1]` 归一化坐标，切勿仅靠肉眼盲估导致红框偏到旁边文字或空白区**；若属全屏背景差异则如实注明；**纯文件名拼写/命名冲突 (`naming_typo`) 请将 `target_boxes` 和 `reference_boxes` 均置为空数组 `[]`（不要套满幅黄框，也不要附带整页效果图）**。\n\
             6. **基准图仅作验收依据**：【★ 核验基准图】不要放进 `items` 数组，也不要对基准图本身报任何告警。\n\
             7. **严格只读**：不要修改、删除或新建工作区中的任何文件；完成后只返回符合末尾 Schema 的单个合法 JSON 对象。\n",
        );
    } else {
        brief.push_str(
            "\n#### 工作方式（请像代码 Agent 一样高效自主浏览工作区）\n\
             工作区根目录已挂载本模块全部文件与公共复用目录。请按路径先看【★ 核验基准图】再查待审切图，严格遵守下方 P0 / P1 / 禁止挑刺标准，不要批量打开全部公共目录图片，不要修改任何文件，完成后只返回符合末尾 Schema 的单个合法 JSON 对象。\n",
        );
    }

    brief.push_str(&crate::review_precheck::build_review_standard_prompt_section(
        review_standard,
        precheck,
    ));

    if !extra_instruction.trim().is_empty() {
        brief.push_str("\n### 本次目录审核特别要求\n");
        brief.push_str(extra_instruction.trim());
        brief.push('\n');
    }

    // Reference sheet index
    if !ref_entries.is_empty() {
        brief.push_str(&format!(
            "\n### 【★ 核验基准图 / 标注图 / 效果图清单（共 {} 张）】\n",
            ref_entries.len()
        ));
        for (idx, r) in ref_entries.iter().enumerate() {
            let dim = r
                .meta
                .image
                .as_ref()
                .map(|i| format!("{}×{}", i.width, i.height))
                .unwrap_or_else(|| "-".into());
            let ws_path = staged_ref_map
                .get(r.rel_path.as_str())
                .map(|s| s.as_str())
                .unwrap_or(&r.rel_path);
            let parent_tag = if inherited_set.contains(r.rel_path.as_str()) {
                " [父目录继承]"
            } else {
                ""
            };
            let path_note = if ws_path != r.rel_path {
                format!("（工作区预览文件：`{}`）", ws_path)
            } else {
                String::new()
            };
            brief.push_str(&format!(
                "{}. `{}` ({}，{} B){}{}\n",
                idx + 1,
                r.rel_path,
                dim,
                r.size,
                parent_tag,
                path_note
            ));
        }

        // Run local cached PP-OCRv5 on full-resolution reference/annotation sheets and attach exact text + boxes
        let ws_ocr = collect_reference_ocr_results(engine, ref_entries, cfg, on_stream);
        if !ws_ocr.is_empty() {
            let full_ocr_md = crate::ocr::build_ocr_references_markdown(&ws_ocr);
            let _ = fs::write(workspace.join("OCR_REFERENCES.md"), full_ocr_md);
            let ocr_section =
                format_reference_ocr_section(&ws_ocr, cfg.ocr.max_lines_in_prompt, true);
            if !ocr_section.is_empty() {
                brief.push_str(&ocr_section);
            }
        }
    } else {
        brief.push_str(
            "\n> ⚠ 本次未检测到效果图/标注图/示意图，请重点审核切图本身的质量、成套状态完整性、命名一致性与工程体检告警。\n",
        );
    }

    // Target slices grouped by subfolder with per-module reference pointers
    brief.push_str(&format!(
        "\n### 待审切图清单（按子目录分组，共 {} 项，JSON `items` 须覆盖全部项的准确 `rel_path`）\n",
        target_entries.len()
    ));
    let mut global_idx = 0usize;
    for (sub_dir, mut entries) in by_subdir {
        entries.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        let sub_label = if sub_dir.is_empty() {
            "(根目录)"
        } else {
            sub_dir.as_str()
        };
        let sub_refs = match_references_for_subfolder(&sub_dir, ref_entries);
        brief.push_str(&format!(
            "\n#### 模块目录：`{}`（{} 项待审切图）\n",
            sub_label,
            entries.len()
        ));
        if !sub_refs.is_empty() {
            let ref_list: Vec<String> = sub_refs
                .iter()
                .map(|r| {
                    let ws = staged_ref_map
                        .get(r.rel_path.as_str())
                        .map(|s| s.as_str())
                        .unwrap_or(&r.rel_path);
                    format!("`{}`", ws)
                })
                .collect();
            brief.push_str(&format!(
                "> ★ 本模块对应基准图：{}\n",
                ref_list.join("、")
            ));
        }
        for entry in entries {
            global_idx += 1;
            let ws_path = staged_target_map.get(entry.rel_path.as_str());
            let staged_note = match ws_path {
                Some(p) if p != &entry.rel_path => {
                    Some(format!("- 工作区预览路径：`{}`", p))
                }
                Some(_) => None,
                None if cfg.attach_images => Some("- 工作区文件：无可视图像（请结合元数据评估）".to_string()),
                None => None,
            };
            brief.push_str(&format!(
                "\n##### [{:03}] `{}`\n",
                global_idx, entry.rel_path
            ));
            brief.push_str(&format_entry_metadata_lines(
                engine,
                project_id,
                entry,
                staged_note.as_deref(),
            ));
        }
    }

    // Skipped / other sibling assets in directory (excluding refs & target_entries):
    // mount read-only in workspace too (up to 100) so incremental reviews still see full module context.
    let mut sibling_inventory: Vec<String> = Vec::new();
    let mut staged_sibling_count = 0usize;
    for &entry in all_dir_entries {
        if target_path_set.contains(entry.rel_path.as_str())
            || ref_path_set.contains(entry.rel_path.as_str())
        {
            continue;
        }
        if cfg.attach_images && staged_sibling_count < 100 {
            if stage_entry_into_workspace(engine, entry, &workspace, 1536).is_some() {
                staged_sibling_count += 1;
            }
        }
        let dim = entry
            .meta
            .image
            .as_ref()
            .map(|i| format!(" ({}×{})", i.width, i.height))
            .unwrap_or_default();
        if sibling_inventory.len() < 150 {
            sibling_inventory.push(format!("- `{}`{}", entry.rel_path, dim));
        }
    }
    if !sibling_inventory.is_empty() {
        brief.push_str(&format!(
            "\n### 同目录其余已有文件清单（共 {} 项，已跳过重审{}，仅作完整性参考，无需输出在 items 中）\n",
            sibling_inventory.len(),
            if staged_sibling_count > 0 { "，已只读挂载到工作区可按需查看" } else { "" }
        ));
        brief.push_str(&sibling_inventory.join("\n"));
        brief.push('\n');
    }

    // Repository shared assets (e.g. General / Common / 公共):
    // stage matched assets at their exact relative paths inside the read-only workspace so the agent
    // can visually inspect shared panels/buttons on demand (zero upfront image tokens unless opened!).
    let shared_glob_set = compile_globs(&cfg.shared_asset_globs);
    let dir_path_set: std::collections::HashSet<&str> =
        all_dir_entries.iter().map(|e| e.rel_path.as_str()).collect();
    let mut shared_candidates: Vec<&RevisionEntry> = all_revision_entries
        .iter()
        .filter(|entry| {
            !dir_path_set.contains(entry.rel_path.as_str())
                && !ref_path_set.contains(entry.rel_path.as_str())
                && !is_noise_asset_path(&entry.rel_path)
                && shared_glob_set.is_match(&entry.rel_path)
        })
        .collect();

    // Prefer shared assets under the closest ancestor directory to `dir_path` (e.g. same UI theme)
    let dir_segments: Vec<&str> = dir_path.split('/').filter(|s| !s.is_empty()).collect();
    shared_candidates.sort_by(|a, b| {
        let common_depth = |p: &str| -> usize {
            p.split('/')
                .zip(dir_segments.iter().copied())
                .take_while(|(x, y)| x == y)
                .count()
        };
        common_depth(&b.rel_path)
            .cmp(&common_depth(&a.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    shared_candidates.truncate(150);

    let mut shared_lines: Vec<String> = Vec::new();
    let mut shared_dirs: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    let mut staged_shared_count = 0usize;
    for entry in shared_candidates {
        let staged_ws = if cfg.attach_images {
            let res = stage_entry_into_workspace(engine, entry, &workspace, 1536);
            if res.is_some() {
                staged_shared_count += 1;
            }
            res
        } else {
            None
        };
        let sdir = rel_dir_of(&entry.rel_path);
        if !sdir.is_empty() {
            shared_dirs.insert(sdir);
        }
        let dim = entry
            .meta
            .image
            .as_ref()
            .map(|i| format!(" ({}×{})", i.width, i.height))
            .unwrap_or_default();
        let ws_note = match staged_ws {
            Some(ref p) if p != &entry.rel_path => format!(" [预览: `{}`]", p),
            _ => String::new(),
        };
        shared_lines.push(format!("- `{}`{}{}", entry.rel_path, dim, ws_note));
    }
    if !shared_lines.is_empty() {
        let dir_hint = if shared_dirs.is_empty() {
            String::new()
        } else {
            let dirs: Vec<&str> = shared_dirs.into_iter().take(6).collect();
            format!("（目录：`{}`）", dirs.join("`、`"))
        };
        brief.push_str(&format!(
            "\n### 仓库已有公共资源目录{}（共 {} 项{}，仅作复用查重参考，无需输出在 items 中）\n",
            dir_hint,
            shared_lines.len(),
            if staged_shared_count > 0 {
                "，已按真实路径只读挂载到工作区，怀疑某底板/按钮属于公共复用件时可直接按需看图核实"
            } else {
                ""
            }
        ));
        brief.push_str(&shared_lines.join("\n"));
        brief.push('\n');
    }

    let (linked_section, extra_readonly_dirs, linked_active_count) =
        format_linked_projects_context(linked_projects);
    if !linked_section.is_empty() {
        brief.push_str(&linked_section);
    }

    if !cfg.custom_prompt.trim().is_empty() {
        brief.push_str("\n### 团队自定义审核规范\n");
        brief.push_str(cfg.custom_prompt.trim());
        brief.push('\n');
    }

    brief.push_str(
        r#"
### 输出格式要求（系统解析用，请严格遵守）
请只返回一个合法的 JSON 对象（可用 ```json ``` 包裹），`items` 数组必须覆盖上方「待审切图清单」中的全部待审资源且 `rel_path` 与清单完全一致（不要把仅作核验依据的基准图、已跳过兄弟文件或公共资源放进 `items`）；`issues` 数组用于自动生成标注图与 HTML/Markdown 报告，请只放上方「已开启的 P0/P1 项」（漏切、切图/基准图差异、拼写/命名冲突、程序字与切图差异；严禁放入半透明效果、temporary 命名、效果图固有错字/审美、已关闭的 0px 贴边与九宫格不对称）：
{
  "overall_verdict": "approve" | "needs_review" | "ignore",
  "overall_risk": "low" | "medium" | "high",
  "batch_summary": "一句到两句中文验收总评",
  "missing_assets": ["P0 漏切/缺图简述（无则 []）"],
  "consistency_issues": ["P1 文件名拼写/命名冲突/标注差异简述（无则 []）"],
  "recommendations": ["可选的精简提醒（无则 []）"],
  "art_feedback": "整理好的可直接发给美术的精简整改清单（仅含 P0/P1，全部通过则为空字符串）",
  "issues": [
    {
      "severity": "p0" | "p1",
      "category": "missing_slice" | "wrong_slice" | "edge_clipping_0px" | "naming_typo" | "transparent_waste" | "nine_slice" | "text_spec_conflict" | "other",
      "module_path": "所属子目录相对路径",
      "target_path": "问题切图的准确 rel_path（纯漏切找不到对应切图时为空字符串）",
      "reference_path": "对应的效果图/标注图 rel_path（纯命名拼写类可为空字符串；漏切或视觉差异类必填）",
      "title": "简短标题（25字以内，如：缺少通用弹窗底板切图）",
      "detail": "客观具体的视觉问题描述（面向美术，不写程序逻辑）",
      "fix_action": "明确告诉美术怎么改（如：请补切该底板 PNG 并放入 General 目录）",
      "target_boxes": [{"x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3, "label": "仅视觉/裁切/破损类填写，纯命名拼写类置空 []"}],
      "reference_boxes": [{"x": 0.2, "y": 0.4, "w": 0.25, "h": 0.15, "label": "须结合OCR/像素坐标精准定位，纯命名拼写类置空 []"}]
    }
  ],
  "items": [
    {
      "rel_path": "必须与上面待审切图清单中的相对路径完全一致",
      "verdict": "approve" | "needs_review" | "ignore",
      "risk": "low" | "medium" | "high",
      "summary": "针对该文件的简明中文结论",
      "findings": ["发现点1"],
      "suggested_note": "可选提醒，无则为空字符串",
      "annotations": [],
      "resolved_annotation_ids": [],
      "suggested_tags": []
    }
  ]
}
"#,
    );

    let use_stream = on_stream.is_some();
    let (args, stdin_payload) = build_workspace_agent_invocation_with_dirs(
        tool,
        &profile,
        &workspace,
        &brief,
        &extra_readonly_dirs,
        use_stream,
    )?;

    if let Some(cb) = on_stream {
        let shared_suffix = if staged_shared_count > 0 {
            format!(" · {} 张公共复用件", staged_shared_count)
        } else {
            String::new()
        };
        let linked_suffix = if linked_active_count > 0 {
            format!(" · {} 个关联参考工程", linked_active_count)
        } else {
            String::new()
        };
        let effort_suffix = normalize_effort_for_tool(tool, &profile.reasoning_effort)
            .map(|e| format!(" · 思考: {}", e))
            .unwrap_or_default();
        cb(make_stream_event(
            "status",
            format!(
                "已挂载只读审核工作区 [{}]（{} 张基准图 · {} 张待审切图{}{}，单会话全局上下文），正在启动 {} ({}{})...",
                dir_display,
                staged_ref_count,
                staged_slice_count.max(target_entries.len()),
                shared_suffix,
                linked_suffix,
                tool.display_name(),
                model_used,
                effort_suffix
            ),
            None,
            None,
        ));
    }

    let ws_timeout = cfg
        .timeout_secs
        .max(180)
        .saturating_add(((target_entries.len() + ref_entries.len()) as u64) * 12)
        .min(900);
    let run_res = run_with_timeout_streaming(
        &exe,
        &args,
        Some(&workspace),
        stdin_payload.as_deref(),
        ws_timeout,
        if use_stream {
            stream_mode_for_tool(tool)
        } else {
            CliStreamMode::PlainText
        },
        cancel,
        on_stream,
    );
    let _ = fs::remove_dir_all(&workspace);

    let (ok, stdout, stderr, duration_ms, execution_log) = run_res?;
    if !ok && stdout.trim().is_empty() {
        let msg = format!(
            "{} 工作区目录审核执行失败: {}",
            tool.display_name(),
            stderr.trim().chars().take(500).collect::<String>()
        );
        return Err(VaultError::Internal(msg));
    }

    let raw_output = if stdout.trim().is_empty() {
        stderr
    } else {
        stdout
    };

    Ok(persist_directory_review_outcome(
        engine,
        project_id,
        target_entries,
        cfg,
        tool,
        model_used,
        duration_ms,
        raw_output,
        execution_log,
    ))
}

/// Run a directory-level holistic Agent review on a chunk of `RevisionEntry` items from a snapshot.
/// Automatically anchors directory reference/mockup/spec images, includes skipped/sibling directory
/// entries and repository shared assets as read-only context, and extracts both directory-level
/// findings (missing slices, consistency issues, artist feedback) and per-file review records.
#[allow(clippy::too_many_arguments)]
pub fn run_agent_review_for_directory_chunk(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    dir_path: &str,
    chunk_entries: &[&RevisionEntry],
    all_dir_entries: &[&RevisionEntry],
    all_revision_entries: &[RevisionEntry],
    extra_instruction: &str,
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
) -> Result<DirectoryChunkOutcome> {
    run_agent_review_for_directory_chunk_with_stream(
        engine,
        project_id,
        project_name,
        dir_path,
        chunk_entries,
        all_dir_entries,
        all_revision_entries,
        extra_instruction,
        cfg,
        override_tool,
        override_model,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn run_agent_review_for_directory_chunk_with_stream(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    dir_path: &str,
    chunk_entries: &[&RevisionEntry],
    all_dir_entries: &[&RevisionEntry],
    all_revision_entries: &[RevisionEntry],
    extra_instruction: &str,
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Result<DirectoryChunkOutcome> {
    let collected = collect_directory_references(dir_path, all_dir_entries, all_revision_entries, None);
    let default_std = crate::models::ReviewStandardConfig::default();
    run_agent_review_for_directory_chunk_with_refs_and_stream(
        engine,
        project_id,
        project_name,
        dir_path,
        chunk_entries,
        &collected.refs,
        all_dir_entries,
        all_revision_entries,
        &[],
        &default_std,
        None,
        "",
        extra_instruction,
        cfg,
        override_tool,
        override_model,
        cancel,
        on_stream,
    )
}

/// Module-anchored chunked directory review runner (used by non-tool CLIs like OMP/Pi or when
/// user explicitly selects Chunked mode). Always attaches the module's own + matched parent
/// reference/annotation sheets (up to 12) and passes previous-batch continuity context.
#[allow(clippy::too_many_arguments)]
pub fn run_agent_review_for_directory_chunk_with_refs_and_stream(
    engine: &VaultEngine,
    project_id: &str,
    project_name: &str,
    dir_path: &str,
    chunk_entries: &[&RevisionEntry],
    chunk_ref_entries: &[&RevisionEntry],
    all_dir_entries: &[&RevisionEntry],
    all_revision_entries: &[RevisionEntry],
    linked_projects: &[LinkedProjectConfig],
    review_standard: &crate::models::ReviewStandardConfig,
    precheck: Option<&crate::review_precheck::PrecheckResult>,
    prev_batch_context: &str,
    extra_instruction: &str,
    cfg: &AgentReviewConfig,
    override_tool: Option<AgentToolKind>,
    override_model: Option<&str>,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> Result<DirectoryChunkOutcome> {
    let tool = override_tool.unwrap_or(cfg.active_tool);
    let mut profile = cfg
        .profiles
        .get(tool.as_str())
        .cloned()
        .unwrap_or_default();
    if let Some(m) = override_model {
        if !m.trim().is_empty() {
            profile.model = m.trim().to_string();
        }
    }
    let model_used = if profile.model.trim().is_empty() {
        "default".to_string()
    } else {
        profile.model.trim().to_string()
    };

    let exe = resolve_executable(tool, Some(&profile.executable_path)).ok_or_else(|| {
        VaultError::NotFound(format!(
            "未找到 {} 可执行程序，请先在「全局设置 → Agent 审核」中检查安装状态或配置路径",
            tool.display_name()
        ))
    })?;

    let staging = std::env::temp_dir().join(format!("artvault-dir-review-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging)?;

    let mut all_staged_images: Vec<String> = Vec::new();
    let mut item_blocks = String::new();
    let need_tool_read = matches!(tool, AgentToolKind::Claude | AgentToolKind::Agy);
    let mut ref_files_in_chunk: Vec<String> = Vec::new();
    let chunk_path_set: std::collections::HashSet<&str> =
        chunk_entries.iter().map(|e| e.rel_path.as_str()).collect();
    let ref_path_set: std::collections::HashSet<&str> =
        chunk_ref_entries.iter().map(|e| e.rel_path.as_str()).collect();

    // Stage module-matched reference/annotation images FIRST so models inspect them before slices
    let mut extra_ref_block = String::new();
    let mut ref_idx = 0usize;
    if cfg.attach_images {
        for &entry in chunk_ref_entries {
            if chunk_path_set.contains(entry.rel_path.as_str()) {
                continue;
            }
            if ref_idx >= 12 {
                break;
            }
            ref_idx += 1;
            let dest = format!("ref_{:02}.png", ref_idx);
            let dim = entry
                .meta
                .image
                .as_ref()
                .map(|i| format!(" ({}×{})", i.width, i.height))
                .unwrap_or_default();
            if let Some(f) = copy_entry_visual_for_staging(engine, entry, &staging, &dest, 2048) {
                all_staged_images.push(f.clone());
                if need_tool_read {
                    extra_ref_block.push_str(&format!(
                        "- `{}`{} (只读基准图: {})\n",
                        entry.rel_path,
                        dim,
                        staging.join(&f).display()
                    ));
                } else {
                    extra_ref_block.push_str(&format!(
                        "- `{}`{} (附带基准图: {})\n",
                        entry.rel_path, dim, f
                    ));
                }
            }
        }
    }

    for (idx, entry) in chunk_entries.iter().enumerate() {
        let num = idx + 1;
        let is_ref = ref_path_set.contains(entry.rel_path.as_str())
            || is_reference_asset(&entry.rel_path);
        if is_ref {
            ref_files_in_chunk.push(entry.rel_path.clone());
        }
        item_blocks.push_str(&format!(
            "\n#### [{:02}] `{}`{}\n",
            num,
            entry.rel_path,
            if is_ref { " 【★ 参考/标注基准图】" } else { "" }
        ));

        let mut staged_img_line: Option<String> = None;
        if cfg.attach_images {
            let edge_cap = if is_ref { 2048 } else { 1024 };
            let dest = format!("{:02}_asset.png", num);
            if let Some(f) = copy_entry_visual_for_staging(engine, entry, &staging, &dest, edge_cap)
            {
                all_staged_images.push(f.clone());
                staged_img_line = Some(if need_tool_read {
                    format!("- 审阅图片（只读查看）：{}", staging.join(&f).display())
                } else {
                    format!("- 附带图片：{}", f)
                });
            }
        }
        item_blocks.push_str(&format_entry_metadata_lines(
            engine,
            project_id,
            entry,
            staged_img_line.as_deref(),
        ));
    }

    let mut sibling_inventory: Vec<String> = Vec::new();
    for entry in all_dir_entries {
        if chunk_path_set.contains(entry.rel_path.as_str())
            || ref_path_set.contains(entry.rel_path.as_str())
        {
            continue;
        }
        let dim = entry
            .meta
            .image
            .as_ref()
            .map(|i| format!(" ({}×{})", i.width, i.height))
            .unwrap_or_default();
        if sibling_inventory.len() < 120 {
            sibling_inventory.push(format!("- `{}`{}", entry.rel_path, dim));
        }
    }

    // Inject lightweight text inventory of shared/common assets across the repository
    let shared_glob_set = compile_globs(&cfg.shared_asset_globs);
    let dir_path_set: std::collections::HashSet<&str> =
        all_dir_entries.iter().map(|e| e.rel_path.as_str()).collect();
    let mut shared_lines: Vec<String> = Vec::new();
    for entry in all_revision_entries {
        if dir_path_set.contains(entry.rel_path.as_str()) {
            continue;
        }
        if shared_glob_set.is_match(&entry.rel_path) {
            let dim = entry
                .meta
                .image
                .as_ref()
                .map(|i| format!(" ({}×{})", i.width, i.height))
                .unwrap_or_default();
            shared_lines.push(format!("- `{}`{}", entry.rel_path, dim));
            if shared_lines.len() >= 150 {
                break;
            }
        }
    }

    let effective_base = if cfg.base_prompt.trim().is_empty() {
        crate::models::DEFAULT_BASE_REVIEW_PROMPT
    } else {
        cfg.base_prompt.trim()
    };
    let dir_display = if dir_path.is_empty() {
        "(根目录)"
    } else {
        dir_path
    };

    let mut prompt = String::new();
    prompt.push_str(effective_base);
    prompt.push_str(&format!(
        "\n\n### 目录级模块整体验收任务（项目：{}，目标目录：`{}`，本批待审 {} 项，该目录共 {} 项）\n",
        project_name,
        dir_display,
        chunk_entries.len(),
        all_dir_entries.len()
    ));
    prompt.push_str(
        "请把目标目录作为一个完整的 UI/美术功能模块来做整体验收，严格遵守下方的 P0 / P1 / 禁止挑刺标准，重点关注：\n\
         1. **对照效果图 / 标注图查漏切（P0）与差异/导错（P0）**：先看【★ 核验基准图】，核对切图是否齐全、切图与基准图及效果图与标注图之间是否存在实质差异；仅作核验依据的基准图不要放进 `items`。\n\
         2. **P1 整改项**：严格按下方已开启项核对（默认核对文件名拼写/命名冲突、以及程序字规格与文字切图差异；禁止纠结 `open`/`close` 等方向语义，未开启的 0px 贴边、透明留白、九宫格不对称一律不要报）。\n\
         3. **避免越界误报**：美术效果图怎么设计我们就怎么用——绝不报半透明底图效果、`temporary` 临时命名、效果图固有内容/错字/审美、按钮显隐逻辑、纯多语言烤字、策划文案差异，以及已在「同目录」「仓库公共目录」「宿主工程」中存在的复用件。\n",
    );
    prompt.push_str(&crate::review_precheck::build_review_standard_prompt_section(
        review_standard,
        precheck,
    ));
    if !prev_batch_context.trim().is_empty() {
        prompt.push_str("\n### 前序批次已核查上下文摘要（避免重复误报，保持标准一致）\n");
        prompt.push_str(prev_batch_context.trim());
        prompt.push('\n');
    }
    if !extra_instruction.trim().is_empty() {
        prompt.push_str("\n### 本次目录审核特别要求\n");
        prompt.push_str(extra_instruction.trim());
        prompt.push('\n');
    }
    if need_tool_read && !all_staged_images.is_empty() {
        prompt.push_str("\n请使用你的读文件工具查看下面列出的本地图片进行视觉验收（不要修改任何文件）。\n");
    }
    if !ref_files_in_chunk.is_empty() {
        prompt.push_str(&format!(
            "\n> 本批内检测到的参考/标注基准图：{}\n",
            ref_files_in_chunk.join("、")
        ));
    }
    if !extra_ref_block.is_empty() {
        prompt.push_str("\n### 本模块配套核验基准图（仅作验收依据，无需输出在 items 中）\n");
        prompt.push_str(&extra_ref_block);
    }
    let chunk_ocr = collect_reference_ocr_results(engine, chunk_ref_entries, cfg, on_stream);
    let chunk_ocr_section =
        format_reference_ocr_section(&chunk_ocr, cfg.ocr.max_lines_in_prompt, false);
    if !chunk_ocr_section.is_empty() {
        prompt.push_str(&chunk_ocr_section);
    }
    prompt.push_str(&item_blocks);

    if !sibling_inventory.is_empty() {
        prompt.push_str(&format!(
            "\n### 同目录其余已有文件清单（共 {} 项，已跳过重审或分在其他批次，仅作完整性参考，无需输出在 items 中）\n",
            sibling_inventory.len()
        ));
        prompt.push_str(&sibling_inventory.join("\n"));
        prompt.push('\n');
    }

    if !shared_lines.is_empty() {
        prompt.push_str(&format!(
            "\n### 仓库已有公共资源清单（共列出 {} 项，仅作复用查重参考，无需输出在 items 中）\n",
            shared_lines.len()
        ));
        prompt.push_str(&shared_lines.join("\n"));
        prompt.push('\n');
    }

    let (linked_section, extra_readonly_dirs, _linked_count) =
        format_linked_projects_context(linked_projects);
    if !linked_section.is_empty() {
        prompt.push_str(&linked_section);
    }

    if !cfg.custom_prompt.trim().is_empty() {
        prompt.push_str("\n### 团队自定义审核规范\n");
        prompt.push_str(cfg.custom_prompt.trim());
        prompt.push('\n');
    }

    prompt.push_str(
        r#"
### 输出格式要求（系统解析用，请严格遵守）
请只返回一个合法的 JSON 对象（可用 ```json ``` 包裹），必须覆盖本批全部待审资源的准确 `rel_path`（不含上面的参考/跳过/公共清单）；`issues` 仅放真正需要美术处理的 P0/P1 项：
{
  "overall_verdict": "approve" | "needs_review" | "ignore",
  "overall_risk": "low" | "medium" | "high",
  "batch_summary": "一句到两句中文整目录验收总评",
  "missing_assets": ["P0 漏切/缺图简述（无则 []）"],
  "consistency_issues": ["P1 文件名拼写/命名冲突/标注差异简述（无则 []）"],
  "recommendations": ["可选精简提醒（无则 []）"],
  "art_feedback": "整理好的可直接发给美术的精简整改清单（仅含 P0/P1，全部通过则为空字符串）",
  "issues": [
    {
      "severity": "p0" | "p1",
      "category": "missing_slice" | "wrong_slice" | "edge_clipping_0px" | "naming_typo" | "transparent_waste" | "nine_slice" | "text_spec_conflict" | "other",
      "module_path": "所属子目录相对路径",
      "target_path": "问题切图 rel_path（漏切无对应文件时为空字符串）",
      "reference_path": "对应的效果图/标注图 rel_path（纯命名拼写类可为空字符串）",
      "title": "简短标题（25字以内）",
      "detail": "客观具体的视觉问题描述",
      "fix_action": "明确整改动作",
      "target_boxes": [{"x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3, "label": "仅视觉缺陷填写，纯命名拼写类置空 []"}],
      "reference_boxes": [{"x": 0.2, "y": 0.4, "w": 0.25, "h": 0.15, "label": "须精准定位，纯命名拼写类置空 []"}]
    }
  ],
  "items": [
    {
      "rel_path": "必须与上面待审列表中的相对路径完全一致",
      "verdict": "approve" | "needs_review" | "ignore",
      "risk": "low" | "medium" | "high",
      "summary": "针对该文件的简明中文结论",
      "findings": ["发现点1"],
      "suggested_note": "可选提醒，无则为空字符串",
      "annotations": [],
      "resolved_annotation_ids": [],
      "suggested_tags": []
    }
  ]
}
"#,
    );

    let use_stream = on_stream.is_some();
    let (args, stdin_payload) = build_agent_invocation_full(
        tool,
        &profile,
        &staging,
        &prompt,
        &all_staged_images,
        &extra_readonly_dirs,
        use_stream,
    )?;

    if let Some(cb) = on_stream {
        cb(make_stream_event(
            "status",
            format!(
                "已打包目录 [{}] 本批 {} 项切图与 {} 张基准图（共 {} 张图），正在启动 {} ({})...",
                dir_display,
                chunk_entries.len(),
                ref_idx,
                all_staged_images.len(),
                tool.display_name(),
                model_used
            ),
            None,
            None,
        ));
    }

    let chunk_timeout = cfg
        .timeout_secs
        .max(60)
        .saturating_add((chunk_entries.len() as u64) * 12)
        .min(600);
    let run_res = run_with_timeout_streaming(
        &exe,
        &args,
        Some(&staging),
        stdin_payload.as_deref(),
        chunk_timeout,
        if use_stream {
            stream_mode_for_tool(tool)
        } else {
            CliStreamMode::PlainText
        },
        cancel,
        on_stream,
    );
    let _ = fs::remove_dir_all(&staging);

    let (ok, stdout, stderr, duration_ms, execution_log) = run_res?;
    if !ok && stdout.trim().is_empty() {
        let msg = format!(
            "{} 目录审核执行失败: {}",
            tool.display_name(),
            stderr.trim().chars().take(500).collect::<String>()
        );
        return Err(VaultError::Internal(msg));
    }

    let raw_output = if stdout.trim().is_empty() {
        stderr
    } else {
        stdout
    };

    Ok(persist_directory_review_outcome(
        engine,
        project_id,
        chunk_entries,
        cfg,
        tool,
        model_used,
        duration_ms,
        raw_output,
        execution_log,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fenced_json_and_fallback_prose() {
        let fenced = "思考完毕，结果如下：\n```json\n{\"verdict\":\"approve\",\"risk\":\"low\",\"summary\":\"按钮颜色微调，无尺寸变化\",\"findings\":[\"色值变亮\",\"无锯齿\"],\"suggested_note\":\"可直接同步\"}\n```";
        let (v, r, s, f, n) = parse_agent_review_output(fenced);
        assert_eq!(v, AgentVerdict::Approve);
        assert_eq!(r, AgentRiskLevel::Low);
        assert_eq!(s, "按钮颜色微调，无尺寸变化");
        assert_eq!(f.len(), 2);
        assert_eq!(n, "可直接同步");

        let plain = "图片尺寸变化明显，建议人工核对九宫格边界。";
        let (v2, r2, s2, _, _) = parse_agent_review_output(plain);
        assert_eq!(v2, AgentVerdict::NeedsReview);
        assert_eq!(r2, AgentRiskLevel::Medium);
        assert!(s2.contains("图片尺寸变化"));

        let batch = r#"```json
{"batch_summary":"和风界面风格一致","items":[{"rel_path":"UI/a.png","verdict":"approve","risk":"low","summary":"OK","findings":[]},{"rel_path":"UI/b.png","verdict":"needs_review","risk":"high","summary":"文字贴边","findings":["右侧裁切"]}]}
```"#;
        let (bsum, bitems) = parse_agent_batch_output(batch).unwrap();
        assert_eq!(bsum, "和风界面风格一致");
        assert_eq!(bitems.len(), 2);
        assert_eq!(bitems[0].0, "UI/a.png");
        assert_eq!(bitems[1].1, AgentVerdict::NeedsReview);

        let chunks = group_paths_into_chunks(
            &[
                "a/1.png".into(),
                "a/2.png".into(),
                "a/3.png".into(),
                "b/1.png".into(),
                "b/2.png".into(),
            ],
            3,
        );
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].len(), 3);
        assert_eq!(chunks[1].len(), 2);

        // When total <= chunk_size (e.g. 5 <= 30) or chunk_size == 0, keep cross-dir items unified in 1 batch!
        let unified = group_paths_into_chunks(
            &["UI/theme_a/General/back.png".into(), "UI/theme_a/module_a/bg.png".into()],
            30,
        );
        assert_eq!(unified.len(), 1);
        assert_eq!(unified[0].len(), 2);
        assert!(is_reference_asset("UI/theme_a/module_a/界面效果图.png"));
        assert!(is_reference_asset("UI/theme_a/module_a/界面标注.png"));
        assert!(!is_reference_asset("UI/theme_a/module_a/mod_btn_ok.png"));

        let dir_json = r#"```json
{
  "overall_verdict": "needs_review",
  "overall_risk": "medium",
  "batch_summary": "示例模块整体完整，但存在 1 处命名笔误和 1 个疑似漏切态",
  "missing_assets": ["缺少按钮置灰态 mod_btn_action_disable.png"],
  "consistency_issues": ["mod_framl_avatar_selected.png 存在 frame 拼写笔误"],
  "recommendations": ["同步 Unity 前请与美术确认命名修正"],
  "art_feedback": "1. 修正 framl 拼写为 frame；2. 补切 action 按钮置灰态。",
  "items": [
    {"rel_path":"UI/theme_a/module_b/mod_btn_action.png","verdict":"approve","risk":"low","summary":"切图清晰","findings":[]},
    {"rel_path":"UI/theme_a/module_b/mod_framl_avatar_selected.png","verdict":"needs_review","risk":"medium","summary":"文件名拼写笔误","findings":["framl 应为 frame"]}
  ]
}
```"#;
        let parsed_dir = parse_agent_directory_output(dir_json).unwrap();
        assert_eq!(parsed_dir.overall_verdict, Some(AgentVerdict::NeedsReview));
        assert_eq!(parsed_dir.overall_risk, Some(AgentRiskLevel::Medium));
        assert_eq!(parsed_dir.missing_assets.len(), 1);
        assert_eq!(parsed_dir.consistency_issues.len(), 1);
        assert!(parsed_dir.art_feedback.contains("framl"));
        assert_eq!(parsed_dir.items.len(), 2);
        assert!(is_noise_asset_path("UI/a.png.meta"));
        assert!(!is_noise_asset_path("UI/a.png"));
    }

    #[test]
    fn parses_real_agent_model_configs() {
        // Codex models_cache.json + config.toml
        let codex_cache = r#"{
          "models": [
            {"slug":"gpt-hidden","display_name":"Hidden","visibility":"hide","priority":1},
            {"slug":"gpt-b","display_name":"GPT B","visibility":"list","priority":20},
            {"slug":"gpt-a","display_name":"GPT A","visibility":"list","priority":10}
          ]
        }"#;
        let codex_list = parse_codex_models_cache(codex_cache);
        assert_eq!(codex_list.len(), 2);
        assert_eq!(codex_list[0].id, "gpt-a");
        assert_eq!(codex_list[1].id, "gpt-b");

        let codex_toml = "model = \"gpt-default\"\n[profiles.fast]\nmodel = \"gpt-fast\"\n[other]\nmodel = \"ignore-me\"\n";
        let toml_models = parse_codex_config_toml_models(codex_toml);
        assert_eq!(toml_models, vec!["gpt-default".to_string(), "gpt-fast".to_string()]);

        // Claude settings.json
        let claude_json = r#"{
          "model": "vendor/model-1",
          "modelPicker": {
            "options": [
              {"label": "Model One", "model": "vendor/model-1"},
              {"label": "Model Two", "model": "vendor/model-2"}
            ]
          },
          "env": {
            "ANTHROPIC_DEFAULT_HAIKU_MODEL": "vendor/model-3"
          }
        }"#;
        let mut claude_list = Vec::new();
        parse_claude_settings_models(claude_json, &mut claude_list);
        assert_eq!(claude_list.len(), 3);
        assert_eq!(claude_list[0].id, "vendor/model-1");
        assert_eq!(claude_list[0].label, "Model One");
        assert_eq!(claude_list[2].id, "vendor/model-3");

        // OMP models.yml (skips image generation models)
        let omp_yml = r#"providers:
  gateway:
    api: openai-completions
    models:
      - contextWindow: 128000
        id: provider/chat-model
        name: Chat Model
      - api: openai-images
        id: provider/img-model
        kind: image
        name: Image Model
"#;
        let omp_list = parse_omp_models_yml(omp_yml);
        assert_eq!(omp_list.len(), 1);
        assert_eq!(omp_list[0].id, "gateway/provider/chat-model");
        assert_eq!(omp_list[0].label, "Chat Model");

        // Pi --list-models error output vs real table
        let pi_empty = "Warning: No models available. Use /login to log into a provider.\nNo models available. Use /login.\n";
        assert!(parse_pi_list_models(pi_empty).is_empty());

        let pi_table = "provider  model  context\nopenai    gpt-x  128k\nanthropic claude-x 200k\n";
        let pi_list = parse_pi_list_models(pi_table);
        assert_eq!(pi_list.len(), 2);
        assert_eq!(pi_list[0].id, "openai/gpt-x");
        assert_eq!(pi_list[1].id, "anthropic/claude-x");
    }

    #[test]
    fn agy_long_prompt_uses_staged_prompt_file_to_avoid_windows_cmdline_limit() {
        let dir = tempfile::tempdir().unwrap();
        let profile = AgentProfileConfig::default();
        let huge_prompt = "审核内容 ".repeat(5000); // > 20KB
        let (args, stdin) =
            build_agent_invocation(AgentToolKind::Agy, &profile, dir.path(), &huge_prompt, &[])
                .unwrap();
        assert!(stdin.is_none());
        assert!(dir.path().join("prompt.md").is_file());
        let p_flag_idx = args.iter().position(|a| a == "-p").unwrap();
        assert!(args[p_flag_idx + 1].len() < 1000);
        assert!(args.iter().any(|a| a == "--add-dir"));
    }

    #[test]
    fn streaming_parsers_extract_tool_events_text_deltas_and_vision_warning() {
        let dir = tempfile::tempdir().unwrap();
        let profile = AgentProfileConfig::default();
        let (agy_args, _) = build_agent_invocation_with_options(
            AgentToolKind::Agy,
            &profile,
            dir.path(),
            "test",
            &[],
            true,
        )
        .unwrap();
        assert!(agy_args.windows(2).any(|w| w == ["--output-format", "stream-json"]));

        let (codex_args, _) = build_agent_invocation_with_options(
            AgentToolKind::Codex,
            &profile,
            dir.path(),
            "test",
            &[],
            true,
        )
        .unwrap();
        assert!(codex_args.iter().any(|a| a == "--json"));

        // Verify agy stream-json parsing including tool call, vision-omitted warning, text delta & final result
        let mut st = StreamParseState::default();
        let trace = Mutex::new(Vec::new());
        let events = Mutex::new(Vec::<AgentStreamEvent>::new());
        let emit = |ev: AgentStreamEvent| events.lock().unwrap().push(ev);

        parse_agy_stream_line(
            r#"{"event":"init","init":{"model":"zy/agy-tui/gemini-4-hydrogen:xhigh"}}"#,
            &mut st,
            &trace,
            &emit,
        );
        parse_agy_stream_line(
            r#"{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"mcp_tools_read_file","tool_info":{"parameters":{"Path":"C:\\tmp\\01_asset.png"}}}}"#,
            &mut st,
            &trace,
            &emit,
        );
        parse_agy_stream_line(
            r#"{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","tool_name":"mcp_tools_read_file","duration_seconds":0.25,"tool_info":{"output":"[image png; omitted: unsupported in tool results by this model]"}}}"#,
            &mut st,
            &trace,
            &emit,
        );
        parse_agy_stream_line(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"{\"overall_verdict\":\"needs_review\"}"}}"#,
            &mut st,
            &trace,
            &emit,
        );
        parse_agy_stream_line(
            r#"{"event":"result","result":{"status":"SUCCESS","response":"{\"overall_verdict\":\"needs_review\"}\n","duration_seconds":3.2,"usage":{"total_tokens":12345}}}"#,
            &mut st,
            &trace,
            &emit,
        );

        let evs = events.into_inner().unwrap();
        assert!(evs.iter().any(|e| e.kind == "status" && e.text.contains("gemini-4-hydrogen")));
        assert!(evs.iter().any(|e| e.kind == "tool_start" && e.text.contains("01_asset.png")));
        assert!(evs.iter().any(|e| e.kind == "warning" && e.text.contains("剥离了图片像素")));
        assert!(evs.iter().any(|e| e.kind == "text_delta"));
        assert!(evs.iter().any(|e| e.kind == "usage" && e.total_tokens == Some(12345)));
        assert_eq!(st.final_response, "{\"overall_verdict\":\"needs_review\"}\n");
    }

    fn make_mock_image_entry(rel_path: &str, width: u32, height: u32) -> RevisionEntry {
        RevisionEntry {
            revision_id: "rev-1".into(),
            rel_path: rel_path.into(),
            sha256: format!("sha-{}", rel_path),
            size: 1024,
            source_mtime_ms: 0,
            storage_state: crate::models::StorageState::Stored,
            asset_kind: crate::models::AssetKind::Image,
            mime_type: "image/png".into(),
            meta: crate::models::AssetMeta {
                image: Some(crate::models::ImageMeta {
                    width,
                    height,
                    has_alpha: true,
                    color_type: "rgba8".into(),
                    format: "png".into(),
                    transparent_margin_pct: None,
                    has_preview: false,
                    dhash: None,
                    dominant_colors: Vec::new(),
                }),
                ..Default::default()
            },
            lint_warnings: Vec::new(),
            thumb_key: None,
            preview_key: None,
            review_status: None,
            human_note: String::new(),
            consumer_note: String::new(),
            last_consumer_note: None,
            agent_review: None,
            tags: Vec::new(),
            ignored_by_rule: false,
        }
    }

    #[test]
    fn smart_reference_detection_handles_keywords_pairs_fullscreen_and_parent_inheritance() {
        // Keyword precision (including 示意图 and avoiding English substring false positives)
        assert!(is_reference_asset("UI/废弃/游戏界面/弹窗示意图.png"));
        assert!(is_reference_asset("UI/shop/ui_mockup.png"));
        assert!(!is_reference_asset("UI/fx/character_special_fx.png"));
        assert!(!is_reference_asset("UI/shop/btn_preview.png"));

        let all_entries = vec![
            // character-all/growth: paired base mockup + annotation
            make_mock_image_entry("UI/和风/character-all/growth/角色-好感度提升.png", 900, 1200),
            make_mock_image_entry("UI/和风/character-all/growth/角色-好感度提升标注.png", 900, 1200),
            make_mock_image_entry("UI/和风/character-all/growth/growth_btn_ok.png", 200, 80),
            // gacha parent dir holds all reference sheets; subdirs hold slices
            make_mock_image_entry("UI/和风/gacha/抽卡-主界面-效果图.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/抽卡-主界面-标注.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/抽卡-确认弹窗.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/抽卡-确认弹窗-标注.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/抽卡-新角色获得.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/抽卡-奖池说明.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/抽卡-抽卡记录-标注.png", 1080, 2400),
            make_mock_image_entry("UI/和风/gacha/大厅背景.png", 1080, 2400),
            // gacha child subdirs
            make_mock_image_entry("UI/和风/gacha/抽卡-主界面/gacha_btn_10.png", 320, 112),
            make_mock_image_entry("UI/和风/gacha/抽卡-获得新角色/gacha_new_badge.png", 240, 80),
            make_mock_image_entry("UI/和风/gacha/抽卡-卡池说明  抽奖记录/gacha_tab_pool.png", 220, 72),
        ];

        // 1. Paired mockup in character-all/growth
        let growth_dir: Vec<&RevisionEntry> = all_entries
            .iter()
            .filter(|e| e.rel_path.starts_with("UI/和风/character-all/growth/"))
            .collect();
        let growth_refs = collect_directory_references(
            "UI/和风/character-all/growth",
            &growth_dir,
            &all_entries,
            None,
        );
        let growth_ref_paths: Vec<&str> = growth_refs.refs.iter().map(|e| e.rel_path.as_str()).collect();
        assert!(growth_ref_paths.contains(&"UI/和风/character-all/growth/角色-好感度提升.png"));
        assert!(growth_ref_paths.contains(&"UI/和风/character-all/growth/角色-好感度提升标注.png"));
        assert!(!growth_ref_paths.contains(&"UI/和风/character-all/growth/growth_btn_ok.png"));

        // 2. Full-screen background is NOT a reference sheet, while 抽卡-新角色获得.png IS
        let gacha_direct: Vec<&RevisionEntry> = all_entries
            .iter()
            .filter(|e| rel_dir_of(&e.rel_path) == "UI/和风/gacha")
            .collect();
        let bg_entry = all_entries.iter().find(|e| e.rel_path.ends_with("大厅背景.png")).unwrap();
        let new_char_entry = all_entries.iter().find(|e| e.rel_path.ends_with("抽卡-新角色获得.png")).unwrap();
        assert!(!is_reference_entry(bg_entry, &gacha_direct));
        assert!(is_reference_entry(new_char_entry, &gacha_direct));

        // 3. Parent-dir reference inheritance for 抽卡-主界面 (should NOT pull 确认弹窗)
        let main_dir: Vec<&RevisionEntry> = all_entries
            .iter()
            .filter(|e| e.rel_path.starts_with("UI/和风/gacha/抽卡-主界面/"))
            .collect();
        let main_refs = collect_directory_references(
            "UI/和风/gacha/抽卡-主界面",
            &main_dir,
            &all_entries,
            None,
        );
        let main_ref_paths: Vec<&str> = main_refs.refs.iter().map(|e| e.rel_path.as_str()).collect();
        assert!(main_ref_paths.contains(&"UI/和风/gacha/抽卡-主界面-效果图.png"));
        assert!(main_ref_paths.contains(&"UI/和风/gacha/抽卡-主界面-标注.png"));
        assert!(!main_ref_paths.contains(&"UI/和风/gacha/抽卡-确认弹窗-标注.png"));
        assert_eq!(main_refs.inherited_parent_paths.len(), 2);

        // 4. Reordered CJK overlap: 抽卡-获得新角色 inherits 抽卡-新角色获得.png
        let new_dir: Vec<&RevisionEntry> = all_entries
            .iter()
            .filter(|e| e.rel_path.starts_with("UI/和风/gacha/抽卡-获得新角色/"))
            .collect();
        let new_refs = collect_directory_references(
            "UI/和风/gacha/抽卡-获得新角色",
            &new_dir,
            &all_entries,
            None,
        );
        assert!(new_refs
            .refs
            .iter()
            .any(|e| e.rel_path == "UI/和风/gacha/抽卡-新角色获得.png"));

        // 5. Dual-topic folder: 抽卡-卡池说明  抽奖记录 inherits both 奖池说明 & 抽卡记录-标注
        let pool_dir: Vec<&RevisionEntry> = all_entries
            .iter()
            .filter(|e| e.rel_path.starts_with("UI/和风/gacha/抽卡-卡池说明  抽奖记录/"))
            .collect();
        let pool_refs = collect_directory_references(
            "UI/和风/gacha/抽卡-卡池说明  抽奖记录",
            &pool_dir,
            &all_entries,
            None,
        );
        let pool_paths: Vec<&str> = pool_refs.refs.iter().map(|e| e.rel_path.as_str()).collect();
        assert!(pool_paths.contains(&"UI/和风/gacha/抽卡-奖池说明.png"));
        assert!(pool_paths.contains(&"UI/和风/gacha/抽卡-抽卡记录-标注.png"));

        // 6. Module-isolated chunking never mixes sibling folders
        let mod_chunks = group_paths_by_module_chunks(
            &[
                "a/1.png".into(),
                "a/2.png".into(),
                "b/1.png".into(),
                "b/2.png".into(),
            ],
            10,
        );
        assert_eq!(mod_chunks.len(), 2);
        assert_eq!(mod_chunks[0], vec!["a/1.png", "a/2.png"]);
        assert_eq!(mod_chunks[1], vec!["b/1.png", "b/2.png"]);
    }

    #[test]
    fn workspace_agent_invocation_and_codex_image_stream_events() {
        let dir = tempfile::tempdir().unwrap();
        let profile = AgentProfileConfig::default();

        assert!(tool_supports_workspace_mode(AgentToolKind::Codex));
        assert!(tool_supports_workspace_mode(AgentToolKind::Claude));
        assert!(tool_supports_workspace_mode(AgentToolKind::Agy));
        assert!(!tool_supports_workspace_mode(AgentToolKind::Omp));
        assert!(!tool_supports_workspace_mode(AgentToolKind::Pi));

        // Codex workspace mode: uses -C <dir>, -s read-only, --json, and NO -i image flags
        let (codex_args, codex_stdin) = build_workspace_agent_invocation(
            AgentToolKind::Codex,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .unwrap();
        assert!(dir.path().join("REVIEW_BRIEF.md").is_file());
        assert!(codex_stdin.as_deref() == Some("# Brief"));
        assert!(codex_args.iter().any(|a| a == "--json"));
        assert!(codex_args.windows(2).any(|w| w == ["-s", "read-only"]));
        assert!(codex_args.iter().any(|a| a == "-C"));
        assert!(!codex_args.iter().any(|a| a == "-i"));

        // Claude workspace mode: read-only Read,Glob,Grep + --add-dir
        let (claude_args, _) = build_workspace_agent_invocation(
            AgentToolKind::Claude,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .unwrap();
        assert!(claude_args.iter().any(|a| a == "--add-dir"));
        assert!(claude_args
            .windows(2)
            .any(|w| w == ["--allowed-tools", "Read,Glob,Grep"]));

        // Agy workspace mode: compact -p pointer + --add-dir
        let (agy_args, agy_stdin) = build_workspace_agent_invocation(
            AgentToolKind::Agy,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .unwrap();
        assert!(agy_stdin.is_none());
        assert!(agy_args.iter().any(|a| a == "--add-dir"));
        assert!(agy_args.iter().any(|a| a.contains("REVIEW_BRIEF.md")));

        // OMP rejects workspace mode
        assert!(build_workspace_agent_invocation(
            AgentToolKind::Omp,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .is_err());

        // Codex view_image JSONL stream event emits tool_start/tool_done
        let mut st = StreamParseState::default();
        let trace = Mutex::new(Vec::new());
        let events = Mutex::new(Vec::<AgentStreamEvent>::new());
        let emit = |ev: AgentStreamEvent| events.lock().unwrap().push(ev);
        parse_codex_stream_line(
            r#"{"type":"item.started","item":{"id":"img_1","type":"view_image","path":"UI/和风/gacha/抽卡-主界面-标注.png"}}"#,
            &mut st,
            &trace,
            &emit,
        );
        parse_codex_stream_line(
            r#"{"type":"item.completed","item":{"id":"img_1","type":"view_image","path":"UI/和风/gacha/抽卡-主界面-标注.png"}}"#,
            &mut st,
            &trace,
            &emit,
        );
        let evs = events.into_inner().unwrap();
        assert!(evs
            .iter()
            .any(|e| e.kind == "tool_start" && e.text.contains("抽卡-主界面-标注.png")));
        assert!(evs
            .iter()
            .any(|e| e.kind == "tool_done" && e.text.contains("抽卡-主界面-标注.png")));
    }

    #[test]
    fn reasoning_effort_flags_and_codex_catalog_levels() {
        let dir = tempfile::tempdir().unwrap();
        let profile = AgentProfileConfig {
            executable_path: String::new(),
            model: "zy/agy-tui/gemini-4-neon".into(),
            reasoning_effort: "medium".into(),
            extra_args: String::new(),
        };

        // Codex standard + workspace mode pass `-c model_reasoning_effort="medium"`, `approval_policy="never"`, `mcp_servers={}`
        let (codex_args, _) = build_agent_invocation_with_options(
            AgentToolKind::Codex,
            &profile,
            dir.path(),
            "hello",
            &[],
            true,
        )
        .unwrap();
        assert!(codex_args
            .windows(2)
            .any(|w| w == ["-c", "model_reasoning_effort=\"medium\""]));
        assert!(codex_args
            .windows(2)
            .any(|w| w == ["-c", "approval_policy=\"never\""]));
        assert!(codex_args
            .windows(2)
            .any(|w| w == ["-c", "mcp_servers={}"]));

        let (codex_ws_args, _) = build_workspace_agent_invocation(
            AgentToolKind::Codex,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .unwrap();
        assert!(codex_ws_args
            .windows(2)
            .any(|w| w == ["-c", "model_reasoning_effort=\"medium\""]));

        // Claude, Agy, OMP, Pi all receive their native effort/thinking flag
        let (claude_args, _) = build_workspace_agent_invocation(
            AgentToolKind::Claude,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .unwrap();
        assert!(claude_args.windows(2).any(|w| w == ["--effort", "medium"]));

        let (agy_args, _) = build_workspace_agent_invocation(
            AgentToolKind::Agy,
            &profile,
            dir.path(),
            "# Brief",
            true,
        )
        .unwrap();
        assert!(agy_args.windows(2).any(|w| w == ["--effort", "medium"]));

        let (omp_args, _) = build_agent_invocation_with_options(
            AgentToolKind::Omp,
            &profile,
            dir.path(),
            "hello",
            &[],
            false,
        )
        .unwrap();
        assert!(omp_args.iter().any(|a| a == "--thinking=medium"));

        let (pi_args, _) = build_agent_invocation_with_options(
            AgentToolKind::Pi,
            &profile,
            dir.path(),
            "hello",
            &[],
            false,
        )
        .unwrap();
        assert!(pi_args.windows(2).any(|w| w == ["--thinking", "medium"]));

        // Codex catalog extracts supported_reasoning_levels & default_reasoning_level + config.toml catalog path
        let catalog_json = r#"{
          "models": [
            {
              "slug": "zy/agy-tui/gemini-4-neon",
              "display_name": "Gemini 4 Neon",
              "default_reasoning_level": "xhigh",
              "supported_reasoning_levels": [{"effort":"low"},{"effort":"medium"},{"effort":"high"},{"effort":"xhigh"}]
            }
          ]
        }"#;
        let parsed = parse_codex_models_cache(catalog_json);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].default_reasoning_level.as_deref(), Some("xhigh"));
        assert_eq!(parsed[0].reasoning_levels, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(
            parse_codex_config_toml_catalog_path("model_catalog_json = \"magpie-desktop-models.json\"\n").as_deref(),
            Some("magpie-desktop-models.json")
        );
    }

    #[test]
    fn linked_projects_context_and_readonly_cli_dir_mounting() {
        let ws = tempfile::tempdir().unwrap();
        let linked_dir = tempfile::tempdir().unwrap();
        let linked_path = linked_dir.path().to_string_lossy().to_string();

        let items = vec![
            LinkedProjectConfig {
                name: "Daifugo-Client".into(),
                path: linked_path.clone(),
                role: "client_code".into(),
                note: "UI 代码与规范".into(),
                ai_readonly: true,
            },
            LinkedProjectConfig {
                name: "HiddenRepo".into(),
                path: ws.path().to_string_lossy().to_string(),
                role: "other".into(),
                note: String::new(),
                ai_readonly: false,
            },
        ];

        let (section, extra_dirs, active_count) = format_linked_projects_context(&items);
        assert_eq!(active_count, 1);
        assert_eq!(extra_dirs.len(), 1);
        assert!(section.contains("Daifugo-Client"));
        assert!(section.contains("客户端代码工程"));
        assert!(!section.contains("HiddenRepo"));

        let profile = AgentProfileConfig::default();

        // Claude & Agy receive `--add-dir <linked_dir>` in addition to workspace dir
        let (claude_args, _) = build_workspace_agent_invocation_with_dirs(
            AgentToolKind::Claude,
            &profile,
            ws.path(),
            "# Brief",
            &extra_dirs,
            true,
        )
        .unwrap();
        assert!(claude_args.iter().any(|a| a == &linked_path));

        let (agy_args, _) = build_workspace_agent_invocation_with_dirs(
            AgentToolKind::Agy,
            &profile,
            ws.path(),
            "# Brief",
            &extra_dirs,
            true,
        )
        .unwrap();
        assert!(agy_args.iter().any(|a| a == &linked_path));

        // Codex MUST stay strictly read-only without `--add-dir` (which grants write access in Codex)
        let (codex_args, _) = build_workspace_agent_invocation_with_dirs(
            AgentToolKind::Codex,
            &profile,
            ws.path(),
            "# Brief",
            &extra_dirs,
            true,
        )
        .unwrap();
        assert!(codex_args.windows(2).any(|w| w == ["-s", "read-only"]));
        assert!(!codex_args.iter().any(|a| a == "--add-dir"));

        // Backwards-compatible ProjectConfig JSON deserialization
        let legacy: crate::models::ProjectConfig = serde_json::from_str("{}").unwrap();
        assert!(legacy.linked_projects.is_empty());
        let mut cfg = legacy;
        cfg.linked_projects = items;
        let roundtrip: crate::models::ProjectConfig =
            serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        assert_eq!(roundtrip.linked_projects.len(), 2);
        assert_eq!(roundtrip.linked_projects[0].name, "Daifugo-Client");
    }

    #[test]
    fn workspace_submodule_planner_splits_multi_module_dirs_and_preserves_nested_subfolders() {
        let mut entries = Vec::new();
        // 3 submodules with 20 total slices (>16) so planner splits by direct child folder
        for i in 0..8 {
            entries.push(make_mock_image_entry(
                &format!("UI/和风/character-all/character/char_icon_{:02}.png", i),
                128,
                128,
            ));
        }
        for i in 0..6 {
            entries.push(make_mock_image_entry(
                &format!("UI/和风/character-all/growth/growth_btn_{:02}.png", i),
                200,
                80,
            ));
        }
        // Nested subfolder inside growth MUST stay grouped with growth!
        for i in 0..4 {
            entries.push(make_mock_image_entry(
                &format!("UI/和风/character-all/growth/growth_UP/up_star_{:02}.png", i),
                64,
                64,
            ));
        }
        for i in 0..4 {
            entries.push(make_mock_image_entry(
                &format!("UI/和风/character-all/skin/skin_tab_{:02}.png", i),
                240,
                80,
            ));
        }
        // Reference sheets in each submodule + nested growth_UP
        entries.push(make_mock_image_entry("UI/和风/character-all/character/角色主页效果图.png", 1080, 2400));
        entries.push(make_mock_image_entry("UI/和风/character-all/growth/好感度标注.png", 1080, 2400));
        entries.push(make_mock_image_entry("UI/和风/character-all/growth/growth_UP/突破标注.png", 1080, 2400));
        entries.push(make_mock_image_entry("UI/和风/character-all/skin/皮肤界面效果图.png", 1080, 2400));

        let all_refs: Vec<&RevisionEntry> = entries
            .iter()
            .filter(|e| is_reference_asset(&e.rel_path))
            .collect();
        let all_targets: Vec<&RevisionEntry> = entries
            .iter()
            .filter(|e| !is_reference_asset(&e.rel_path))
            .collect();
        let all_dir: Vec<&RevisionEntry> = entries.iter().collect();

        let plans = plan_workspace_submodules(
            "UI/和风/character-all",
            &all_targets,
            &all_refs,
            &[],
            &all_dir,
        );
        assert_eq!(plans.len(), 3);
        let growth = plans.iter().find(|p| p.label == "growth").unwrap();
        assert_eq!(growth.target_entries.len(), 10); // 6 in growth + 4 in growth/growth_UP
        assert_eq!(growth.ref_entries.len(), 2); // 好感度标注 + growth_UP/突破标注
        let skin = plans.iter().find(|p| p.label == "skin").unwrap();
        assert_eq!(skin.target_entries.len(), 4);
        assert_eq!(skin.ref_entries.len(), 1);
    }
}
