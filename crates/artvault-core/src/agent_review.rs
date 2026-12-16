use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::error::{Result, VaultError};
use crate::lint::compile_globs;
use crate::models::{
    AgentApplyMode, AgentModelOption, AgentProfileConfig, AgentReviewConfig, AgentReviewRecord,
    AgentRiskLevel, AgentTestResult, AgentToolKind, AgentToolStatus, AgentVerdict,
    AssetAnnotation, ChangeType, CreateAnnotationRequest, DiffItem, ReviewStatus,
    ReviewUpdateRequest, RevisionEntry,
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
    cmd
}

/// Run a command with optional stdin input and hard timeout, capturing UTF-8 stdout + stderr cleanly.
fn run_with_timeout(
    exe_path: &Path,
    args: &[String],
    cwd: Option<&Path>,
    stdin_text: Option<&str>,
    timeout_secs: u64,
) -> Result<(bool, String, String, u64)> {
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

    // Drain stdout/stderr on background threads to avoid pipe deadlock on large outputs
    let stdout_handle = child.stdout.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::Read::read_to_end(&mut s, &mut buf);
            String::from_utf8_lossy(&buf).to_string()
        })
    });
    let stderr_handle = child.stderr.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::Read::read_to_end(&mut s, &mut buf);
            String::from_utf8_lossy(&buf).to_string()
        })
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(10));
    let exit_ok = loop {
        match child.try_wait()? {
            Some(status) => break status.success(),
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(VaultError::Internal(format!(
                        "Agent 审核执行超时（超过 {} 秒），可在设置中调大超时或更换更快的模型",
                        timeout_secs
                    )));
                }
                std::thread::sleep(Duration::from_millis(80));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok((exit_ok, stdout, stderr, start.elapsed().as_millis() as u64))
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

fn push_unique_model(out: &mut Vec<AgentModelOption>, id: &str, label: &str) {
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
        return;
    }
    out.push(AgentModelOption {
        id: clean_id.to_string(),
        label: final_label.to_string(),
    });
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
    let mut rows: Vec<(i64, usize, String, String)> = Vec::new();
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
        rows.push((priority, idx, slug.to_string(), display_name.to_string()));
    }
    rows.sort_by_key(|(prio, idx, _, _)| (*prio, *idx));
    let mut out = Vec::new();
    for (_, _, slug, label) in rows {
        push_unique_model(&mut out, &slug, &label);
    }
    out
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

    let mut out = Vec::new();
    if let Ok(raw_cache) = fs::read_to_string(dir.join("models_cache.json")) {
        out = parse_codex_models_cache(&raw_cache);
    }
    if let Ok(raw_toml) = fs::read_to_string(dir.join("config.toml")) {
        let cfg_models = parse_codex_config_toml_models(&raw_toml);
        // Ensure configured default/profile models are present (prepend top-level default if missing)
        for (i, m) in cfg_models.into_iter().enumerate() {
            if !out.iter().any(|x| x.id == m) {
                let item = AgentModelOption {
                    id: m.clone(),
                    label: m,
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
    let model = profile.model.trim();
    let extras = split_extra_args(&profile.extra_args);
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
            args.push("exec".into());
            args.push("--skip-git-repo-check".into());
            args.push("--ephemeral".into());
            args.push("--color".into());
            args.push("never".into());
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
            args.push("text".into());
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            if !staged_images.is_empty() {
                args.push("--add-dir".into());
                args.push(staging_dir.to_string_lossy().to_string());
                args.push("--allowed-tools".into());
                args.push("Read".into());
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
            args.push("text".into());
            args.push("--disable-slash-commands".into());
            args.push("--dangerously-skip-permissions".into());
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let use_prompt_file = prompt.len() > 2000 || !staged_images.is_empty();
            if use_prompt_file {
                let prompt_file = staging_dir.join("prompt.md");
                fs::write(&prompt_file, prompt)?;
                args.push("--add-dir".into());
                args.push(staging_dir.to_string_lossy().to_string());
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

    let prompt = build_review_prompt(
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

    let (args, stdin_payload) =
        build_agent_invocation(tool, &profile, &staging, &prompt, &staged_images)?;

    let run_res = run_with_timeout(
        &exe,
        &args,
        Some(&staging),
        stdin_payload.as_deref(),
        cfg.timeout_secs.max(15),
    );
    let _ = fs::remove_dir_all(&staging);

    let (ok, stdout, stderr, duration_ms) = run_res?;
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

/// Identify design reference / mockup / spec images (e.g. `效果图`, `标注`, `说明`, `规范`, `参考`).
pub fn is_reference_asset(rel_path: &str) -> bool {
    let fname = rel_path
        .rsplit('/')
        .next()
        .unwrap_or(rel_path)
        .to_lowercase();
    const KEYWORDS: &[&str] = &[
        "效果图",
        "标注",
        "说明",
        "规范",
        "参考",
        "设计稿",
        "mockup",
        "spec",
        "wireframe",
        "layout",
    ];
    KEYWORDS.iter().any(|k| fname.contains(k))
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
    if items.len() <= 1 {
        if let Some(&single) = items.first() {
            let res = run_agent_review_for_item(
                engine,
                project_id,
                project_name,
                single,
                cfg,
                override_tool,
                override_model,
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
         2. **跨目录与成套关联**：检查成套序列切图（如 lv1~lv4 等级框）、配对元件（如 track+fill、bg+icon）、临时占位图（如 temporary/临时，需在 findings 和 suggested_note 中提醒后续替换），以及跨目录公共资源与业务界面之间的配合。\n\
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

    let (args, stdin_payload) =
        build_agent_invocation(tool, &profile, &staging, &prompt, &all_staged_images)?;

    let chunk_timeout = cfg
        .timeout_secs
        .max(60)
        .saturating_add((items.len() as u64) * 12)
        .min(600);
    let run_res = run_with_timeout(&exe, &args, Some(&staging), stdin_payload.as_deref(), chunk_timeout);
    let _ = fs::remove_dir_all(&staging);

    let (ok, stdout, stderr, duration_ms) = run_res?;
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
    pub items: Vec<(String, AgentVerdict, AgentRiskLevel, String, Vec<String>, String)>,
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
    pub duration_ms: u64,
    pub item_results: Vec<(String, std::result::Result<AgentReviewRecord, String>)>,
}

fn copy_entry_visual_for_staging(
    engine: &VaultEngine,
    entry: &RevisionEntry,
    staging_dir: &Path,
    dest_name: &str,
    max_edge: u32,
) -> Option<String> {
    let vault_root = engine.vault_root();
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
    None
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

    for (idx, entry) in chunk_entries.iter().enumerate() {
        let num = idx + 1;
        let is_ref = is_reference_asset(&entry.rel_path);
        if is_ref {
            ref_files_in_chunk.push(entry.rel_path.clone());
        }
        item_blocks.push_str(&format!(
            "\n#### [{:02}] `{}`{}\n",
            num,
            entry.rel_path,
            if is_ref { " 【★ 参考/标注基准图】" } else { "" }
        ));
        let dim = entry
            .meta
            .image
            .as_ref()
            .map(|i| format!("{}×{}", i.width, i.height))
            .unwrap_or_else(|| "-".into());
        item_blocks.push_str(&format!(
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
        if let Some(psd) = &entry.meta.psd {
            item_blocks.push_str(&format!(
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
            item_blocks.push_str(&format!("- 体检告警：{}\n", ws.join("; ")));
        }
        if !entry.human_note.is_empty() {
            item_blocks.push_str(&format!("- 人工备注：{}\n", entry.human_note));
        }
        if let Some(prev) = &entry.last_consumer_note {
            item_blocks.push_str(&format!("- 历史 Unity 路径：{}\n", prev));
        }

        if cfg.attach_images {
            let edge_cap = if is_ref { 1600 } else { 1024 };
            let dest = format!("{:02}_asset.png", num);
            if let Some(f) = copy_entry_visual_for_staging(engine, entry, &staging, &dest, edge_cap)
            {
                all_staged_images.push(f.clone());
                if need_tool_read {
                    item_blocks.push_str(&format!(
                        "- 审阅图片（只读查看）：{}\n",
                        staging.join(&f).display()
                    ));
                } else {
                    item_blocks.push_str(&format!("- 附带图片：{}\n", f));
                }
            }
        }
    }

    // Attach reference/spec images from the same directory that weren't in this chunk (e.g. skipped already-reviewed or split chunk)
    let mut extra_ref_block = String::new();
    let mut sibling_inventory: Vec<String> = Vec::new();
    let mut ref_idx = 0usize;
    for entry in all_dir_entries {
        if chunk_path_set.contains(entry.rel_path.as_str()) {
            continue;
        }
        let dim = entry
            .meta
            .image
            .as_ref()
            .map(|i| format!(" ({}×{})", i.width, i.height))
            .unwrap_or_default();
        if cfg.attach_images && is_reference_asset(&entry.rel_path) && ref_idx < 6 {
            ref_idx += 1;
            let dest = format!("ref_{:02}.png", ref_idx);
            if let Some(f) = copy_entry_visual_for_staging(engine, entry, &staging, &dest, 1600) {
                all_staged_images.push(f.clone());
                if need_tool_read {
                    extra_ref_block.push_str(&format!(
                        "- `{}`{} (只读参考图: {})\n",
                        entry.rel_path,
                        dim,
                        staging.join(&f).display()
                    ));
                } else {
                    extra_ref_block.push_str(&format!(
                        "- `{}`{} (附带参考图: {})\n",
                        entry.rel_path, dim, f
                    ));
                }
                continue;
            }
        }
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
        "请把目标目录作为一个完整的 UI/美术功能模块来做整体验收，重点关注以下 4 个维度：\n\
         1. **对照效果图 / 标注图查漏切**：先查看本目录内的【★ 参考/标注基准图】（效果图、标注图、说明图），再核对所有切图是否覆盖界面核心元件，标注出明显缺失的切图或状态；参考/标注图本身不需要进 Unity，通常应判 `ignore`（注明设计参考图）。\n\
         2. **成套完整性与命名一致性**：检查按钮多态（如 normal/click/selected/disable）、序列分级（如 lv1~lv4）、配对元件（如 track+fill、on+off）是否齐套；留意命名拼写笔误（例如 frame 错拼、大小写/分隔符不统一）和临时占位图（temporary/临时）。\n\
         3. **切图工程规范**：结合下方自动体检告警，评估 4× 对齐、非偶数尺寸、超大分辨率/体积、边缘裁切或透明留白风险。\n\
         4. **避免误报公共复用件或已审兄弟文件**：如果效果图里的通用底板/按钮已在下方「同目录其余已有文件」或「仓库已有公共资源清单」中出现，属于正常复用或已存在切图，请勿误报漏切。\n",
    );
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
        prompt.push_str("\n### 同目录共享参考/标注图（仅作基准参考，无需输出在 items 中）\n");
        prompt.push_str(&extra_ref_block);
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

    if !cfg.custom_prompt.trim().is_empty() {
        prompt.push_str("\n### 团队自定义审核规范\n");
        prompt.push_str(cfg.custom_prompt.trim());
        prompt.push('\n');
    }

    prompt.push_str(
        r#"
### 输出格式要求（系统解析用，请严格遵守）
请只返回一个合法的 JSON 对象（可用 ```json ``` 包裹），必须覆盖本批全部待审资源的准确 `rel_path`（不含上面的参考/跳过/公共清单）：
{
  "overall_verdict": "approve" | "needs_review" | "ignore",
  "overall_risk": "low" | "medium" | "high",
  "batch_summary": "一句到两句中文整目录验收总评",
  "missing_assets": ["对照效果图疑似漏切或缺失状态的元件（无则为空数组 []）"],
  "consistency_issues": ["命名拼写笔误、同系列尺寸/风格不齐、临时占位图等问题（无则为空数组 []）"],
  "recommendations": ["给 UI 开发或后续 Unity 同步的整体建议（无则为空数组 []）"],
  "art_feedback": "整理好的可直接发给美术的简明整改反馈清单（若全部通过无需整改则为空字符串）",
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

    let (args, stdin_payload) =
        build_agent_invocation(tool, &profile, &staging, &prompt, &all_staged_images)?;

    let chunk_timeout = cfg
        .timeout_secs
        .max(60)
        .saturating_add((chunk_entries.len() as u64) * 12)
        .min(600);
    let run_res = run_with_timeout(&exe, &args, Some(&staging), stdin_payload.as_deref(), chunk_timeout);
    let _ = fs::remove_dir_all(&staging);

    let (ok, stdout, stderr, duration_ms) = run_res?;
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

    let parsed_opt = parse_agent_directory_output(&raw_output);
    let mut item_results = Vec::with_capacity(chunk_entries.len());
    let per_item_ms = duration_ms / (chunk_entries.len().max(1) as u64);

    if let Some(parsed) = parsed_opt {
        for entry in chunk_entries {
            let matched = parsed.items.iter().find(|p| p.0 == entry.rel_path).or_else(|| {
                let fname = entry.rel_path.rsplit('/').next().unwrap_or(&entry.rel_path);
                parsed
                    .items
                    .iter()
                    .find(|p| p.0.rsplit('/').next().unwrap_or(&p.0) == fname)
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

        Ok(DirectoryChunkOutcome {
            tool_used: tool.as_str().to_string(),
            model_used,
            overall_verdict: parsed.overall_verdict,
            overall_risk: parsed.overall_risk,
            summary: parsed.summary,
            missing_assets: parsed.missing_assets,
            consistency_issues: parsed.consistency_issues,
            recommendations: parsed.recommendations,
            art_feedback: parsed.art_feedback,
            duration_ms,
            item_results,
        })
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
        for entry in chunk_entries {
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
        Ok(DirectoryChunkOutcome {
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
            duration_ms,
            item_results,
        })
    }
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
}
