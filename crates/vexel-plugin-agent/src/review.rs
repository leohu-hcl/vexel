use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use chrono::Utc;
use image::GenericImageView;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use vexel_kernel::{KernelError, KernelResult};
use vexel_plugin_media::extension_lower;

use crate::cli::{
    build_agent_invocation, resolve_executable, run_with_timeout_streaming, stream_mode_for_tool,
    AgentGlobalConfig, AgentStreamCallback, AgentStreamEvent, AgentToolKind,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentVerdict {
    Approve,
    #[default]
    NeedsReview,
    Reject,
}

impl AgentVerdict {
    pub fn from_raw(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "approve" | "approved" | "pass" | "ok" => AgentVerdict::Approve,
            "reject" | "rejected" | "fail" | "failed" => AgentVerdict::Reject,
            _ => AgentVerdict::NeedsReview,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            AgentVerdict::Approve => "approve",
            AgentVerdict::NeedsReview => "needs_review",
            AgentVerdict::Reject => "reject",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRiskLevel {
    Low,
    #[default]
    Medium,
    High,
}

impl AgentRiskLevel {
    pub fn from_raw(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "low" | "info" => AgentRiskLevel::Low,
            "high" | "critical" | "error" => AgentRiskLevel::High,
            _ => AgentRiskLevel::Medium,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            AgentRiskLevel::Low => "low",
            AgentRiskLevel::Medium => "medium",
            AgentRiskLevel::High => "high",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SingleReviewTarget {
    pub workspace_id: String,
    pub rel_path: String,
    pub content_hash: String,
    pub source_path: PathBuf,
    pub compare_source_path: Option<PathBuf>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub size_bytes: u64,
    pub change: String,
    pub existing_note: String,
    pub lint_hints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentItemReviewRecord {
    pub id: String,
    pub workspace_id: String,
    pub rel_path: String,
    pub content_hash: String,
    pub tool: String,
    pub model: String,
    pub verdict: AgentVerdict,
    pub risk: AgentRiskLevel,
    pub summary: String,
    pub findings: Vec<String>,
    pub suggested_note: String,
    pub raw_output: String,
    pub trace: String,
    pub duration_ms: u64,
    pub created_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryReviewIssue {
    pub rel_path: String,
    pub severity: String, // "error" | "warning" | "info"
    pub category: String,
    pub message: String,
    #[serde(default)]
    pub suggestion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryItemVerdict {
    pub rel_path: String,
    pub verdict: AgentVerdict,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDirectoryReviewRecord {
    pub id: String,
    pub workspace_id: String,
    pub dir_prefix: String,
    pub asset_count: usize,
    pub tool: String,
    pub model: String,
    pub verdict: AgentVerdict,
    pub risk: AgentRiskLevel,
    pub summary: String,
    pub issues: Vec<DirectoryReviewIssue>,
    pub item_verdicts: Vec<DirectoryItemVerdict>,
    pub raw_output: String,
    pub trace: String,
    pub duration_ms: u64,
    pub created_ms: i64,
}

#[derive(Debug, Deserialize)]
struct ParsedSingleJson {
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
struct ParsedDirectoryIssueJson {
    #[serde(default)]
    rel_path: String,
    #[serde(default)]
    severity: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    suggestion: String,
}

#[derive(Debug, Deserialize)]
struct ParsedDirectoryItemJson {
    #[serde(default)]
    rel_path: String,
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    summary: String,
}

#[derive(Debug, Deserialize)]
struct ParsedDirectoryJson {
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    risk: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    issues: Vec<ParsedDirectoryIssueJson>,
    #[serde(default)]
    items: Vec<ParsedDirectoryItemJson>,
}

fn extract_json_candidates(raw: &str) -> Vec<&str> {
    let trimmed = raw.trim();
    let mut candidates = Vec::new();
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
    if let (Some(first), Some(last)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last > first {
            candidates.push(&trimmed[first..=last]);
        }
    }
    candidates
}

pub fn parse_single_review_output(
    raw: &str,
) -> (AgentVerdict, AgentRiskLevel, String, Vec<String>, String) {
    for cand in extract_json_candidates(raw).into_iter().rev() {
        if let Ok(parsed) = serde_json::from_str::<ParsedSingleJson>(cand) {
            let verdict = AgentVerdict::from_raw(&parsed.verdict);
            let risk = if parsed.risk.trim().is_empty() {
                if verdict == AgentVerdict::Approve {
                    AgentRiskLevel::Low
                } else {
                    AgentRiskLevel::Medium
                }
            } else {
                AgentRiskLevel::from_raw(&parsed.risk)
            };
            let summary = if parsed.summary.trim().is_empty() {
                "已完成 AI 审核".into()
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

    let fallback: String = raw
        .trim()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(240)
        .collect();

    (
        AgentVerdict::NeedsReview,
        AgentRiskLevel::Medium,
        if fallback.is_empty() {
            "Agent 返回为空，请检查 CLI 登录状态或模型配置".into()
        } else {
            fallback
        },
        Vec::new(),
        String::new(),
    )
}

pub fn parse_directory_review_output(
    raw: &str,
) -> (
    AgentVerdict,
    AgentRiskLevel,
    String,
    Vec<DirectoryReviewIssue>,
    Vec<DirectoryItemVerdict>,
) {
    for cand in extract_json_candidates(raw).into_iter().rev() {
        if let Ok(parsed) = serde_json::from_str::<ParsedDirectoryJson>(cand) {
            let verdict = AgentVerdict::from_raw(&parsed.verdict);
            let risk = if parsed.risk.trim().is_empty() {
                if verdict == AgentVerdict::Approve {
                    AgentRiskLevel::Low
                } else {
                    AgentRiskLevel::Medium
                }
            } else {
                AgentRiskLevel::from_raw(&parsed.risk)
            };
            let summary = if parsed.summary.trim().is_empty() {
                "已完成整包目录联合审核".into()
            } else {
                parsed.summary.trim().to_string()
            };
            let issues = parsed
                .issues
                .into_iter()
                .map(|i| DirectoryReviewIssue {
                    rel_path: i.rel_path,
                    severity: if i.severity.trim().is_empty() {
                        "warning".into()
                    } else {
                        i.severity.trim().to_ascii_lowercase()
                    },
                    category: if i.category.trim().is_empty() {
                        "visual".into()
                    } else {
                        i.category
                    },
                    message: i.message,
                    suggestion: i.suggestion,
                })
                .collect();
            let items = parsed
                .items
                .into_iter()
                .filter(|it| !it.rel_path.trim().is_empty())
                .map(|it| DirectoryItemVerdict {
                    rel_path: it.rel_path,
                    verdict: AgentVerdict::from_raw(&it.verdict),
                    summary: it.summary,
                })
                .collect();
            return (verdict, risk, summary, issues, items);
        }
    }

    let (v, r, s, _, _) = parse_single_review_output(raw);
    (v, r, s, Vec::new(), Vec::new())
}

/// Prepares a clean visual PNG/JPG copy in `staging_dir` for multimodal CLI inspection.
/// Downscales huge textures > 1920px so model inference stays fast and reliable.
fn stage_image_for_agent(src: &Path, staging_dir: &Path, filename: &str) -> Option<String> {
    let ext = extension_lower(&src.to_string_lossy());
    if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "bmp" | "tga" | "gif") {
        return None;
    }
    let dst = staging_dir.join(filename);
    if let Ok(img) = image::open(src) {
        let (w, h) = img.dimensions();
        if w > 1920 || h > 1920 {
            let resized = img.thumbnail(1920, 1920);
            if resized.save(&dst).is_ok() {
                return Some(filename.to_string());
            }
        } else if ext == "png" && fs::copy(src, &dst).is_ok() {
            return Some(filename.to_string());
        } else if img.save(&dst).is_ok() {
            return Some(filename.to_string());
        }
    }
    None
}

fn build_single_prompt(target: &SingleReviewTarget, custom_prompt: &str, staged: &[String]) -> String {
    let dims = match (target.width, target.height) {
        (Some(w), Some(h)) => format!("{w}×{h}"),
        _ => "未知".into(),
    };
    let lint_block = if target.lint_hints.is_empty() {
        "无静态规范告警".into()
    } else {
        target.lint_hints.join("；")
    };
    let custom_block = if custom_prompt.trim().is_empty() {
        String::new()
    } else {
        format!("\n### 项目自定义审图规范\n{}\n", custom_prompt.trim())
    };
    let files_block = if staged.is_empty() {
        "（无图片附件，请基于元数据评估）".into()
    } else {
        staged
            .iter()
            .map(|f| format!("- `{f}`"))
            .collect::<Vec<_>>()
            .join("\n")
    };

    format!(
        r#"你是游戏与数字美术技术美术（TA）审核专家。请审阅以下美术资产并给出严谨、可执行的验收意见。

### 资产信息
- 相对路径：`{rel}`
- 变更类型：`{change}`
- 分辨率：{dims} · 体积：{size} bytes
- 已有备注：{note}
- 静态 Lint 检查：{lint_block}

### 暂存图片文件（位于当前工作目录）
{files_block}
{custom_block}
### 审阅维度
1. 边缘抠图、杂边、锯齿、透明通道异常或错误裁切
2. 文字清晰度、错别字、对齐与排版留白
3. 风格一致性、分辨率与压缩适配（如存在对比旧版 `old.png`，重点评估改动是否符合预期）

### 输出要求（严格只输出一个 JSON 对象，可用 ```json``` 包裹）
```json
{{
  "verdict": "approve | needs_review | reject",
  "risk": "low | medium | high",
  "summary": "一句简洁中文结论（<= 60字）",
  "findings": ["发现点 1", "发现点 2"],
  "suggested_note": "可直接回写给美术的中文返修或放行备注"
}}
```"#,
        rel = target.rel_path,
        change = if target.change.is_empty() { "current" } else { &target.change },
        dims = dims,
        size = target.size_bytes,
        note = if target.existing_note.trim().is_empty() {
            "无"
        } else {
            target.existing_note.trim()
        },
        lint_block = lint_block,
        files_block = files_block,
        custom_block = custom_block,
    )
}

fn build_directory_prompt(
    dir_prefix: &str,
    targets: &[SingleReviewTarget],
    staged_pairs: &[(String, String)],
    custom_prompt: &str,
) -> String {
    let mut manifest = String::new();
    for (idx, t) in targets.iter().enumerate() {
        let dims = match (t.width, t.height) {
            (Some(w), Some(h)) => format!("{w}×{h}"),
            _ => "—".into(),
        };
        let staged_hint = staged_pairs
            .iter()
            .find(|(rel, _)| rel == &t.rel_path)
            .map(|(_, file)| format!(" -> 暂存图 `{file}`"))
            .unwrap_or_default();
        manifest.push_str(&format!(
            "{}. `{}` ({dims}, {} B, change={}){staged_hint}\n",
            idx + 1,
            t.rel_path,
            t.size_bytes,
            if t.change.is_empty() { "current" } else { &t.change }
        ));
    }
    let custom_block = if custom_prompt.trim().is_empty() {
        String::new()
    } else {
        format!("\n### 项目自定义审图规范\n{}\n", custom_prompt.trim())
    };

    format!(
        r#"你是游戏与数字美术技术美术（TA）联合审核专家。请对目录 `{dir}` 下的整包资产（共 {count} 项）进行横向联合审阅：重点检查切图命名一致性、风格/色调/描边统一性、尺寸规格、透明边缘质量与明显返修项。

### 资产清单
{manifest}
{custom_block}
### 输出要求（严格只输出一个 JSON 对象，可用 ```json``` 包裹）
```json
{{
  "verdict": "approve | needs_review | reject",
  "risk": "low | medium | high",
  "summary": "整包综合验收结论（<= 80字）",
  "issues": [
    {{
      "rel_path": "问题资产相对路径（全局问题可填目录路径）",
      "severity": "error | warning | info",
      "category": "naming | alignment | edge | style | resolution | text",
      "message": "问题描述",
      "suggestion": "可执行修改建议"
    }}
  ],
  "items": [
    {{
      "rel_path": "资产相对路径",
      "verdict": "approve | needs_review | reject",
      "summary": "单文件简评"
    }}
  ]
}}
```"#,
        dir = if dir_prefix.is_empty() { "(工作区根目录)" } else { dir_prefix },
        count = targets.len(),
        manifest = manifest,
        custom_block = custom_block,
    )
}

pub fn execute_single_review(
    run_id: &str,
    cfg: &AgentGlobalConfig,
    tool_override: Option<AgentToolKind>,
    target: &SingleReviewTarget,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> KernelResult<AgentItemReviewRecord> {
    let tool = tool_override.unwrap_or(cfg.active_tool);
    let profile = cfg.profile_for(tool);
    let exe = resolve_executable(tool, Some(&profile.executable_path)).ok_or_else(|| {
        KernelError::Internal(format!(
            "未检测到 {} 可执行文件，请在配置中指定路径或安装 CLI",
            tool.display_name()
        ))
    })?;

    let staging = std::env::temp_dir().join(format!("vexel-agent-item-{}", Uuid::new_v4()));
    fs::create_dir_all(&staging)?;

    if let Some(cb) = on_stream {
        cb(AgentStreamEvent {
            run_id: run_id.to_string(),
            kind: "status".into(),
            text: format!("正在使用 {} 审阅 {}…", tool.display_name(), target.rel_path),
            tool_name: Some(tool.as_str().into()),
            tokens: None,
            timestamp_ms: Utc::now().timestamp_millis(),
        });
    }

    let mut staged_images = Vec::new();
    if let Some(old_path) = &target.compare_source_path {
        if let Some(name) = stage_image_for_agent(old_path, &staging, "old.png") {
            staged_images.push(name);
        }
    }
    if let Some(name) = stage_image_for_agent(&target.source_path, &staging, "target.png") {
        staged_images.push(name);
    }

    let prompt = build_single_prompt(target, &cfg.custom_prompt, &staged_images);
    let mode = stream_mode_for_tool(tool);
    let streaming = on_stream.is_some();
    let (args, stdin_text) =
        build_agent_invocation(tool, &profile, &staging, &prompt, &staged_images, streaming)?;

    let run_res = run_with_timeout_streaming(
        run_id,
        &exe,
        &args,
        Some(&staging),
        stdin_text.as_deref(),
        cfg.timeout_secs,
        mode,
        cancel,
        on_stream,
    );
    let _ = fs::remove_dir_all(&staging);

    let (exit_ok, stdout, stderr, duration_ms, trace) = run_res?;
    if !exit_ok && stdout.trim().is_empty() {
        return Err(KernelError::Internal(format!(
            "{} 执行失败：{}",
            tool.display_name(),
            stderr.trim()
        )));
    }

    let (verdict, risk, summary, findings, suggested_note) = parse_single_review_output(&stdout);
    let model_label = if profile.model.trim().is_empty() {
        "default".to_string()
    } else {
        profile.model.trim().to_string()
    };

    Ok(AgentItemReviewRecord {
        id: Uuid::new_v4().to_string(),
        workspace_id: target.workspace_id.clone(),
        rel_path: target.rel_path.clone(),
        content_hash: target.content_hash.clone(),
        tool: tool.as_str().to_string(),
        model: model_label,
        verdict,
        risk,
        summary,
        findings,
        suggested_note,
        raw_output: stdout,
        trace,
        duration_ms,
        created_ms: Utc::now().timestamp_millis(),
    })
}

pub fn execute_directory_review(
    run_id: &str,
    workspace_id: &str,
    dir_prefix: &str,
    cfg: &AgentGlobalConfig,
    tool_override: Option<AgentToolKind>,
    targets: &[SingleReviewTarget],
    max_images: usize,
    cancel: Option<&AtomicBool>,
    on_stream: Option<AgentStreamCallback<'_>>,
) -> KernelResult<AgentDirectoryReviewRecord> {
    if targets.is_empty() {
        return Err(KernelError::InvalidArgument("当前目录没有可供审核的资产".into()));
    }
    let tool = tool_override.unwrap_or(cfg.active_tool);
    let profile = cfg.profile_for(tool);
    let exe = resolve_executable(tool, Some(&profile.executable_path)).ok_or_else(|| {
        KernelError::Internal(format!(
            "未检测到 {} 可执行文件，请在配置中指定路径或安装 CLI",
            tool.display_name()
        ))
    })?;

    let staging = std::env::temp_dir().join(format!("vexel-agent-dir-{}", Uuid::new_v4()));
    fs::create_dir_all(&staging)?;

    let mut staged_files = Vec::new();
    let mut staged_pairs = Vec::new();
    let cap = max_images.clamp(1, 24);
    for (idx, t) in targets.iter().enumerate() {
        if staged_files.len() >= cap {
            break;
        }
        let name = format!("asset_{:02}.png", idx + 1);
        if let Some(fname) = stage_image_for_agent(&t.source_path, &staging, &name) {
            staged_files.push(fname.clone());
            staged_pairs.push((t.rel_path.clone(), fname));
        }
    }

    if let Some(cb) = on_stream {
        cb(AgentStreamEvent {
            run_id: run_id.to_string(),
            kind: "status".into(),
            text: format!(
                "正在使用 {} 联合审阅目录 {}（{} 项资产，挂载 {} 张可视化预览）…",
                tool.display_name(),
                if dir_prefix.is_empty() { "/" } else { dir_prefix },
                targets.len(),
                staged_files.len()
            ),
            tool_name: Some(tool.as_str().into()),
            tokens: None,
            timestamp_ms: Utc::now().timestamp_millis(),
        });
    }

    let prompt = build_directory_prompt(dir_prefix, targets, &staged_pairs, &cfg.custom_prompt);
    let mode = stream_mode_for_tool(tool);
    let streaming = on_stream.is_some();
    let (args, stdin_text) =
        build_agent_invocation(tool, &profile, &staging, &prompt, &staged_files, streaming)?;

    let run_res = run_with_timeout_streaming(
        run_id,
        &exe,
        &args,
        Some(&staging),
        stdin_text.as_deref(),
        cfg.timeout_secs.max(300),
        mode,
        cancel,
        on_stream,
    );
    let _ = fs::remove_dir_all(&staging);

    let (exit_ok, stdout, stderr, duration_ms, trace) = run_res?;
    if !exit_ok && stdout.trim().is_empty() {
        return Err(KernelError::Internal(format!(
            "{} 目录联合审核失败：{}",
            tool.display_name(),
            stderr.trim()
        )));
    }

    let (verdict, risk, summary, issues, item_verdicts) = parse_directory_review_output(&stdout);
    let model_label = if profile.model.trim().is_empty() {
        "default".to_string()
    } else {
        profile.model.trim().to_string()
    };

    Ok(AgentDirectoryReviewRecord {
        id: Uuid::new_v4().to_string(),
        workspace_id: workspace_id.to_string(),
        dir_prefix: dir_prefix.to_string(),
        asset_count: targets.len(),
        tool: tool.as_str().to_string(),
        model: model_label,
        verdict,
        risk,
        summary,
        issues,
        item_verdicts,
        raw_output: stdout,
        trace,
        duration_ms,
        created_ms: Utc::now().timestamp_millis(),
    })
}
