use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use serde_json::{json, Value};

use vexel_kernel::{WorkspaceConfig, WorkspaceStore};
use vexel_runtime::{resolve_data_dir, VexelRuntime};

#[derive(Parser)]
#[command(
    name = "vexel-cli",
    version,
    about = "Vexel V2 CLI — 与桌面端共享 VexelRuntime 与 SQLite WAL 的资产快照、审核门禁、规范体检、Unity 同步与 AI Agent 工具"
)]
struct Cli {
    /// 覆盖 Vexel 数据目录（默认与桌面端一致，或读取 VEXEL_DATA_DIR）
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,

    /// 以严格 JSON 输出（供 CI / 脚本 / AI Agent Skill 解析）
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// 工作区管理
    Workspace {
        #[command(subcommand)]
        action: WorkspaceAction,
    },
    /// CAS 快照与版本时间轴
    Snapshot {
        #[command(subcommand)]
        action: SnapshotAction,
    },
    /// 审核门禁、切图体检、报告生成与 Unity 同步
    Review {
        #[command(subcommand)]
        action: ReviewAction,
    },
    /// AI Agent CLI 探测与历史结果查看
    Agent {
        #[command(subcommand)]
        action: AgentAction,
    },
}

#[derive(Subcommand)]
enum WorkspaceAction {
    /// 列出全部已注册工作区
    List,
    /// 注册本地目录为直连工作区
    AddLocal {
        #[arg(long)]
        path: PathBuf,
        #[arg(long)]
        name: Option<String>,
    },
}

#[derive(Subcommand)]
enum SnapshotAction {
    /// 列出工作区快照版本
    List {
        #[arg(long)]
        workspace: String,
    },
    /// 扫描工作区并生成新的 CAS 快照
    Create {
        #[arg(long)]
        workspace: String,
        #[arg(long, default_value = "")]
        note: String,
        #[arg(long)]
        strict: bool,
        #[arg(long)]
        allow_empty: bool,
    },
    /// 计算跨版本 Diff（默认 baseline -> latest）
    Diff {
        #[arg(long)]
        workspace: String,
        #[arg(long, default_value = "baseline")]
        from: String,
        #[arg(long, default_value = "latest")]
        to: String,
    },
    /// 切换当前基线版本
    Baseline {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        rev: String,
    },
}

#[derive(Subcommand)]
enum ReviewAction {
    /// 列出工作区审核门禁状态
    List {
        #[arg(long)]
        workspace: String,
        /// 按状态筛选：pending | approved | rejected | synced | ignored
        #[arg(long)]
        status: Option<String>,
    },
    /// 修改单个资产的审核状态与备注
    Set {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        path: String,
        /// 目标状态：pending | approved | rejected | synced | ignored
        #[arg(long)]
        status: String,
        #[arg(long)]
        hash: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        consumer_note: Option<String>,
    },
    /// 运行 7 项切图体检与资产治理扫描
    Lint {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        rev: Option<String>,
    },
    /// 生成独立 HTML 或 Markdown 审核交付报告
    Report {
        #[arg(long)]
        workspace: String,
        #[arg(long, default_value = "html")]
        format: String,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
    },
    /// 将已通过审核的资产同步导出到目标工程目录（支持透明裁边、4px 对齐与 Unity .meta 回写）
    Sync {
        #[arg(long)]
        workspace: String,
        #[arg(long, default_value = "approved")]
        status: String,
        /// 显式指定要同步的相对路径列表（逗号分隔），覆盖 --status
        #[arg(long)]
        paths: Option<String>,
        /// 目标工程根目录（覆盖工作区已保存的同步目标）
        #[arg(long)]
        out: Option<PathBuf>,
        #[arg(long)]
        trim: bool,
        #[arg(long)]
        align4: bool,
        #[arg(long)]
        write_unity_meta: bool,
        #[arg(long)]
        no_backup: bool,
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Subcommand)]
enum AgentAction {
    /// 探测本机可用的 5 种 AI Agent CLI（agy / codex / claude / omp / pi）
    Detect,
    /// 查看工作区的 AI 审图历史记录
    List {
        #[arg(long)]
        workspace: String,
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
}

fn find_workspace(store: &WorkspaceStore, selector: &str) -> Result<WorkspaceConfig, String> {
    let list = store.list().map_err(|e| e.to_string())?;
    let trimmed = selector.trim();
    if let Some(exact) = list.iter().find(|w| w.id == trimmed) {
        return Ok(exact.clone());
    }
    if let Some(by_name) = list
        .iter()
        .find(|w| w.name.eq_ignore_ascii_case(trimmed))
    {
        return Ok(by_name.clone());
    }
    Err(format!(
        "未找到工作区 '{selector}'，可先执行 `vexel-cli workspace list` 查看全部工作区"
    ))
}

fn print_output(as_json: bool, value: &Value, human_summary: &str) {
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into())
        );
    } else {
        println!("{human_summary}");
    }
}

