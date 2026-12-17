use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use uuid::Uuid;

use vexel_kernel::{
    AssetEntry, AssetLocator, ChangeKind, ReviewStatus, WorkspaceConfig, WorkspaceStore,
};
use vexel_plugin_agent::AgentEngine;
use vexel_plugin_local::scan_local_folder;
use vexel_plugin_nas::normalize_nas_path;
use vexel_plugin_review::{
    execute_sync, generate_html_report, generate_markdown_report, parse_review_status,
    preview_sync, resolve_asset_review_hash, run_lint_and_governance, ExportSyncConfig,
    ReportAssetRow, ReviewEngine, SyncItemInput,
};
use vexel_plugin_snapshot::{SnapshotConfig, SnapshotEngine};

#[derive(Parser)]
#[command(
    name = "vexel-cli",
    version,
    about = "Vexel V2 CLI — 与桌面端共享 SQLite WAL 的资产快照、审核门禁、规范体检、Unity 同步与 AI Agent 工具"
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
        /// 按状态过滤（pending / approved / rejected / synced / ignored）
        #[arg(long)]
        status: Option<String>,
    },
    /// 回写单个资产的审核状态与备注（写入 WAL，桌面端 3 秒内自动刷新）
    Set {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        path: String,
        #[arg(long)]
        status: String,
        #[arg(long)]
        hash: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        consumer_note: Option<String>,
    },
    /// 运行切图规范 Lint 体检与资产治理扫描
    Lint {
        #[arg(long)]
        workspace: String,
        /// 指定快照版本（省略时扫描当前工作区，若有快照则优先 latest）
        #[arg(long)]
        rev: Option<String>,
    },
    /// 导出独立 HTML 或 Markdown 审核报告
    Report {
        #[arg(long)]
        workspace: String,
        /// html 或 md
        #[arg(long, default_value = "html")]
        format: String,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
    },
    /// 将已放行资产同步至目标 Unity/游戏工程（含裁边、4px 补齐、.meta 回写与覆盖备份）
    Sync {
        #[arg(long)]
        workspace: String,
        #[arg(long, default_value = "approved")]
        status: String,
        #[arg(long)]
        paths: Option<String>,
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

fn resolve_data_dir(cli_dir: Option<PathBuf>) -> PathBuf {
    if let Some(d) = cli_dir {
        return d;
    }
    if let Ok(custom) = std::env::var("VEXEL_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    directories::ProjectDirs::from("com", "vexel", "Vexel")
        .map(|d| d.data_local_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from(".vexel-data"))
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

fn workspace_root_path(ws: &WorkspaceConfig) -> Result<PathBuf, String> {
    let raw = ws
        .settings
        .get("rootPath")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("工作区 '{}' 缺少 rootPath 配置", ws.id))?;
    Ok(normalize_nas_path(raw))
}

fn resolve_entry_file_path(
    entry: &AssetEntry,
    ws: &WorkspaceConfig,
    snapshots: &SnapshotEngine,
) -> Option<PathBuf> {
    match &entry.asset_ref.locator {
        AssetLocator::Cas { sha256, .. } if !sha256.is_empty() && !sha256.starts_with("meta:") => {
            snapshots.resolve_cas_blob(sha256).ok()
        }
        AssetLocator::Disk { abs_path } if !abs_path.is_empty() => Some(PathBuf::from(abs_path)),
        _ => workspace_root_path(ws)
            .ok()
            .map(|r| r.join(entry.asset_ref.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))),
    }
}

fn load_workspace_entries(
    ws: &WorkspaceConfig,
    snapshots: &SnapshotEngine,
    rev_selector: Option<&str>,
) -> Result<(Vec<AssetEntry>, String), String> {
    let root_hint = workspace_root_path(ws).ok();
    if let Some(rev_sel) = rev_selector {
        let revs = snapshots
            .list_revisions_sync(&ws.id)
            .map_err(|e| e.to_string())?;
        let rev_id = if rev_sel.eq_ignore_ascii_case("latest") {
            revs.first()
                .map(|r| r.id.clone())
                .ok_or_else(|| format!("工作区 '{}' 尚无快照版本", ws.id))?
        } else {
            revs.iter()
                .find(|r| r.id == rev_sel || r.label.eq_ignore_ascii_case(rev_sel))
                .map(|r| r.id.clone())
                .unwrap_or_else(|| rev_sel.to_string())
        };
        let entries = snapshots
            .list_revision_entries(&ws.id, &rev_id, root_hint.as_deref())
            .map_err(|e| e.to_string())?;
        return Ok((entries, format!("snapshot:{rev_id}")));
    }

    if ws.version_provider.is_some() {
        if let Ok(revs) = snapshots.list_revisions_sync(&ws.id) {
            if let Some(latest) = revs.first() {
                let entries = snapshots
                    .list_revision_entries(&ws.id, &latest.id, root_hint.as_deref())
                    .map_err(|e| e.to_string())?;
                return Ok((entries, format!("snapshot:{}", latest.id)));
            }
        }
    }

    let root = workspace_root_path(ws)?;
    let scan = scan_local_folder(&ws.id, &root).map_err(|e| e.to_string())?;
    Ok((scan.entries, "live-folder".to_string()))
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

fn change_str(change: ChangeKind) -> &'static str {
    match change {
        ChangeKind::Added => "added",
        ChangeKind::Modified => "modified",
        ChangeKind::Deleted => "deleted",
        ChangeKind::Renamed => "renamed",
    }
}

fn run(cli: Cli) -> Result<(), String> {
    let data_dir = resolve_data_dir(cli.data_dir);
    let workspaces = WorkspaceStore::open(&data_dir).map_err(|e| e.to_string())?;
    let snapshots = SnapshotEngine::open(data_dir.join("snapshots")).map_err(|e| e.to_string())?;
    let reviews = ReviewEngine::open(data_dir.join("reviews")).map_err(|e| e.to_string())?;
    let agents = AgentEngine::open(data_dir.join("agent")).map_err(|e| e.to_string())?;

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
                let canon_str = canon.to_string_lossy().to_string();
                let ws_name = name.unwrap_or_else(|| {
                    canon
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| canon_str.clone())
                });
                let id = format!("local_{}", &Uuid::new_v4().simple().to_string()[..8]);
                let ws = workspaces
                    .upsert(WorkspaceConfig {
                        id,
                        name: ws_name,
                        source_kind: "local".into(),
                        version_provider: None,
                        settings: json!({ "rootPath": canon_str }),
                    })
                    .map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&ws).map_err(|e| e.to_string())?;
                print_output(
                    cli.json,
                    &val,
                    &format!("已注册本地工作区: {} ({})", ws.id, ws.name),
                );
            }
        },
        Commands::Snapshot { action } => match action {
            SnapshotAction::List { workspace } => {
                let ws = find_workspace(&workspaces, &workspace)?;
                let revs = snapshots
                    .list_revisions_sync(&ws.id)
                    .map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&revs).map_err(|e| e.to_string())?;
                let lines = if revs.is_empty() {
                    format!("工作区 {} 尚无快照版本", ws.name)
                } else {
                    revs.iter()
                        .map(|r| {
                            format!(
                                "- {} {} (files={}, +{} ~{} -{} ⇄{}) {}",
                                r.id,
                                if r.is_baseline { "[BASELINE]" } else { "" },
                                r.total_files,
                                r.added,
                                r.modified,
                                r.deleted,
                                r.renamed,
                                r.note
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
                let mut ws = find_workspace(&workspaces, &workspace)?;
                let root = workspace_root_path(&ws)?;
                if ws.version_provider.is_none() {
                    let _ = snapshots
                        .attach_workspace(SnapshotConfig::default_for(&ws.id))
                        .map_err(|e| e.to_string())?;
                    ws.version_provider = Some("vexel.versioning.cas".into());
                    let _ = workspaces.upsert(ws.clone());
                }
                let res = snapshots
                    .create_snapshot(&ws.id, &root, &note, "cli", strict, allow_empty)
                    .map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&res).map_err(|e| e.to_string())?;
                let summary = if let Some(rev) = &res.revision {
                    format!(
                        "已创建快照 {} (共 {} 文件, new_blobs={}, dedup={}, {}ms)",
                        rev.id, rev.total_files, res.new_blobs, res.dedup_blobs, res.duration_ms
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
                let ws = find_workspace(&workspaces, &workspace)?;
                let root = workspace_root_path(&ws).ok();
                let diff = snapshots
                    .diff_revisions_sync(&ws.id, &from, &to, root.as_deref())
                    .map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&diff).map_err(|e| e.to_string())?;
                let summary = format!(
                    "Diff {} -> {}: 共 {} 项变更 (+{} ~{} -{} ⇄{})",
                    diff.from_rev
                        .as_ref()
                        .map(|r| r.id.as_str())
                        .unwrap_or("empty"),
                    diff.to_rev.id,
                    diff.stats.total,
                    diff.stats.added,
                    diff.stats.modified,
                    diff.stats.deleted,
                    diff.stats.renamed
                );
                print_output(cli.json, &val, &summary);
            }
            SnapshotAction::Baseline { workspace, rev } => {
                let ws = find_workspace(&workspaces, &workspace)?;
                snapshots
                    .set_baseline_sync(&ws.id, &rev)
                    .map_err(|e| e.to_string())?;
                let val = json!({ "workspaceId": ws.id, "baselineRevId": rev });
                print_output(
                    cli.json,
                    &val,
                    &format!("已将工作区 {} 基线切换为 {}", ws.name, rev),
                );
            }
        },
        Commands::Review { action } => match action {
            ReviewAction::List { workspace, status } => {
                let ws = find_workspace(&workspaces, &workspace)?;
                let filter_status = match status {
                    Some(s) => Some(parse_review_status(&s).map_err(|e| e.to_string())?),
                    None => None,
                };
                let all = reviews.list_reviews(&ws.id).map_err(|e| e.to_string())?;
                let filtered: Vec<_> = all
                    .into_iter()
                    .filter(|r| filter_status.map(|s| s == r.status).unwrap_or(true))
                    .collect();
                let val = serde_json::to_value(&filtered).map_err(|e| e.to_string())?;
                let lines = if filtered.is_empty() {
                    format!("工作区 {} 暂无匹配的审核记录", ws.name)
                } else {
                    filtered
                        .iter()
                        .map(|r| {
                            format!(
                                "- [{:?}] {} (by {}) {}",
                                r.status, r.rel_path, r.actor, r.human_note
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
                let ws = find_workspace(&workspaces, &workspace)?;
                let parsed_status = parse_review_status(&status).map_err(|e| e.to_string())?;
                let resolved_hash = match hash {
                    Some(h) => h,
                    None => {
                        let (entries, _) = load_workspace_entries(&ws, &snapshots, None)?;
                        let norm = path.trim().replace('\\', "/");
                        entries
                            .iter()
                            .find(|e| e.asset_ref.rel_path.replace('\\', "/") == norm)
                            .map(resolve_asset_review_hash)
                            .unwrap_or_default()
                    }
                };
                let rec = reviews
                    .set_review_sync(
                        &ws.id,
                        &path,
                        &resolved_hash,
                        parsed_status,
                        note,
                        consumer_note,
                        "cli",
                    )
                    .map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&rec).map_err(|e| e.to_string())?;
                print_output(
                    cli.json,
                    &val,
                    &format!("已回写审核状态: {} -> {:?}", rec.rel_path, rec.status),
                );
            }
            ReviewAction::Lint { workspace, rev } => {
                let ws = find_workspace(&workspaces, &workspace)?;
                let (entries, _scope) = load_workspace_entries(&ws, &snapshots, rev.as_deref())?;
                let cfg = reviews
                    .get_workspace_config(&ws.id)
                    .map_err(|e| e.to_string())?;
                let report = run_lint_and_governance(
                    &ws.id,
                    &entries,
                    |e| resolve_entry_file_path(e, &ws, &snapshots),
                    &cfg.lint_rules,
                );
                let val = serde_json::to_value(&report).map_err(|e| e.to_string())?;
                let summary = format!(
                    "Lint 体检完成 ({}): 健康分 {}/100 · 错误 {} · 警告 {} · 提示 {} · 重复组 {}",
                    ws.name,
                    report.summary.health_score,
                    report.summary.error_count,
                    report.summary.warning_count,
                    report.summary.info_count,
                    report.summary.duplicate_group_count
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
                let ws = find_workspace(&workspaces, &workspace)?;
                let lookup = reviews
                    .build_review_lookup(&ws.id)
                    .map_err(|e| e.to_string())?;
                let mut rows = Vec::new();
                let subtitle;
                if let (Some(f), Some(t)) = (from.as_deref(), to.as_deref()) {
                    let root = workspace_root_path(&ws).ok();
                    let diff = snapshots
                        .diff_revisions_sync(&ws.id, f, t, root.as_deref())
                        .map_err(|e| e.to_string())?;
                    subtitle = format!(
                        "{} -> {}",
                        diff.from_rev
                            .as_ref()
                            .map(|r| r.id.as_str())
                            .unwrap_or("empty"),
                        diff.to_rev.id
                    );
                    for item in diff.items {
                        let asset = item.new_asset.as_ref().or(item.old_asset.as_ref());
                        let hash = asset.map(resolve_asset_review_hash).unwrap_or_default();
                        let rev_rec = lookup.find(&item.rel_path, &hash);
                        rows.push(ReportAssetRow {
                            rel_path: item.rel_path,
                            change: change_str(item.change).into(),
                            status: rev_rec.map(|r| r.status).unwrap_or(ReviewStatus::Pending),
                            size_bytes: asset.map(|a| a.size_bytes).unwrap_or(0),
                            width: asset.and_then(|a| a.width),
                            height: asset.and_then(|a| a.height),
                            human_note: rev_rec.map(|r| r.human_note.clone()).unwrap_or_default(),
                            consumer_note: rev_rec
                                .map(|r| r.consumer_note.clone())
                                .unwrap_or_default(),
                            lint_warnings: 0,
                            ai_verdict: None,
                        });
                    }
                } else {
                    let (entries, scope) = load_workspace_entries(&ws, &snapshots, None)?;
                    subtitle = scope;
                    for e in entries {
                        let hash = resolve_asset_review_hash(&e);
                        let rev_rec = lookup.find(&e.asset_ref.rel_path, &hash);
                        rows.push(ReportAssetRow {
                            rel_path: e.asset_ref.rel_path,
                            change: "current".into(),
                            status: rev_rec.map(|r| r.status).unwrap_or(ReviewStatus::Pending),
                            size_bytes: e.size_bytes,
                            width: e.width,
                            height: e.height,
                            human_note: rev_rec.map(|r| r.human_note.clone()).unwrap_or_default(),
                            consumer_note: rev_rec
                                .map(|r| r.consumer_note.clone())
                                .unwrap_or_default(),
                            lint_warnings: 0,
                            ai_verdict: None,
                        });
                    }
                }

                let title = format!("{} 美术资产审核报告", ws.name);
                let content = if format.eq_ignore_ascii_case("md")
                    || format.eq_ignore_ascii_case("markdown")
                {
                    generate_markdown_report(&title, &ws.name, &subtitle, &rows)
                } else {
                    generate_html_report(&title, &ws.name, &subtitle, &rows)
                };
                reviews
                    .write_report_file(&out, &content)
                    .map_err(|e| e.to_string())?;
                let val = json!({
                    "workspaceId": ws.id,
                    "format": format,
                    "outPath": out.to_string_lossy(),
                    "itemCount": rows.len()
                });
                print_output(
                    cli.json,
                    &val,
                    &format!("已导出审核报告 ({} 项): {}", rows.len(), out.display()),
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
                let ws = find_workspace(&workspaces, &workspace)?;
                let mut ws_cfg = reviews
                    .get_workspace_config(&ws.id)
                    .map_err(|e| e.to_string())?;
                let mut sync_cfg: ExportSyncConfig = ws_cfg.export_sync.clone();
                if let Some(o) = out {
                    sync_cfg.target_root = o.to_string_lossy().to_string();
                }
                if trim {
                    sync_cfg.trim_transparent = true;
                }
                if align4 {
                    sync_cfg.align_multiple_of_4 = true;
                }
                if write_unity_meta {
                    sync_cfg.write_unity_meta = true;
                }
                if no_backup {
                    sync_cfg.backup_before_overwrite = false;
                }

                let (entries, _) = load_workspace_entries(&ws, &snapshots, None)?;
                let lookup = reviews
                    .build_review_lookup(&ws.id)
                    .map_err(|e| e.to_string())?;
                let target_status = parse_review_status(&status).map_err(|e| e.to_string())?;
                let explicit_paths: Option<HashSet<String>> = paths.map(|p| {
                    p.split(',')
                        .map(|s| s.trim().replace('\\', "/"))
                        .filter(|s| !s.is_empty())
                        .collect()
                });

                let mut items = Vec::new();
                for e in &entries {
                    let rel = e.asset_ref.rel_path.replace('\\', "/");
                    let hash = resolve_asset_review_hash(e);
                    let rev_rec = lookup.find(&rel, &hash);
                    let include = if let Some(ref set) = explicit_paths {
                        set.contains(&rel)
                    } else {
                        rev_rec
                            .map(|r| r.status == target_status)
                            .unwrap_or(false)
                    };
                    if !include {
                        continue;
                    }
                    let Some(src_path) = resolve_entry_file_path(e, &ws, &snapshots) else {
                        continue;
                    };
                    items.push(SyncItemInput {
                        rel_path: rel,
                        source_path: src_path,
                        content_hash: hash,
                        human_note: rev_rec.map(|r| r.human_note.clone()).unwrap_or_default(),
                        nine_slice_override: None,
                    });
                }

                if dry_run {
                    let preview = preview_sync(&ws.id, &sync_cfg, &items)
                        .map_err(|e| e.to_string())?;
                    let val = serde_json::to_value(&preview).map_err(|e| e.to_string())?;
                    print_output(
                        cli.json,
                        &val,
                        &format!(
                            "[Dry-Run] 预计同步 {} 项（新增 {} / 覆盖 {} / 回写 .meta {}）-> {}",
                            preview.total_items,
                            preview.new_count,
                            preview.overwrite_count,
                            preview.meta_patch_count,
                            preview.target_root
                        ),
                    );
                } else {
                    let res = execute_sync(&ws.id, &reviews.backups_dir(), &sync_cfg, &items)
                        .map_err(|e| e.to_string())?;
                    let _ = reviews.record_sync_result(&res);
                    if sync_cfg.auto_mark_synced {
                        for item in &items {
                            if res.marked_synced_paths.contains(&item.rel_path) {
                                let _ = reviews.set_review_sync(
                                    &ws.id,
                                    &item.rel_path,
                                    &item.content_hash,
                                    ReviewStatus::Synced,
                                    None,
                                    Some(format!("CLI synced to {}", res.target_root)),
                                    "cli",
                                );
                            }
                        }
                    }
                    ws_cfg.export_sync = sync_cfg;
                    let _ = reviews.set_workspace_config(&ws.id, &ws_cfg);

                    let val = serde_json::to_value(&res).map_err(|e| e.to_string())?;
                    print_output(
                        cli.json,
                        &val,
                        &format!(
                            "同步完成: 新增 {} / 覆盖 {} / 相同跳过 {} / 失败 {} / Unity .meta 更新 {}",
                            res.exported_count,
                            res.overwritten_count,
                            res.skipped_identical_count,
                            res.failed_count,
                            res.unity_meta_updated_count
                        ),
                    );
                }
            }
        },
        Commands::Agent { action } => match action {
            AgentAction::Detect => {
                let tools = agents.detect_tools().map_err(|e| e.to_string())?;
                let val = serde_json::to_value(&tools).map_err(|e| e.to_string())?;
                let lines = tools
                    .iter()
                    .map(|t| {
                        format!(
                            "- {:<18} {} {}",
                            t.display_name,
                            if t.installed { "[OK]" } else { "[--]" },
                            t.resolved_path.as_deref().unwrap_or("未检测到")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                print_output(cli.json, &val, &lines);
            }
            AgentAction::List { workspace, limit } => {
                let ws = find_workspace(&workspaces, &workspace)?;
                let items = agents
                    .list_item_reviews(&ws.id, None, limit)
                    .map_err(|e| e.to_string())?;
                let dirs = agents
                    .list_directory_reviews(&ws.id, limit)
                    .map_err(|e| e.to_string())?;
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
                        ws.name,
                        items.len(),
                        dirs.len()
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

    #[test]
    fn cli_end_to_end_workspace_review_and_sync_workflow() {
        let tmp = std::env::temp_dir().join(format!("vexel_cli_e2e_{}", Uuid::new_v4()));
        let data_dir = tmp.join("data");
        let asset_dir = tmp.join("assets");
        let unity_dir = tmp.join("unity");
        fs::create_dir_all(&asset_dir).unwrap();
        fs::write(asset_dir.join("icon.txt"), b"hello vexel").unwrap();

        let ws_store = WorkspaceStore::open(&data_dir).unwrap();
        let ws = ws_store
            .upsert(WorkspaceConfig {
                id: "ws_cli_1".into(),
                name: "CliTest".into(),
                source_kind: "local".into(),
                version_provider: None,
                settings: json!({ "rootPath": asset_dir.to_string_lossy() }),
            })
            .unwrap();

        let rev_engine = ReviewEngine::open(data_dir.join("reviews")).unwrap();
        rev_engine
            .set_review_sync(
                &ws.id,
                "icon.txt",
                "",
                ReviewStatus::Approved,
                Some("ok".into()),
                None,
                "cli",
            )
            .unwrap();

        let cli = Cli::parse_from([
            "vexel-cli",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--json",
            "review",
            "sync",
            "--workspace",
            "CliTest",
            "--out",
            unity_dir.to_str().unwrap(),
        ]);
        run(cli).unwrap();
        assert!(unity_dir.join("icon.txt").is_file());

        let _ = fs::remove_dir_all(&tmp);
    }
}
