use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use vexel_kernel::{KernelError, KernelResult};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Disable terminal title/statusLine hooks in headless `agy` invocations so stdout stays pure JSON/text.
pub const AGY_HEADLESS_SETTINGS: &str = r#"{"title":null,"statusLine":null}"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentToolKind {
    Omp,
    Codex,
    Claude,
    Pi,
    #[default]
    Agy,
}

impl AgentToolKind {
    pub fn all() -> &'static [AgentToolKind] {
        &[
            AgentToolKind::Agy,
            AgentToolKind::Codex,
            AgentToolKind::Claude,
            AgentToolKind::Omp,
            AgentToolKind::Pi,
        ]
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            AgentToolKind::Omp => "omp",
            AgentToolKind::Codex => "codex",
            AgentToolKind::Claude => "claude",
            AgentToolKind::Pi => "pi",
            AgentToolKind::Agy => "agy",
        }
    }

    pub fn display_name(&self) -> &'static str {
        match self {
            AgentToolKind::Omp => "OMP (Oh-My-Pi)",
            AgentToolKind::Codex => "Codex CLI",
            AgentToolKind::Claude => "Claude Code",
            AgentToolKind::Pi => "Pi Agent",
            AgentToolKind::Agy => "Antigravity (agy)",
        }
    }

    pub fn binary_names(&self) -> &'static [&'static str] {
        match self {
            AgentToolKind::Omp => &["omp"],
            AgentToolKind::Codex => &["codex"],
            AgentToolKind::Claude => &["claude"],
            AgentToolKind::Pi => &["pi"],
            AgentToolKind::Agy => &["agy"],
        }
    }

    pub fn supports_workspace_mode(&self) -> bool {
        matches!(
            self,
            AgentToolKind::Agy | AgentToolKind::Codex | AgentToolKind::Claude
        )
    }

    pub fn parse(raw: &str) -> KernelResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "omp" => Ok(AgentToolKind::Omp),
            "codex" => Ok(AgentToolKind::Codex),
            "claude" | "claude-code" => Ok(AgentToolKind::Claude),
            "pi" => Ok(AgentToolKind::Pi),
            "agy" | "antigravity" => Ok(AgentToolKind::Agy),
            other => Err(KernelError::InvalidArgument(format!(
                "不支持的 Agent CLI '{other}'（可选：agy / codex / claude / omp / pi）"
            ))),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProfileConfig {
    #[serde(default)]
    pub executable_path: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub reasoning_effort: String,
    #[serde(default)]
    pub extra_args: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentGlobalConfig {
    #[serde(default)]
    pub active_tool: AgentToolKind,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
    /// `"advisory"` | `"mark_rejected"` | `"auto_approve_low_risk"`
    #[serde(default = "default_writeback_mode")]
    pub writeback_mode: String,
    #[serde(default)]
    pub custom_prompt: String,
    #[serde(default)]
    pub profiles: BTreeMap<String, AgentProfileConfig>,
}

fn default_timeout_secs() -> u64 {
    240
}

fn default_writeback_mode() -> String {
    "advisory".to_string()
}

impl Default for AgentGlobalConfig {
    fn default() -> Self {
        Self {
            active_tool: AgentToolKind::Agy,
            timeout_secs: default_timeout_secs(),
            writeback_mode: default_writeback_mode(),
            custom_prompt: String::new(),
            profiles: BTreeMap::new(),
        }
    }
}

impl AgentGlobalConfig {
    pub fn profile_for(&self, tool: AgentToolKind) -> AgentProfileConfig {
        self.profiles
            .get(tool.as_str())
            .cloned()
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolStatus {
    pub tool: AgentToolKind,
    pub display_name: String,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub supports_workspace_mode: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    #[serde(default)]
    pub default_reasoning_level: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTestResult {
    pub ok: bool,
    pub tool: String,
    pub model: String,
    pub duration_ms: u64,
    pub output: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStreamEvent {
    pub run_id: String,
    pub kind: String, // "status" | "tool_start" | "tool_done" | "text_delta" | "usage" | "warning" | "stderr"
    pub text: String,
    pub tool_name: Option<String>,
    pub tokens: Option<u64>,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliStreamMode {
    PlainText,
    AgyStreamJson,
    ClaudeStreamJson,
    CodexJsonl,
}

pub fn stream_mode_for_tool(tool: AgentToolKind) -> CliStreamMode {
    match tool {
        AgentToolKind::Agy => CliStreamMode::AgyStreamJson,
        AgentToolKind::Claude => CliStreamMode::ClaudeStreamJson,
        AgentToolKind::Codex => CliStreamMode::CodexJsonl,
        AgentToolKind::Omp | AgentToolKind::Pi => CliStreamMode::PlainText,
    }
}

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

#[cfg(windows)]
fn find_in_path_windows(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let exts = [".exe", ".cmd", ".bat", ".com", ""];
    let has_ext = Path::new(bin).extension().is_some();

    let mut dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        let npm_dir = PathBuf::from(appdata).join("npm");
        if !dirs.iter().any(|d| d == &npm_dir) {
            dirs.push(npm_dir);
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local_bin = PathBuf::from(&local).join("Programs").join("Antigravity").join("bin");
        if local_bin.is_dir() && !dirs.iter().any(|d| d == &local_bin) {
            dirs.push(local_bin);
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let p = PathBuf::from(profile);
        for extra in [p.join(".local").join("bin"), p.join(".cargo").join("bin")] {
            if extra.is_dir() && !dirs.iter().any(|d| d == &extra) {
                dirs.push(extra);
            }
        }
    }

    for dir in dirs {
        if has_ext {
            let cand = dir.join(bin);
            if cand.is_file() {
                return Some(cand);
            }
        } else {
            for ext in exts {
                let cand = dir.join(format!("{bin}{ext}"));
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn find_in_path_unix(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(bin);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// Unwraps Windows npm `.cmd` shims (`"%dp0%\node.exe" "%dp0%\node_modules\...\cli.js" %*`)
/// so we spawn `node.exe` directly with `CREATE_NO_WINDOW` and zero cmd.exe escaping issues.
#[cfg(windows)]
fn resolve_npm_cmd_shim(cmd_path: &Path) -> Option<(PathBuf, PathBuf)> {
    let content = fs::read_to_string(cmd_path).ok()?;
    let parent = cmd_path.parent()?;
    for line in content.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.contains("%dp0%") && !trimmed.contains("%~dp0") {
            continue;
        }
        if !trimmed.contains("node_modules") {
            continue;
        }
        let mut tokens: Vec<&str> = Vec::new();
        let mut cur_start = None;
        let mut in_quotes = false;
        let bytes = trimmed.as_bytes();
        for (idx, &b) in bytes.iter().enumerate() {
            if b == b'"' {
                if in_quotes {
                    if let Some(s) = cur_start.take() {
                        tokens.push(&trimmed[s..idx]);
                    }
                    in_quotes = false;
                } else {
                    in_quotes = true;
                    cur_start = Some(idx + 1);
                }
            }
        }
        for tok in tokens {
            if tok.contains("node_modules") && (tok.ends_with(".js") || tok.ends_with(".mjs") || tok.ends_with(".cjs")) {
                let rel = tok
                    .replace("%dp0%\\", "")
                    .replace("%dp0%/", "")
                    .replace("%~dp0\\", "")
                    .replace("%~dp0/", "");
                let script = parent.join(rel);
                if script.is_file() {
                    let local_node = parent.join("node.exe");
                    let node_bin = if local_node.is_file() {
                        local_node
                    } else {
                        find_in_path_windows("node")?
                    };
                    return Some((node_bin, script));
                }
            }
        }
    }
    None
}

pub fn resolve_executable(tool: AgentToolKind, custom_path: Option<&str>) -> Option<PathBuf> {
    if let Some(custom) = custom_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    for bin in tool.binary_names() {
        #[cfg(windows)]
        if let Some(found) = find_in_path_windows(bin) {
            return Some(found);
        }
        #[cfg(not(windows))]
        if let Some(found) = find_in_path_unix(bin) {
            return Some(found);
        }
    }
    None
}

pub fn build_exec_command(exe_path: &Path, args: &[String]) -> Command {
    #[cfg(windows)]
    let mut cmd = {
        let ext = exe_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext == "cmd" || ext == "bat" {
            if let Some((node_bin, script)) = resolve_npm_cmd_shim(exe_path) {
                let mut c = Command::new(node_bin);
                c.arg(script);
                c.args(args);
                c
            } else {
                let mut c = Command::new("cmd.exe");
                c.arg("/C").arg(exe_path).args(args);
                c
            }
        } else {
            let mut c = Command::new(exe_path);
            c.args(args);
            c
        }
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new(exe_path);
        c.args(args);
        c
    };

    cmd.env("RUST_LOG", "off");
    cmd.env("RUST_BACKTRACE", "0");
    cmd.env("NO_COLOR", "1");
    apply_hidden_window(&mut cmd);
    cmd
}

pub fn detect_agent_tools(cfg: &AgentGlobalConfig) -> Vec<AgentToolStatus> {
    AgentToolKind::all()
        .iter()
        .map(|&tool| {
            let custom = cfg
                .profiles
                .get(tool.as_str())
                .map(|p| p.executable_path.as_str());
            let resolved = resolve_executable(tool, custom);
            AgentToolStatus {
                tool,
                display_name: tool.display_name().to_string(),
                installed: resolved.is_some(),
                resolved_path: resolved.map(|p| p.to_string_lossy().to_string()),
                supports_workspace_mode: tool.supports_workspace_mode(),
            }
        })
        .collect()
}

fn user_home_dir() -> Option<PathBuf> {
    directories::BaseDirs::new()
        .map(|d| d.home_dir().to_path_buf())
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(PathBuf::from)
        })
}

fn push_unique_model(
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
    let final_label = if label.trim().is_empty() {
        clean_id
    } else {
        label.trim()
    };
    if let Some(existing) = out.iter_mut().find(|m| m.id == clean_id) {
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

fn fetch_codex_models() -> Vec<AgentModelOption> {
    let mut out = Vec::new();
    let Some(home) = user_home_dir() else {
        return out;
    };
    let codex_dir = home.join(".codex");
    if let Ok(raw) = fs::read_to_string(codex_dir.join("models_cache.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
                for item in arr {
                    if item
                        .get("visibility")
                        .and_then(|v| v.as_str())
                        .map(|s| s.eq_ignore_ascii_case("hide"))
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let Some(slug) = item
                        .get("slug")
                        .or_else(|| item.get("id"))
                        .and_then(|v| v.as_str())
                    else {
                        continue;
                    };
                    let label = item
                        .get("display_name")
                        .or_else(|| item.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(slug);
                    let levels: Vec<String> = item
                        .get("supported_reasoning_levels")
                        .and_then(|v| v.as_array())
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| {
                                    x.get("effort")
                                        .and_then(|e| e.as_str())
                                        .or_else(|| x.as_str())
                                        .map(|s| s.to_string())
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let default_level = item
                        .get("default_reasoning_level")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    push_unique_model(&mut out, slug, label, levels, default_level);
                }
            }
        }
    }
    if let Ok(toml_raw) = fs::read_to_string(codex_dir.join("config.toml")) {
        for line in toml_raw.lines() {
            let t = line.trim();
            if let Some(rest) = t.strip_prefix("model") {
                if let Some((_, val)) = rest.split_once('=') {
                    let clean = val.trim().trim_matches('"').trim_matches('\'');
                    if !clean.is_empty() {
                        push_unique_model(&mut out, clean, clean, Vec::new(), None);
                    }
                }
            }
        }
    }
    out
}

fn fetch_claude_models() -> Vec<AgentModelOption> {
    let mut out = Vec::new();
    let Some(home) = user_home_dir() else {
        return out;
    };
    let settings_path = home.join(".claude").join("settings.json");
    if let Ok(raw) = fs::read_to_string(settings_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(m) = val.get("model").and_then(|v| v.as_str()) {
                push_unique_model(&mut out, m, m, Vec::new(), None);
            }
            if let Some(env) = val.get("env").and_then(|v| v.as_object()) {
                for key in [
                    "ANTHROPIC_MODEL",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL",
                    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                ] {
                    if let Some(m) = env.get(key).and_then(|v| v.as_str()) {
                        push_unique_model(&mut out, m, m, Vec::new(), None);
                    }
                }
            }
        }
    }
    out
}

fn fetch_omp_models() -> Vec<AgentModelOption> {
    let mut out = Vec::new();
    let Some(home) = user_home_dir() else {
        return out;
    };
    let yml_path = home.join(".omp").join("agent").join("models.yml");
    if let Ok(raw) = fs::read_to_string(yml_path) {
        let mut current_provider = String::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            if indent == 2 && trimmed.ends_with(':') {
                current_provider = trimmed.trim_end_matches(':').to_string();
            } else if let Some(rest) = trimmed.strip_prefix("- id:") {
                let id = rest.trim().trim_matches('"').trim_matches('\'');
                if !id.is_empty() {
                    let full = if current_provider.is_empty() {
                        id.to_string()
                    } else {
                        format!("{current_provider}/{id}")
                    };
                    push_unique_model(&mut out, &full, &full, Vec::new(), None);
                }
            }
        }
    }
    out
}

pub fn fetch_agent_models(
    tool: AgentToolKind,
    custom_path: Option<&str>,
) -> KernelResult<Vec<AgentModelOption>> {
    let exe = resolve_executable(tool, custom_path);
    match tool {
        AgentToolKind::Agy => {
            let Some(exe) = exe else {
                return Ok(Vec::new());
            };
            let args = vec![
                "--settings".to_string(),
                AGY_HEADLESS_SETTINGS.to_string(),
                "models".to_string(),
            ];
            let run_out = match run_with_timeout(&exe, &args, None, None, 15) {
                Ok((true, stdout, _, _)) => Some(stdout),
                _ => run_with_timeout(&exe, &["models".to_string()], None, None, 15)
                    .ok()
                    .and_then(|(ok, stdout, _, _)| if ok { Some(stdout) } else { None }),
            };
            let mut out = Vec::new();
            if let Some(stdout) = run_out {
                for line in stdout.lines() {
                    let t = line.trim();
                    if t.is_empty() || t.starts_with("Fetching") {
                        continue;
                    }
                    if let Some((id, label)) = t.split_once('\t') {
                        push_unique_model(&mut out, id, label, Vec::new(), None);
                    } else if !t.contains(' ') {
                        push_unique_model(&mut out, t, t, Vec::new(), None);
                    }
                }
            }
            Ok(out)
        }
        AgentToolKind::Codex => Ok(fetch_codex_models()),
        AgentToolKind::Claude => Ok(fetch_claude_models()),
        AgentToolKind::Omp => Ok(fetch_omp_models()),
        AgentToolKind::Pi => {
            let Some(exe) = exe else {
                return Ok(Vec::new());
            };
            let mut out = Vec::new();
            if let Ok((true, stdout, _, _)) =
                run_with_timeout(&exe, &["--list-models".to_string()], None, None, 15)
            {
                for line in stdout.lines() {
                    let t = line.trim();
                    if t.is_empty() || t.starts_with("provider") || t.starts_with("---") {
                        continue;
                    }
                    let cols: Vec<&str> = t.split_whitespace().collect();
                    if cols.len() >= 2 {
                        let id = format!("{}/{}", cols[0], cols[1]);
                        push_unique_model(&mut out, &id, &id, Vec::new(), None);
                    }
                }
            }
            Ok(out)
        }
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
        AgentToolKind::Omp | AgentToolKind::Pi => match eff.as_str() {
            "none" => "off",
            "ultra" | "persistent" => "max",
            other => other,
        },
    };
    Some(mapped.to_string())
}

/// Builds tool-specific CLI arguments and optional UTF-8 stdin payload.
pub fn build_agent_invocation(
    tool: AgentToolKind,
    profile: &AgentProfileConfig,
    staging_dir: &Path,
    prompt: &str,
    staged_images: &[String],
    streaming: bool,
) -> KernelResult<(Vec<String>, Option<String>)> {
    let model = profile.model.trim();
    let extras = split_extra_args(&profile.extra_args);
    let effort = normalize_effort_for_tool(tool, &profile.reasoning_effort);
    let mut args = Vec::new();

    match tool {
        AgentToolKind::Omp => {
            args.extend(["-p", "--no-session", "--no-tools", "--mode=text"].map(String::from));
            if !model.is_empty() {
                args.push(format!("--model={model}"));
            }
            if let Some(eff) = effort {
                args.push(format!("--thinking={eff}"));
            }
            args.extend(extras);
            fs::write(staging_dir.join("prompt.md"), prompt)?;
            for img in staged_images {
                args.push(format!("@{img}"));
            }
            args.push("@prompt.md".into());
            args.push("请严格按照 @prompt.md 中的要求完成审核，仅输出 JSON 结果。".into());
            Ok((args, None))
        }
        AgentToolKind::Pi => {
            args.extend(["-p", "--no-session", "--no-tools", "--mode", "text"].map(String::from));
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            if let Some(eff) = effort {
                args.push("--thinking".into());
                args.push(eff);
            }
            args.extend(extras);
            fs::write(staging_dir.join("prompt.md"), prompt)?;
            for img in staged_images {
                args.push(format!("@{img}"));
            }
            args.push("@prompt.md".into());
            args.push("请严格按照 @prompt.md 中的要求完成审核，仅输出 JSON 结果。".into());
            Ok((args, None))
        }
        AgentToolKind::Codex => {
            args.push("exec".into());
            args.extend([
                "-c".into(),
                "approval_policy=\"never\"".into(),
                "-c".into(),
                "mcp_servers={}".into(),
            ]);
            if let Some(eff) = effort {
                args.push("-c".into());
                args.push(format!("model_reasoning_effort=\"{eff}\""));
            }
            args.extend(
                ["--skip-git-repo-check", "--ephemeral", "--color", "never"].map(String::from),
            );
            if streaming {
                args.push("--json".into());
            }
            args.extend(["-s".into(), "read-only".into()]);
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
            args.push("-".into());
            Ok((args, Some(prompt.to_string())))
        }
        AgentToolKind::Claude => {
            args.extend(["-p", "--no-session-persistence", "--output-format"].map(String::from));
            if streaming {
                args.extend(["stream-json", "--verbose", "--include-partial-messages"].map(String::from));
            } else {
                args.push("text".into());
            }
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            if let Some(eff) = effort {
                args.push("--effort".into());
                args.push(eff);
            }
            if !staged_images.is_empty() {
                args.push("--add-dir".into());
                args.push(staging_dir.to_string_lossy().to_string());
                args.push("--allowed-tools".into());
                args.push("Read,Glob".into());
            } else {
                args.push("--tools".into());
                args.push(String::new());
            }
            args.extend(extras);
            Ok((args, Some(prompt.to_string())))
        }
        AgentToolKind::Agy => {
            args.push("--settings".into());
            args.push(AGY_HEADLESS_SETTINGS.into());
            args.push("--output-format".into());
            args.push(if streaming { "stream-json" } else { "text" }.into());
            args.push("--disable-slash-commands".into());
            args.push("--dangerously-skip-permissions".into());
            if !model.is_empty() {
                args.push("--model".into());
                args.push(model.to_string());
            }
            if let Some(eff) = effort {
                args.push("--effort".into());
                args.push(eff);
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
                    "请先使用读文件工具完整阅读 {} 中的审核任务说明与图片路径（不要修改任何文件），严格按照要求审阅后仅输出规定的 JSON 结果。",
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

#[derive(Default)]
pub struct StreamParseState {
    pub accumulated_text: String,
    pub final_response: String,
    pub fallback_lines: Vec<String>,
    pub result_error: Option<String>,
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn make_event(
    run_id: &str,
    kind: &str,
    text: impl Into<String>,
    tool_name: Option<String>,
    tokens: Option<u64>,
) -> AgentStreamEvent {
    AgentStreamEvent {
        run_id: run_id.to_string(),
        kind: kind.to_string(),
        text: text.into(),
        tool_name,
        tokens,
        timestamp_ms: Utc::now().timestamp_millis(),
    }
}

fn push_trace(trace_buf: &Mutex<Vec<String>>, line: String) {
    if let Ok(mut guard) = trace_buf.lock() {
        let ts = Utc::now().format("%H:%M:%S");
        guard.push(format!("[{ts}] {line}"));
    }
}

pub fn parse_agy_stream_line(
    run_id: &str,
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
        emit(make_event(run_id, "text_delta", line, None, None));
        return;
    };

    match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "session_start" | "init" => {
            let model = val
                .pointer("/session/model")
                .or_else(|| val.get("model"))
                .and_then(|v| v.as_str())
                .unwrap_or("default");
            let msg = format!("agy 会话已就绪（模型：{model}）");
            push_trace(trace_buf, msg.clone());
            emit(make_event(run_id, "status", msg, None, None));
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
                    .or_else(|| su.pointer("/tool_info/name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool")
                    .to_string();
                if step_state == "ACTIVE" {
                    let msg = format!("调用工具 {tname}");
                    push_trace(trace_buf, format!("TOOL START: {msg}"));
                    emit(make_event(run_id, "tool_start", msg, Some(tname), None));
                } else if step_state == "DONE" {
                    let msg = format!("工具完成 {tname}");
                    push_trace(trace_buf, format!("TOOL DONE: {msg}"));
                    emit(make_event(run_id, "tool_done", msg, Some(tname), None));
                }
            } else if step_type == "agent_response" {
                if let Some(delta) = su.get("text_delta").and_then(|v| v.as_str()) {
                    if !delta.is_empty() {
                        state.accumulated_text.push_str(delta);
                        emit(make_event(run_id, "text_delta", delta, None, None));
                    }
                }
                if let Some(total) = su.pointer("/usage/total_tokens").and_then(|v| v.as_u64()) {
                    let msg = format!("累计 Token：{total}");
                    push_trace(trace_buf, msg.clone());
                    emit(make_event(run_id, "usage", msg, None, Some(total)));
                }
            }
        }
        "result" => {
            let Some(res) = val.get("result") else {
                return;
            };
            if let Some(resp) = res.get("response").and_then(|v| v.as_str()) {
                if !resp.is_empty() {
                    state.final_response = resp.to_string();
                }
            }
            if let Some(err) = res.get("error").and_then(|v| v.as_str()) {
                if !err.trim().is_empty() {
                    state.result_error = Some(err.trim().to_string());
                    emit(make_event(
                        run_id,
                        "warning",
                        truncate_chars(err.trim(), 200),
                        None,
                        None,
                    ));
                }
            }
            if let Some(total) = res.pointer("/usage/total_tokens").and_then(|v| v.as_u64()) {
                let msg = format!("推理完成 · 共消耗 {total} tokens");
                push_trace(trace_buf, msg.clone());
                emit(make_event(run_id, "usage", msg, None, Some(total)));
            }
        }
        _ => {}
    }
}

pub fn parse_claude_stream_line(
    run_id: &str,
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
        emit(make_event(run_id, "text_delta", line, None, None));
        return;
    };

    match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "system" => {
            let model = val.get("model").and_then(|v| v.as_str()).unwrap_or("claude");
            let msg = format!("Claude Code 会话已就绪（模型：{model}）");
            push_trace(trace_buf, msg.clone());
            emit(make_event(run_id, "status", msg, None, None));
        }
        "stream_event" => {
            if let Some(delta) = val.pointer("/event/delta/text").and_then(|v| v.as_str()) {
                if !delta.is_empty() {
                    state.accumulated_text.push_str(delta);
                    emit(make_event(run_id, "text_delta", delta, None, None));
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
                let msg = format!("调用工具 {tname}");
                push_trace(trace_buf, format!("TOOL START: {msg}"));
                emit(make_event(run_id, "tool_start", msg, Some(tname), None));
            }
        }
        "assistant" => {
            if let Some(arr) = val.pointer("/message/content").and_then(|v| v.as_array()) {
                for block in arr {
                    let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if btype == "text" && state.accumulated_text.is_empty() {
                        if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                            if !t.is_empty() {
                                state.accumulated_text.push_str(t);
                                emit(make_event(run_id, "text_delta", t, None, None));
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
                    emit(make_event(run_id, "warning", truncate_chars(err, 200), None, None));
                }
            }
            let inp = val.pointer("/usage/input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let out = val.pointer("/usage/output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            if inp + out > 0 {
                let msg = format!("完成 · 输入 {inp} · 输出 {out} tokens");
                push_trace(trace_buf, msg.clone());
                emit(make_event(run_id, "usage", msg, None, Some(inp + out)));
            }
        }
        _ => {}
    }
}

pub fn parse_codex_stream_line(
    run_id: &str,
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
        emit(make_event(run_id, "text_delta", line, None, None));
        return;
    };

    match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "thread.started" => {
            let msg = "Codex 会话已就绪".to_string();
            push_trace(trace_buf, msg.clone());
            emit(make_event(run_id, "status", msg, None, None));
        }
        "item.started" | "item.updated" | "item.completed" => {
            let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let Some(item) = val.get("item") else {
                return;
            };
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match item_type {
                "view_image" | "image_view" | "read_image" => {
                    let kind = if ev_type == "item.completed" { "tool_done" } else { "tool_start" };
                    let p = item
                        .get("path")
                        .or_else(|| item.get("file_path"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("image");
                    let short = p.rsplit(['/', '\\']).next().unwrap_or(p);
                    let msg = format!("查看图片: {short}");
                    push_trace(trace_buf, msg.clone());
                    emit(make_event(run_id, kind, msg, Some("view_image".into()), None));
                }
                "agent_message" => {
                    if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                        if !txt.is_empty() {
                            if ev_type == "item.completed" {
                                state.final_response = txt.to_string();
                            }
                            if txt.len() > state.accumulated_text.len()
                                && txt.starts_with(&state.accumulated_text)
                            {
                                let delta = &txt[state.accumulated_text.len()..];
                                state.accumulated_text = txt.to_string();
                                emit(make_event(run_id, "text_delta", delta, None, None));
                            } else if ev_type == "item.completed" && state.accumulated_text != txt {
                                state.accumulated_text = txt.to_string();
                                emit(make_event(run_id, "text_delta", txt, None, None));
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
            if inp + out > 0 {
                let msg = format!("完成 · 输入 {inp} · 输出 {out} tokens");
                push_trace(trace_buf, msg.clone());
                emit(make_event(run_id, "usage", msg, None, Some(inp + out)));
            }
        }
        "error" | "turn.failed" => {
            let err = val
                .get("message")
                .or_else(|| val.pointer("/error/message"))
                .and_then(|v| v.as_str())
                .unwrap_or("Codex 执行异常");
            state.result_error = Some(err.to_string());
            emit(make_event(run_id, "warning", truncate_chars(err, 200), None, None));
        }
        _ => {}
    }
}

pub type AgentStreamCallback<'a> = &'a (dyn Fn(AgentStreamEvent) + Send + Sync);

#[allow(clippy::too_many_arguments)]
pub fn run_with_timeout_streaming(
    run_id: &str,
    exe_path: &Path,
    args: &[String],
    cwd: Option<&Path>,
    stdin_text: Option<&str>,
    timeout_secs: u64,
    stream_mode: CliStreamMode,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> KernelResult<(bool, String, String, u64, String)> {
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
        KernelError::Internal(format!("无法启动 Agent CLI ({}): {e}", exe_path.display()))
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
    let last_activity_ms = AtomicU64::new(0);
    let last_activity_ref = &last_activity_ms;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let (wait_res, stdout_text, stderr_text) = std::thread::scope(|scope| {
        let stdout_handle = stdout_pipe.map(|pipe| {
            scope.spawn(move || -> (String, Option<String>) {
                if stream_mode == CliStreamMode::PlainText {
                    let mut reader = pipe;
                    let mut raw_bytes = Vec::new();
                    let mut chunk = [0u8; 1024];
                    loop {
                        match reader.read(&mut chunk) {
                            Ok(0) => break,
                            Ok(n) => {
                                last_activity_ref
                                    .store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                                raw_bytes.extend_from_slice(&chunk[..n]);
                                let txt = String::from_utf8_lossy(&chunk[..n]).to_string();
                                if !txt.is_empty() {
                                    emit_ref(make_event(run_id, "text_delta", txt, None, None));
                                }
                            }
                            Err(_) => break,
                        }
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
                                    parse_agy_stream_line(run_id, &line, &mut state, trace_ref, emit_ref);
                                }
                                CliStreamMode::ClaudeStreamJson => {
                                    parse_claude_stream_line(run_id, &line, &mut state, trace_ref, emit_ref);
                                }
                                CliStreamMode::CodexJsonl => {
                                    parse_codex_stream_line(run_id, &line, &mut state, trace_ref, emit_ref);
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
                let mut emitted = 0usize;
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            all.push_str(&line);
                            let t = line.trim();
                            if !t.is_empty()
                                && !t.contains("Z  INFO ")
                                && !t.contains("codex_otel::")
                                && emitted < 120
                            {
                                emitted += 1;
                                last_activity_ref
                                    .store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                                let compact = truncate_chars(t, 260);
                                push_trace(trace_ref, format!("STDERR: {compact}"));
                                emit_ref(make_event(run_id, "stderr", compact, None, None));
                            }
                        }
                        Err(_) => break,
                    }
                }
                all
            })
        });

        let use_activity = on_stream.is_some();
        let idle_limit_secs = timeout_secs.max(120);
        let hard_cap_secs = if use_activity {
            timeout_secs.saturating_mul(3).max(900)
        } else {
            timeout_secs.max(10)
        };

        let status_res: KernelResult<bool> = loop {
            if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
                let _ = child.kill();
                let _ = child.wait();
                push_trace(trace_ref, "已由用户手动中止当前 Agent 进程".into());
                emit_ref(make_event(run_id, "status", "已中止当前 Agent 进程", None, None));
                break Err(KernelError::Internal("已取消 AI 审核任务".into()));
            }
            match child.try_wait() {
                Ok(Some(st)) => break Ok(st.success()),
                Ok(None) => {
                    let elapsed_ms = start.elapsed().as_millis() as u64;
                    let idle_ms = elapsed_ms.saturating_sub(last_activity_ms.load(Ordering::Relaxed));
                    let exceeded_hard = elapsed_ms >= hard_cap_secs.saturating_mul(1000);
                    let exceeded_idle =
                        use_activity && idle_ms >= idle_limit_secs.saturating_mul(1000);
                    if exceeded_hard || exceeded_idle {
                        let _ = child.kill();
                        let _ = child.wait();
                        let msg = if exceeded_idle && !exceeded_hard {
                            format!("Agent 连续 {idle_limit_secs} 秒无输出响应，已超时中止")
                        } else {
                            format!("Agent 执行超过 {hard_cap_secs} 秒上限，已超时中止")
                        };
                        push_trace(trace_ref, format!("TIMEOUT: {msg}"));
                        emit_ref(make_event(run_id, "warning", msg.clone(), None, None));
                        break Err(KernelError::Internal(msg));
                    }
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(e) => break Err(KernelError::Io(e)),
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
        (status_res, stdout, stderr)
    });

    let exit_ok = wait_res?;
    let trace = trace_buf
        .into_inner()
        .unwrap_or_default()
        .join("\n");
    Ok((
        exit_ok,
        stdout_text,
        stderr_text,
        start.elapsed().as_millis() as u64,
        trace,
    ))
}

pub fn run_with_timeout(
    exe_path: &Path,
    args: &[String],
    cwd: Option<&Path>,
    stdin_text: Option<&str>,
    timeout_secs: u64,
) -> KernelResult<(bool, String, String, u64)> {
    let (ok, stdout, stderr, dur, _) = run_with_timeout_streaming(
        "probe",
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
                "未找到 {} 可执行文件，请检查 PATH 或手动填写路径",
                tool.display_name()
            )),
        };
    };

    let staging = std::env::temp_dir().join(format!("vexel-agent-ping-{}", uuid::Uuid::new_v4()));
    let _ = fs::create_dir_all(&staging);
    let ping_prompt = "Reply with exactly: VEXEL_OK";

    let res = match build_agent_invocation(tool, profile, &staging, ping_prompt, &[], false) {
        Ok((args, stdin)) => {
            match run_with_timeout(&exe, &args, Some(&staging), stdin.as_deref(), timeout_secs.min(60)) {
                Ok((ok, stdout, stderr, ms)) => AgentTestResult {
                    ok,
                    tool: tool.as_str().to_string(),
                    model: model_label,
                    duration_ms: ms,
                    output: truncate_chars(stdout.trim(), 400),
                    error: if ok {
                        None
                    } else {
                        Some(truncate_chars(
                            if !stderr.trim().is_empty() {
                                stderr.trim()
                            } else {
                                stdout.trim()
                            },
                            400,
                        ))
                    },
                },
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