fn run(cli: Cli) -> Result<(), String> {
    let data_dir = cli.data_dir.unwrap_or_else(resolve_data_dir);
    let runtime = VexelRuntime::open(data_dir)?;
    let workspaces = &runtime.ctx.workspaces;

    match cli.command {
        Commands::Workspace { action } => match action {
            WorkspaceAction::List => {
                let list = workspaces.list().map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&list).map_err(|e| e.to_string())?;
                let lines = if list.is_empty() {
                    "暂无工作区（可通过 `vexel-cli workspace add-local --path <DIR>` 注册）".into()
                } else {
                    list.iter()
                        .map(|w| {
                            format!(
                                "- {} [{}] ({}) vp={}",
                                w.id,
                                w.name,
                                w.source_kind,
                                w.version_provider.as_deref().unwrap_or("none")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                };
                print_output(cli.json, &val, &lines);
            }
            WorkspaceAction::AddLocal { path, name } => {
                let canon = fs::canonicalize(&path)
                    .map_err(|e| format!("目录无效 ({}): {e}", path.display()))?;
                let res = runtime.dispatch(
                    "vexel.workspace.local",
                    "local",
                    "openFolder",
                    json!({
                        "rootPath": canon.to_string_lossy(),
                        "name": name,
                    }),
                )?;
                let ws_val = res.get("workspace").cloned().unwrap_or(Value::Null);
                let id = ws_val["id"].as_str().unwrap_or("");
                let ws_name = ws_val["name"].as_str().unwrap_or("");
                print_output(
                    cli.json,
                    &ws_val,
                    &format!("已注册本地工作区: {id} ({ws_name})"),
                );
            }
        },
        Commands::Snapshot { action } => match action {
            SnapshotAction::List { workspace } => {
                let ws = find_workspace(workspaces, &workspace)?;
                let val = runtime.dispatch(
                    "vexel.versioning",
                    "snapshot",
                    "listRevisions",
                    json!({ "workspaceId": ws.id }),
                )?;
                let arr = val.as_array().cloned().unwrap_or_default();
                let lines = if arr.is_empty() {
                    format!("工作区 {} 尚无快照版本", ws.name)
                } else {
                    arr.iter()
                        .map(|r| {
                            format!(
                                "- {} {} (files={}, +{} ~{} -{} ⇄{}) {}",
                                r["id"].as_str().unwrap_or(""),
                                if r["isBaseline"].as_bool().unwrap_or(false) {
                                    "[BASELINE]"
                                } else {
                                    ""
                                },
                                r["totalFiles"].as_u64().unwrap_or(0),
                                r["added"].as_u64().unwrap_or(0),
                                r["modified"].as_u64().unwrap_or(0),
                                r["deleted"].as_u64().unwrap_or(0),
                                r["renamed"].as_u64().unwrap_or(0),
                                r["note"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                };
                print_output(cli.json, &val, &lines);
            }
            SnapshotAction::Create {
                workspace,
                note,
                strict,
                allow_empty,
            } => {
                let ws = find_workspace(workspaces, &workspace)?;
                let val = runtime.dispatch(
                    "vexel.versioning",
                    "snapshot",
                    "create",
                    json!({
                        "workspaceId": ws.id,
                        "note": note,
                        "triggerKind": "cli",
                        "forceStrict": strict,
                        "allowEmptyDiff": allow_empty,
                    }),
                )?;
                let summary = if let Some(rev) = val.get("revision").filter(|v| !v.is_null()) {
                    format!(
                        "已创建快照 {} (共 {} 文件, new_blobs={}, dedup={}, {}ms)",
                        rev["id"].as_str().unwrap_or(""),
                        rev["totalFiles"].as_u64().unwrap_or(0),
                        val["newBlobs"].as_u64().unwrap_or(0),
                        val["dedupBlobs"].as_u64().unwrap_or(0),
                        val["durationMs"].as_u64().unwrap_or(0)
                    )
                } else {
                    "目录无实质变更，未创建新快照（如需强制创建请加 --allow-empty）".into()
                };
                print_output(cli.json, &val, &summary);
            }
            SnapshotAction::Diff {
                workspace,
                from,
                to,
            } => {
                let ws = find_workspace(workspaces, &workspace)?;
                let val = runtime.dispatch(
                    "vexel.versioning",
                    "snapshot",
                    "diff",
                    json!({
                        "workspaceId": ws.id,
                        "fromRev": from,
                        "toRev": to,
                    }),
                )?;
                let from_id = val["fromRev"]["id"].as_str().unwrap_or("empty");
                let to_id = val["toRev"]["id"].as_str().unwrap_or("");
                let stats = &val["stats"];
                let summary = format!(
                    "Diff {from_id} -> {to_id}: 共 {} 项变更 (+{} ~{} -{} ⇄{})",
                    stats["total"].as_u64().unwrap_or(0),
                    stats["added"].as_u64().unwrap_or(0),
                    stats["modified"].as_u64().unwrap_or(0),
                    stats["deleted"].as_u64().unwrap_or(0),
                    stats["renamed"].as_u64().unwrap_or(0),
                );
                print_output(cli.json, &val, &summary);
            }
            SnapshotAction::Baseline { workspace, rev } => {
                let ws = find_workspace(workspaces, &workspace)?;
                let _ = runtime.dispatch(
                    "vexel.versioning",
                    "snapshot",
                    "setBaseline",
                    json!({ "workspaceId": ws.id, "revId": rev }),
                )?;
                let val = json!({ "workspaceId": ws.id, "baselineRevId": rev });
                print_output(
                    cli.json,
                    &val,
                    &format!("已将工作区 {} 基线切换为 {}", ws.name, rev),
                );
            }
        },
        Commands::Review { action } => {
            let legacy_review_dir = runtime
                .ctx
                .data_dir
                .join("reviews")
                .to_string_lossy()
                .to_string();
            let call_review = |method: &str, mut payload: Value| -> Result<Value, String> {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert(
                        "legacyReviewDir".into(),
                        Value::String(legacy_review_dir.clone()),
                    );
                }
                runtime
                    .dispatch("vexel.workflow.review", "rpc", method, payload)
                    .map_err(|e| {
                        format!(
                            "审核门禁外部插件 (vexel.workflow.review) 未安装或未启用，请先在插件市场安装：{e}"
                        )
                    })
            };
            match action {
                ReviewAction::List { workspace, status } => {
                    let ws = find_workspace(workspaces, &workspace)?;
                    let all = call_review(
                        "review.listRecords",
                        json!({ "workspaceId": ws.id }),
                    )?;
                    let filter_lower = status.as_deref().map(|s| s.trim().to_ascii_lowercase());
                    let filtered: Vec<Value> = all
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|r| match &filter_lower {
                            Some(f) => r["status"]
                                .as_str()
                                .map(|s| s.eq_ignore_ascii_case(f))
                                .unwrap_or(false),
                            None => true,
                        })
                        .collect();
                    let val = Value::Array(filtered.clone());
                    let lines = if filtered.is_empty() {
                        format!("工作区 {} 暂无匹配的审核记录", ws.name)
                    } else {
                        filtered
                            .iter()
                            .map(|r| {
                                format!(
                                    "- [{}] {} (by {}) {}",
                                    r["status"].as_str().unwrap_or(""),
                                    r["relPath"].as_str().unwrap_or(""),
                                    r["actor"].as_str().unwrap_or(""),
                                    r["humanNote"].as_str().unwrap_or("")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    };
                    print_output(cli.json, &val, &lines);
                }
                ReviewAction::Set {
                    workspace,
                    path,
                    status,
                    hash,
                    note,
                    consumer_note,
                } => {
                    let ws = find_workspace(workspaces, &workspace)?;
                    let resolved_hash = match hash {
                        Some(h) => h,
                        None => {
                            let norm = path.trim().replace('\\', "/");
                            let (entries, _) = runtime
                                .ctx
                                .collect_workspace_entries(&ws, None, None, None, true)
                                .map_err(|e| e.to_string())?;
                            entries
                                .iter()
                                .find(|(_, _, e, _)| {
                                    e.asset_ref.rel_path.replace('\\', "/") == norm
                                })
                                .and_then(|(_, _, e, _)| e.asset_ref.content_hash.clone())
                                .unwrap_or_default()
                        }
                    };
                    let val = call_review(
                        "review.set",
                        json!({
                            "workspaceId": ws.id,
                            "relPath": path,
                            "contentHash": resolved_hash,
                            "status": status,
                            "humanNote": note,
                            "consumerNote": consumer_note,
                            "actor": "cli",
                        }),
                    )?;
                    print_output(
                        cli.json,
                        &val,
                        &format!(
                            "已回写审核状态: {} -> {}",
                            val["relPath"].as_str().unwrap_or(""),
                            val["status"].as_str().unwrap_or("")
                        ),
                    );
                }
                ReviewAction::Lint { workspace, rev } => {
                    let ws = find_workspace(workspaces, &workspace)?;
                    let collected = runtime.dispatch(
                        "vexel.workspace.local",
                        "asset",
                        "collectEntries",
                        json!({
                            "workspaceId": ws.id,
                            "revId": rev,
                            "includeResolvedPaths": true,
                        }),
                    )?;
                    let val = call_review(
                        "review.lint",
                        json!({
                            "workspaceId": ws.id,
                            "items": collected["items"],
                        }),
                    )?;
                    let s = &val["summary"];
                    let summary = format!(
                        "Lint 体检完成 ({}): 健康分 {}/100 · 错误 {} · 警告 {} · 提示 {} · 重复组 {}",
                        ws.name,
                        s["healthScore"].as_u64().unwrap_or(0),
                        s["errorCount"].as_u64().unwrap_or(0),
                        s["warningCount"].as_u64().unwrap_or(0),
                        s["infoCount"].as_u64().unwrap_or(0),
                        s["duplicateGroupCount"].as_u64().unwrap_or(0),
                    );
                    print_output(cli.json, &val, &summary);
                }
                ReviewAction::Report {
                    workspace,
                    format,
                    out,
                    from,
                    to,
                } => {
                    let ws = find_workspace(workspaces, &workspace)?;
                    let collected = runtime.dispatch(
                        "vexel.workspace.local",
                        "asset",
                        "collectEntries",
                        json!({
                            "workspaceId": ws.id,
                            "fromRev": from,
                            "toRev": to,
                            "includeResolvedPaths": false,
                        }),
                    )?;
                    let res = call_review(
                        "review.generateReport",
                        json!({
                            "workspaceId": ws.id,
                            "workspaceName": ws.name,
                            "scope": collected["scope"],
                            "items": collected["items"],
                            "format": format,
                            "outPath": out.to_string_lossy(),
                        }),
                    )?;
                    let count = res["itemCount"].as_u64().unwrap_or(0);
                    let val = json!({
                        "workspaceId": ws.id,
                        "format": format,
                        "outPath": out.to_string_lossy(),
                        "itemCount": count,
                    });
                    print_output(
                        cli.json,
                        &val,
                        &format!("已导出审核报告 ({count} 项): {}", out.display()),
                    );
                }
                ReviewAction::Sync {
                    workspace,
                    status,
                    paths,
                    out,
                    trim,
                    align4,
                    write_unity_meta,
                    no_backup,
                    dry_run,
                } => {
                    let ws = find_workspace(workspaces, &workspace)?;
                    let mut ws_cfg = call_review(
                        "review.getConfig",
                        json!({ "workspaceId": ws.id }),
                    )?;
                    if let Some(sync_cfg) =
                        ws_cfg.get_mut("exportSync").and_then(|v| v.as_object_mut())
                    {
                        if let Some(o) = out {
                            sync_cfg.insert(
                                "targetRoot".into(),
                                Value::String(o.to_string_lossy().to_string()),
                            );
                        }
                        if trim {
                            sync_cfg.insert("trimTransparent".into(), Value::Bool(true));
                        }
                        if align4 {
                            sync_cfg.insert("alignMultipleOf4".into(), Value::Bool(true));
                        }
                        if write_unity_meta {
                            sync_cfg.insert("writeUnityMeta".into(), Value::Bool(true));
                        }
                        if no_backup {
                            sync_cfg.insert("backupBeforeOverwrite".into(), Value::Bool(false));
                        }
                    }
                    let explicit_paths: Option<Vec<String>> = paths.map(|p| {
                        p.split(',')
                            .map(|s| s.trim().replace('\\', "/"))
                            .filter(|s| !s.is_empty())
                            .collect()
                    });
                    let collected = runtime.dispatch(
                        "vexel.workspace.local",
                        "asset",
                        "collectEntries",
                        json!({
                            "workspaceId": ws.id,
                            "includeResolvedPaths": true,
                        }),
                    )?;
                    let sync_payload = json!({
                        "workspaceId": ws.id,
                        "workspaceName": ws.name,
                        "items": collected["items"],
                        "statusFilter": status,
                        "relPaths": explicit_paths,
                        "configOverride": ws_cfg["exportSync"],
                    });

                    if dry_run {
                        let val = call_review("review.previewSync", sync_payload)?;
                        print_output(
                            cli.json,
                            &val,
                            &format!(
                                "[Dry-Run] 预计同步 {} 项（新增 {} / 覆盖 {} / 回写 .meta {}）-> {}",
                                val["totalItems"].as_u64().unwrap_or(0),
                                val["newCount"].as_u64().unwrap_or(0),
                                val["overwriteCount"].as_u64().unwrap_or(0),
                                val["metaPatchCount"].as_u64().unwrap_or(0),
                                val["targetRoot"].as_str().unwrap_or(""),
                            ),
                        );
                    } else {
                        let val = call_review("review.executeSync", sync_payload)?;
                        let _ = call_review(
                            "review.setConfig",
                            json!({ "workspaceId": ws.id, "config": ws_cfg }),
                        );
                        print_output(
                            cli.json,
                            &val,
                            &format!(
                                "同步完成: 新增 {} / 覆盖 {} / 相同跳过 {} / 失败 {} / Unity .meta 更新 {}",
                                val["exportedCount"].as_u64().unwrap_or(0),
                                val["overwrittenCount"].as_u64().unwrap_or(0),
                                val["skippedIdenticalCount"].as_u64().unwrap_or(0),
                                val["failedCount"].as_u64().unwrap_or(0),
                                val["unityMetaUpdatedCount"].as_u64().unwrap_or(0),
                            ),
                        );
                    }
                }
            }
        }
        Commands::Agent { action } => match action {
            AgentAction::Detect => {
                let val = runtime
                    .dispatch(
                        "vexel.workflow.agent",
                        "rpc",
                        "agent.detectTools",
                        json!({}),
                    )
                    .map_err(|e| {
                        format!(
                            "AI 审图外部插件 (vexel.workflow.agent) 未安装或未启用，请先在插件市场安装：{e}"
                        )
                    })?;
                let lines = val
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .map(|t| {
                        format!(
                            "- {:<18} {} {}",
                            t["displayName"].as_str().unwrap_or(""),
                            if t["installed"].as_bool().unwrap_or(false) {
                                "[OK]"
                            } else {
                                "[--]"
                            },
                            t["resolvedPath"].as_str().unwrap_or("未检测到")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                print_output(cli.json, &val, &lines);
            }
            AgentAction::List { workspace, limit } => {
                let ws = find_workspace(workspaces, &workspace)?;
                let items = runtime
                    .dispatch(
                        "vexel.workflow.agent",
                        "rpc",
                        "agent.listItemReviews",
                        json!({ "workspaceId": ws.id, "limit": limit }),
                    )
                    .map_err(|e| {
                        format!(
                            "AI 审图外部插件 (vexel.workflow.agent) 未安装或未启用，请先在插件市场安装：{e}"
                        )
                    })?;
                let dirs = runtime.dispatch(
                    "vexel.workflow.agent",
                    "rpc",
                    "agent.listDirectoryReviews",
                    json!({ "workspaceId": ws.id, "limit": limit }),
                )?;
                let item_len = items.as_array().map(|a| a.len()).unwrap_or(0);
                let dir_len = dirs.as_array().map(|a| a.len()).unwrap_or(0);
                let val = json!({
                    "workspaceId": ws.id,
                    "itemReviews": items,
                    "directoryReviews": dirs
                });
                print_output(
                    cli.json,
                    &val,
                    &format!(
                        "工作区 {} 共有 {} 条单图 AI 审图记录与 {} 条目录联合审核记录",
                        ws.name, item_len, dir_len
                    ),
                );
            }
        },
    }

    Ok(())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let as_json = cli.json;
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            if as_json {
                let payload = json!({ "error": err });
                eprintln!(
                    "{}",
                    serde_json::to_string_pretty(&payload).unwrap_or_else(|_| err)
                );
            } else {
                eprintln!("错误: {err}");
            }
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn cli_end_to_end_workspace_and_snapshot_workflow() {
        let tmp = std::env::temp_dir().join(format!("vexel_cli_e2e_{}", Uuid::new_v4()));
        let data_dir = tmp.join("data");
        let asset_dir = tmp.join("assets");
        fs::create_dir_all(&asset_dir).unwrap();
        fs::write(asset_dir.join("icon.txt"), b"hello vexel").unwrap();

        let cli_add = Cli::parse_from([
            "vexel-cli",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--json",
            "workspace",
            "add-local",
            "--path",
            asset_dir.to_str().unwrap(),
            "--name",
            "CliTest",
        ]);
        run(cli_add).unwrap();

        let cli_snap = Cli::parse_from([
            "vexel-cli",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--json",
            "snapshot",
            "create",
            "--workspace",
            "CliTest",
            "--note",
            "initial",
        ]);
        run(cli_snap).unwrap();

        let runtime = VexelRuntime::open(data_dir.clone()).unwrap();
        let ws = find_workspace(&runtime.ctx.workspaces, "CliTest").unwrap();
        let revs = runtime
            .ctx
            .services
            .snapshot_service()
            .unwrap()
            .list_revision_ids(&ws.id)
            .unwrap();
        assert_eq!(revs.len(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }
}
