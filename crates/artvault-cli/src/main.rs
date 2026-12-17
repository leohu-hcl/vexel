use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Mutex;

use clap::{Parser, Subcommand};
use serde_json::json;

use artvault_core::agent_review::detect_agent_tools;
use artvault_core::config::{load_global_config, resolve_vault_root, save_global_config};
use artvault_core::models::{
    AgentRiskLevel, AgentToolKind, AgentVerdict, ChangeType, DirectoryReviewIssue,
    ExportProcessOptions, ReviewIssueCategory, ReviewIssueSeverity, ReviewStatus, RevisionEntry,
};
use artvault_core::review_export::{
    build_artist_feedback_from_issues, commit_directory_review, export_directory_review_bundle,
    prepare_directory_review, DirectoryReviewCommitInput,
};
use artvault_core::VaultEngine;

#[derive(Parser)]
#[command(
    name = "artvault-cli",
    version,
    about = "ArtVault CLI — 面向人工与 AI Agent Skill 的美术资源快照管理命令行工具"
)]
struct Cli {
    /// 指定本地仓库根目录（覆盖 ARTVAULT_ROOT 与全局配置）
    #[arg(long, global = true)]
    vault: Option<PathBuf>,

    /// 以严格 JSON 格式输出结果（供 Agent Skill 解析）
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// 查看或修改全局配置
    Config {
        #[command(subcommand)]
        action: ConfigAction,
    },
    /// 管理 NAS 监听项目
    Project {
        #[command(subcommand)]
        action: ProjectAction,
    },
    /// 扫描 NAS 变更（Dry-run 预检，不写入快照）
    Scan {
        #[arg(long)]
        project: String,
        /// 忽略快速缓存，强制全量计算内容哈希
        #[arg(long)]
        strict: bool,
    },
    /// 扫描并拉取变更入库生成新快照
    Ingest {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "")]
        note: String,
        /// 逗号分隔标签
        #[arg(long, default_value = "")]
        tags: String,
        #[arg(long)]
        strict: bool,
        #[arg(long)]
        allow_empty: bool,
    },
    /// 列出项目的快照版本历史
    Revisions {
        #[arg(long)]
        project: String,
    },
    /// 列出指定快照中的全部资源条目
    Entries {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 包含被项目忽略规则排除的历史快照条目
        #[arg(long)]
        include_ignored: bool,
    },
    /// 计算跨版本净变更（默认对比 baseline -> latest）
    Diff {
        #[arg(long)]
        project: String,
        /// 起始版本（baseline / r1 / prev / empty）
        #[arg(long, default_value = "baseline")]
        from: String,
        /// 目标版本（latest / r5）
        #[arg(long, default_value = "latest")]
        to: String,
        /// 按审核门禁状态过滤（pending / approved / rejected / synced / ignored）
        #[arg(long)]
        status: Option<String>,
    },
    /// 导出指定版本或符合门禁状态的变更资源到目标目录
    Export {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 逗号分隔的相对路径；留空时若指定了 --status 则按 Diff 状态导出，否则导出整版
        #[arg(long)]
        paths: Option<String>,
        /// 结合 --from 与 --rev，仅导出某审核状态（如 approved）的变更文件
        #[arg(long)]
        status: Option<String>,
        #[arg(long, default_value = "baseline")]
        from: String,
        #[arg(long)]
        out: PathBuf,
        /// 扁平化导出（不保留子目录层级）
        #[arg(long)]
        flat: bool,
        /// 导出 PNG 时自动裁去四周透明留白（不改动本地 CAS 原始文件）
        #[arg(long)]
        trim: bool,
        /// 导出 PNG 时将画布居中补齐至 4 的倍数尺寸（不改动本地 CAS 原始文件）
        #[arg(long)]
        align4: bool,
        /// 若导出位置已有 Unity `.meta` 且审核备注含九宫格参数，则无损回写 `spriteBorder`
        #[arg(long)]
        write_unity_meta: bool,
    },
    /// 按项目目录映射规则一键同步已放行资产到目标 Unity/游戏工程，并自动回写已同步状态
    Sync {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "baseline")]
        from: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 按审核状态筛选要同步的变更项（默认 approved）
        #[arg(long, default_value = "approved")]
        status: String,
        /// 可选：逗号分隔的指定相对路径（覆盖 --status）
        #[arg(long)]
        paths: Option<String>,
        /// 可选：覆盖项目配置中的目标引擎工程根目录
        #[arg(long)]
        out: Option<PathBuf>,
        /// 导出 PNG 时自动裁去四周透明留白
        #[arg(long)]
        trim: bool,
        /// 导出 PNG 时自动补齐至 4 的倍数尺寸
        #[arg(long)]
        align4: bool,
        /// 若目标目录已存在 Unity `.meta` 且含九宫格备注，无损更新 `spriteBorder`
        #[arg(long)]
        write_unity_meta: bool,
        /// 跳过覆盖前备份
        #[arg(long)]
        no_backup: bool,
        /// 仅预演映射路径与覆盖清单，不实际写盘
        #[arg(long)]
        dry_run: bool,
    },
    /// 更新审核/消费状态并回写备注（供人工或 Agent Skill 回写落盘路径）
    Review {
        #[command(subcommand)]
        action: ReviewAction,
    },
    /// 读写画布返修图钉/红框批注（供外部 Agent Skill 读取历史返修项或在图上打标）
    Annotate {
        #[command(subcommand)]
        action: AnnotateAction,
    },
    /// 设置当前 UI 基线版本
    Baseline {
        #[command(subcommand)]
        action: BaselineAction,
    },
    /// 生成独立 HTML 或 Markdown 变更报告
    Report {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "baseline")]
        from: String,
        #[arg(long, default_value = "latest")]
        to: String,
        #[arg(long, default_value = "html")]
        format: String,
        #[arg(long)]
        out: PathBuf,
        /// 仅导出已打回（rejected）条目的美术返修工单
        #[arg(long)]
        only_rejected: bool,
    },
    /// 查看本地仓库存储与 CAS 去重统计
    Stats,
    /// 全库资产治理分析（精确重复、RGBA 视觉相似图、目录体积与显存预算）
    Governance {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 视觉相似度最低阈值（70-99，越高越严格，默认 92）
        #[arg(long, default_value_t = 92)]
        min_similarity: u8,
        /// 仅报告跨目录的相似贴图（排除同目录成套按钮/扑克等变体）
        #[arg(long)]
        cross_dir_only: bool,
        /// 包含标注/效果图等 skip_lint_globs 文件（默认自动排除）
        #[arg(long)]
        include_skipped: bool,
        /// 先为历史图片补算缺失的 dHash 与主色调索引
        #[arg(long)]
        backfill: bool,
    },
    /// 清理不再被任何快照引用的孤立 CAS 对象与缩略图/预览缓存
    Gc {
        /// 仅预检统计可释放空间，不实际删除文件
        #[arg(long)]
        dry_run: bool,
    },
    /// 校验本地 CAS 仓库对象完整性（文件存在性、体积及可选全量 SHA-256）
    Verify {
        /// 重新计算每个 CAS 对象完整 SHA-256 哈希
        #[arg(long)]
        full_hash: bool,
    },
    /// 管理快照版本（删除非基线快照等）
    Revision {
        #[command(subcommand)]
        action: RevisionAction,
    },
    /// 检测或调用本机 AI Agent 工具进行资源审核（omp/codex/claude/pi/agy）
    Agent {
        #[command(subcommand)]
        action: AgentAction,
    },
    /// 目录级切图验收工作流（prepare 预检挂载 / commit 提交并生成标注与 HTML 报告 / run 调用外部 Agent / reexport 重导）
    DirReview {
        #[command(subcommand)]
        action: DirReviewAction,
    },
    /// 本地离线 PP-OCRv5 标注图文字识别（status / install / run / asset / clear-cache）
    Ocr {
        #[command(subcommand)]
        action: OcrAction,
    },
}

#[derive(Subcommand)]
enum OcrAction {
    /// 查看本地 PP-OCRv5 模型安装状态与缓存统计
    Status {
        /// 指定模型规格（mobile / server），留空沿用全局配置
        #[arg(long)]
        variant: Option<String>,
        /// 指定模型目录，留空使用默认配置目录
        #[arg(long)]
        models_dir: Option<PathBuf>,
    },
    /// 一键下载并校验 PP-OCRv5 ONNX 模型权重与字典（支持国内 ModelScope + GitHub 双镜像）
    Install {
        /// 模型规格：mobile（约 21 MB，CPU 极速）或 server（约 165 MB，最高精度）
        #[arg(long)]
        variant: Option<String>,
        /// 指定模型保存目录，留空使用默认配置目录
        #[arg(long)]
        models_dir: Option<PathBuf>,
        /// 强制重新下载覆盖已有文件
        #[arg(long)]
        force: bool,
    },
    /// 直接对任意本地图片文件运行 PP-OCRv5 文字识别
    Run {
        /// 待识别图片路径（PNG/JPG/WebP/BMP/TGA/TIFF/SVG 等）
        #[arg(long)]
        file: PathBuf,
        /// 模型规格（mobile / server），留空沿用全局配置
        #[arg(long)]
        variant: Option<String>,
        /// 指定模型目录
        #[arg(long)]
        models_dir: Option<PathBuf>,
        /// 关闭大图滑窗切片（默认对 >1800px 标注图自动切片以防小字漏检）
        #[arg(long)]
        no_tile: bool,
        /// 最低置信度过滤阈值（0.0-1.0，默认沿用全局配置 0.60）
        #[arg(long)]
        min_confidence: Option<f32>,
    },
    /// 对仓库内指定项目的资产运行 PP-OCRv5 识别（自动按 sha256 命中 SQLite 缓存）
    Asset {
        #[arg(long)]
        project: String,
        #[arg(long)]
        path: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 模型规格（mobile / server），留空沿用全局配置
        #[arg(long)]
        variant: Option<String>,
        /// 忽略缓存强制重算
        #[arg(long)]
        force: bool,
    },
    /// 清空当前仓库 SQLite 中的 OCR 识别缓存
    ClearCache,
}

#[derive(Subcommand)]
enum DirReviewAction {
    /// 执行确定性像素预检、宿主/关联工程预扫描，并挂载只读工作区与子模块清单（供当前或外部 Agent 直接看图验收）
    Prepare {
        #[arg(long)]
        project: String,
        /// 目标目录相对路径（留空表示项目根目录）
        #[arg(long, default_value = "")]
        dir: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 不递归子目录（仅当前层）
        #[arg(long)]
        no_subdirs: bool,
        /// 不自动排除 .meta/.mat 等杂项
        #[arg(long)]
        include_noise: bool,
        /// 可选：指定只读工作区输出目录（留空则自动创建在 <vault_root>/.agent_workspaces/）
        #[arg(long)]
        workspace: Option<PathBuf>,
        /// 仅执行预检与清单分析，不复制文件到工作区
        #[arg(long)]
        no_stage: bool,
    },
    /// 提交结构化目录验收 JSON，自动合并像素预检、生成标注切图与 HTML/MD/JSON 报告，并写回 vault.db
    Commit {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "")]
        dir: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 审核结果 JSON 文件路径（包含 summary / issues / suppress_deterministic_ids / items）
        #[arg(long)]
        input: PathBuf,
        /// 覆盖记录中的审核工具名（默认读取 JSON 或 antigravity）
        #[arg(long)]
        tool: Option<String>,
        /// 覆盖记录中的模型名
        #[arg(long)]
        model: Option<String>,
        /// 不自动合并确定性像素预检（仅使用 input 中的 issues）
        #[arg(long)]
        no_merge_precheck: bool,
        /// 可选：自定义标准化审核目录输出路径
        #[arg(long)]
        out: Option<PathBuf>,
        /// 仅写库不导出 HTML / 标注切图目录
        #[arg(long)]
        no_export: bool,
        /// 标记本次审核未包含子目录
        #[arg(long)]
        no_subdirs: bool,
    },
    /// 直接从命令行调用本机外部 AI Agent（codex/claude/agy/omp/pi）并发执行整目录验收并自动导出报告
    Run {
        #[arg(long)]
        project: String,
        #[arg(long, default_value = "")]
        dir: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// 指定外部工具（omp / codex / claude / pi / agy），留空沿用全局配置
        #[arg(long)]
        tool: Option<String>,
        /// 指定模型，留空沿用全局配置
        #[arg(long)]
        model: Option<String>,
        /// 临时补充审核要求
        #[arg(long, default_value = "")]
        extra: String,
        /// 跳过已有同指纹 AI 审核的文件
        #[arg(long)]
        skip_reviewed: bool,
        /// 仅审核当前目录，不递归子目录
        #[arg(long)]
        no_subdirs: bool,
        /// 可选：自定义标准化审核目录输出路径
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// 按最新勾选或指定 JSON 重新导出历史目录审核的 HTML 报告与标注切图
    Reexport {
        #[arg(long)]
        review_id: i64,
        /// 可选：更新后的 DirectoryReviewIssue[] JSON 文件路径
        #[arg(long)]
        input: Option<PathBuf>,
        /// 可选：覆盖导出目标目录（留空则原位更新）
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
enum AgentAction {
    /// 检测本机已安装的 Agent CLI 工具
    Detect,
    /// 调用指定 Agent 审核单条资源变更
    Review {
        #[arg(long)]
        project: String,
        #[arg(long)]
        path: String,
        #[arg(long, default_value = "baseline")]
        from: String,
        #[arg(long, default_value = "latest")]
        to: String,
        /// 指定工具（omp / codex / claude / pi / agy），留空使用全局配置
        #[arg(long)]
        tool: Option<String>,
        /// 指定模型，留空使用全局配置
        #[arg(long)]
        model: Option<String>,
    },
}

#[derive(Subcommand)]
enum ConfigAction {
    Show,
    SetRoot { path: PathBuf },
}

#[derive(Subcommand)]
enum ProjectAction {
    List,
    Add {
        #[arg(long)]
        name: String,
        #[arg(long)]
        source: String,
    },
    CheckSource {
        path: String,
    },
    /// 导出脱敏后的项目规范包 (.artvault-profile.json)，方便团队共享体检/AI/映射规则
    ExportProfile {
        #[arg(long)]
        project: String,
        #[arg(long)]
        out: PathBuf,
    },
    /// 将团队规范包 (.artvault-profile.json) 应用到指定项目（保留本地路径与 Webhook 密钥）
    ImportProfile {
        #[arg(long)]
        project: String,
        #[arg(long)]
        file: PathBuf,
    },
}

#[derive(Subcommand)]
enum ReviewAction {
    Set {
        #[arg(long)]
        project: String,
        #[arg(long)]
        path: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        human_note: Option<String>,
        #[arg(long)]
        consumer_note: Option<String>,
        #[arg(long, default_value = "agent")]
        by: String,
    },
    History {
        #[arg(long)]
        project: String,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
}

#[derive(Subcommand)]
enum AnnotateAction {
    /// 列出指定资产的当前与历史画布批注
    List {
        #[arg(long)]
        project: String,
        #[arg(long)]
        path: String,
        /// 仅列出尚未标记修复的批注
        #[arg(long)]
        only_unresolved: bool,
    },
    /// 在指定资产画布上添加图钉(pin)或红框(rect)返修批注（归一化 0~1 坐标）
    Add {
        #[arg(long)]
        project: String,
        #[arg(long)]
        path: String,
        #[arg(long, default_value = "latest")]
        rev: String,
        /// pin 或 rect
        #[arg(long, default_value = "pin")]
        kind: String,
        #[arg(long)]
        x: f64,
        #[arg(long)]
        y: f64,
        #[arg(long, default_value_t = 0.0)]
        w: f64,
        #[arg(long, default_value_t = 0.0)]
        h: f64,
        #[arg(long)]
        comment: String,
        #[arg(long, default_value = "agent:cli")]
        by: String,
    },
    /// 将指定批注标记为已修复（加 --reopen 重新打开）
    Resolve {
        #[arg(long)]
        id: i64,
        #[arg(long)]
        reopen: bool,
    },
    /// 删除指定批注
    Delete {
        #[arg(long)]
        id: i64,
    },
}

#[derive(Subcommand)]
enum BaselineAction {
    Set {
        #[arg(long)]
        project: String,
        #[arg(long)]
        rev: String,
    },
}

#[derive(Subcommand)]
enum RevisionAction {
    /// 删除指定非基线快照（后续可执行 `artvault-cli gc` 回收孤立磁盘对象）
    Delete {
        #[arg(long)]
        project: String,
        #[arg(long)]
        rev: String,
    },
}

fn parse_status(s: &str) -> anyhow::Result<ReviewStatus> {
    ReviewStatus::from_str(&s.to_lowercase()).ok_or_else(|| {
        anyhow::anyhow!(
            "无效的状态 '{}', 可选值: pending, approved, rejected, synced, ignored",
            s
        )
    })
}

fn open_engine(vault: Option<&PathBuf>) -> anyhow::Result<VaultEngine> {
    let root = resolve_vault_root(vault.map(|p| p.as_path()))?;
    Ok(VaultEngine::open(root)?)
}

fn run(cli: Cli) -> anyhow::Result<()> {
    let as_json = cli.json;
    match cli.command {
        Commands::Config { action } => match action {
            ConfigAction::Show => {
                let cfg = load_global_config()?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&cfg)?);
                } else {
                    println!(
                        "Vault Root: {}",
                        cfg.vault_root.as_deref().unwrap_or("(未配置)")
                    );
                    println!("Theme: {}", cfg.theme);
                }
            }
            ConfigAction::SetRoot { path } => {
                let mut cfg = load_global_config()?;
                cfg.vault_root = Some(path.to_string_lossy().to_string());
                save_global_config(&cfg)?;
                let _ = VaultEngine::open(&path)?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "ok": true,
                            "vault_root": cfg.vault_root
                        }))?
                    );
                } else {
                    println!("已设置本地仓库根目录: {}", path.display());
                }
            }
        },
        Commands::Project { action } => match action {
            ProjectAction::List => {
                let engine = open_engine(cli.vault.as_ref())?;
                let projects = engine.list_projects()?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&projects)?);
                } else if projects.is_empty() {
                    println!("暂无监听项目。");
                } else {
                    for p in projects {
                        println!(
                            "{} | {} | {} | latest={} | baseline={}",
                            p.id,
                            p.name,
                            p.source_path,
                            p.latest_seq
                                .map(|s| format!("r{:03}", s))
                                .unwrap_or_else(|| "-".into()),
                            p.baseline_seq
                                .map(|s| format!("r{:03}", s))
                                .unwrap_or_else(|| "-".into()),
                        );
                    }
                }
            }
            ProjectAction::Add { name, source } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let proj = engine.create_project(&name, &source, None)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&proj)?);
                } else {
                    println!("已创建项目 {} ({})", proj.name, proj.id);
                }
            }
            ProjectAction::CheckSource { path } => {
                let res = artvault_core::storage::check_source_accessible(&path);
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res)?);
                } else if res.accessible {
                    println!(
                        "源目录可访问: {}（抽样发现 {} 项）",
                        res.normalized_path, res.sample_entries
                    );
                } else {
                    println!(
                        "源目录不可访问: {}",
                        res.error.unwrap_or_else(|| "未知错误".into())
                    );
                }
            }
            ProjectAction::ExportProfile { project, out } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let bundle = engine.export_project_profile(&project)?;
                if let Some(parent) = out.parent() {
                    if !parent.as_os_str().is_empty() {
                        std::fs::create_dir_all(parent)?;
                    }
                }
                std::fs::write(&out, serde_json::to_string_pretty(&bundle)?)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&bundle)?);
                } else {
                    println!("已导出项目规范包至: {}", out.display());
                }
            }
            ProjectAction::ImportProfile { project, file } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let raw = std::fs::read_to_string(&file)?;
                let bundle: artvault_core::models::ProjectProfileBundle =
                    serde_json::from_str(&raw)?;
                let updated = engine.apply_project_profile(&project, &bundle)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&updated)?);
                } else {
                    println!(
                        "已将规范包（源自 {}）导入到项目 {}",
                        bundle.source_project_name, updated.name
                    );
                }
            }
        },
        Commands::Scan { project, strict } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let res = engine.scan_preview(&project, strict)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                println!(
                    "扫描完成 ({}ms): 共 {} 个文件，变动={} (+{} ~{} ⇄{} -{})，仅元数据={}",
                    res.duration_ms,
                    res.scanned_files,
                    res.items.len(),
                    res.added,
                    res.modified,
                    res.renamed,
                    res.deleted,
                    res.metadata_only
                );
            }
        }
        Commands::Ingest {
            project,
            note,
            tags,
            strict,
            allow_empty,
        } => {
            let mut engine = open_engine(cli.vault.as_ref())?;
            let tag_list: Vec<String> = tags
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let rev = engine.ingest(&project, "cli", &note, &tag_list, strict, allow_empty)?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "created": rev.is_some(),
                        "revision": rev
                    }))?
                );
            } else if let Some(r) = rev {
                println!(
                    "已生成快照 r{:03} ({}): +{} ~{} ⇄{} -{}",
                    r.seq_no, r.id, r.stats.added, r.stats.modified, r.stats.renamed, r.stats.deleted
                );
            } else {
                println!("未检测到任何变更，跳过创建空快照（可加 --allow-empty 强制创建）。");
            }
        }
        Commands::Revisions { project } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let revs = engine.list_revisions(&project)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&revs)?);
            } else {
                for r in revs {
                    let pin = if r.is_baseline { " [基线]" } else { "" };
                    println!(
                        "r{:03}{} | +{} ~{} ⇄{} -{} | 待审:{} 放行:{} 已同步:{} | {}",
                        r.seq_no,
                        pin,
                        r.stats.added,
                        r.stats.modified,
                        r.stats.renamed,
                        r.stats.deleted,
                        r.review_progress.pending,
                        r.review_progress.approved,
                        r.review_progress.synced,
                        r.note
                    );
                }
            }
        }
        Commands::Entries {
            project,
            rev,
            include_ignored,
        } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let entries =
                engine.get_revision_entries_with_options(&project, &rev, include_ignored)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&entries)?);
            } else {
                for e in entries {
                    let ign = if e.ignored_by_rule { " [已忽略]" } else { "" };
                    println!(
                        "{} ({} B, {}){}",
                        e.rel_path,
                        e.size,
                        e.storage_state.as_str(),
                        ign
                    );
                }
            }
        }
        Commands::Diff {
            project,
            from,
            to,
            status,
        } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let status_filter = match status {
                Some(s) => Some(parse_status(&s)?),
                None => None,
            };
            let from_opt = if from.eq_ignore_ascii_case("empty") {
                None
            } else {
                Some(from.as_str())
            };
            let diff = engine.diff(&project, from_opt, &to, status_filter)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&diff)?);
            } else {
                println!(
                    "对比 {} -> r{:03}: 共 {} 项 (+{} ~{} ⇄{} -{}, 尺寸变动={})",
                    diff.from_revision
                        .as_ref()
                        .map(|r| format!("r{:03}", r.seq_no))
                        .unwrap_or_else(|| "empty".into()),
                    diff.to_revision.seq_no,
                    diff.items.len(),
                    diff.stats.added,
                    diff.stats.modified,
                    diff.stats.renamed,
                    diff.stats.deleted,
                    diff.stats.dimension_changed
                );
                for item in diff.items {
                    let dim_flag = if item.dimension_changed { " [⚠尺寸变化]" } else { "" };
                    println!(
                        "  [{}] [{}] {}{}",
                        item.change_type.as_str(),
                        item.review_status.as_str(),
                        item.rel_path,
                        dim_flag
                    );
                }
            }
        }
        Commands::Export {
            project,
            rev,
            paths,
            status,
            from,
            out,
            flat,
            trim,
            align4,
            write_unity_meta,
        } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let target_paths: Option<Vec<String>> = if let Some(p_str) = paths {
                Some(
                    p_str
                        .split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                )
            } else if let Some(st_str) = status {
                let st = parse_status(&st_str)?;
                let from_opt = if from.eq_ignore_ascii_case("empty") {
                    None
                } else {
                    Some(from.as_str())
                };
                let diff = engine.diff(&project, from_opt, &rev, Some(st))?;
                let list: Vec<String> = diff
                    .items
                    .into_iter()
                    .filter(|i| i.change_type != ChangeType::Deleted)
                    .map(|i| i.rel_path)
                    .collect();
                Some(list)
            } else {
                None
            };

            let opts = ExportProcessOptions {
                trim_transparent: trim,
                pad_align_4: align4,
                write_unity_meta_border: write_unity_meta,
                backup_before_overwrite: false,
            };
            let res = engine.export_files_with_options(
                &project,
                &rev,
                target_paths.as_deref(),
                &out,
                flat,
                &opts,
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                println!(
                    "已导出 {} 个文件到 {}（跳过仅元数据: {}，缺失: {}）",
                    res.exported.len(),
                    res.output_dir,
                    res.skipped_metadata_only.len(),
                    res.missing.len()
                );
            }
        }
        Commands::Sync {
            project,
            from,
            rev,
            status,
            paths,
            out,
            trim,
            align4,
            write_unity_meta,
            no_backup,
            dry_run,
        } => {
            let mut engine = open_engine(cli.vault.as_ref())?;
            let from_opt = if from.eq_ignore_ascii_case("empty") {
                None
            } else {
                Some(from.as_str())
            };
            let explicit_paths: Option<Vec<String>> = paths.map(|p_str| {
                p_str
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            });
            let st_opt = if explicit_paths.is_some() {
                None
            } else {
                Some(parse_status(&status)?)
            };
            let opts = ExportProcessOptions {
                trim_transparent: trim,
                pad_align_4: align4,
                write_unity_meta_border: write_unity_meta,
                backup_before_overwrite: !no_backup,
            };
            let res = engine.sync_to_target_project(
                &project,
                from_opt,
                &rev,
                explicit_paths.as_deref(),
                st_opt,
                out.as_deref(),
                &opts,
                dry_run,
            )?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else if res.dry_run {
                println!(
                    "同步预演 ({} 项，其中 {} 项与目标一致可跳过) -> {}",
                    res.previews.len(),
                    res.skipped_identical.len(),
                    res.target_project_root
                );
                for p in &res.previews {
                    let tag = if p.skipped_reason.as_deref() == Some("identical") {
                        " [已一致·跳过]"
                    } else if p.already_identical && p.meta_border_needs_update {
                        " [仅更新 .meta]"
                    } else if p.will_overwrite {
                        " [覆盖]"
                    } else {
                        " [新建]"
                    };
                    println!(
                        "  {} -> {}{}{}",
                        p.rel_path,
                        p.target_rel_path,
                        tag,
                        if p.meta_border_needs_update {
                            " [.meta 九宫格]"
                        } else {
                            ""
                        }
                    );
                }
            } else {
                println!(
                    "同步完成：写入 {} 项，跳过一致 {} 项，更新 Unity .meta {} 项，目标目录 {}",
                    res.synced.len(),
                    res.skipped_identical.len(),
                    res.meta_updated.len(),
                    res.target_project_root
                );
            }
        }
        Commands::Review { action } => match action {
            ReviewAction::Set {
                project,
                path,
                rev,
                status,
                human_note,
                consumer_note,
                by,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let parsed_status = match status {
                    Some(s) => Some(parse_status(&s)?),
                    None => None,
                };
                let rec = engine.set_review_by_path(
                    &project,
                    &rev,
                    &path,
                    parsed_status,
                    human_note,
                    consumer_note,
                    &by,
                )?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&rec)?);
                } else {
                    println!(
                        "已更新 {} 状态为 {} (by {})",
                        rec.rel_path,
                        rec.status.as_str(),
                        rec.updated_by
                    );
                }
            }
            ReviewAction::History { project, limit } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let logs = engine.list_audit_logs(&project, limit)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&logs)?);
                } else {
                    for l in logs {
                        println!(
                            "#{} [{}] {} : {} -> {} | {}",
                            l.id,
                            l.actor,
                            l.rel_path,
                            l.from_status.as_deref().unwrap_or("-"),
                            l.to_status,
                            l.note
                        );
                    }
                }
            }
        },
        Commands::Annotate { action } => match action {
            AnnotateAction::List {
                project,
                path,
                only_unresolved,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let mut anns = engine.list_annotations(&project, &path)?;
                if only_unresolved {
                    anns.retain(|a| !a.resolved);
                }
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&anns)?);
                } else if anns.is_empty() {
                    println!("该资产暂无批注。");
                } else {
                    for a in anns {
                        println!(
                            "[id={}] #{} [{}] [{}] ({:.2},{:.2} {}x{}) by {} : {}",
                            a.id,
                            a.seq_no,
                            if a.resolved { "已修" } else { "未结" },
                            a.kind,
                            a.x,
                            a.y,
                            a.w,
                            a.h,
                            a.author,
                            a.comment
                        );
                    }
                }
            }
            AnnotateAction::Add {
                project,
                path,
                rev,
                kind,
                x,
                y,
                w,
                h,
                comment,
                by,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let created = engine.add_annotation_by_path(
                    &project, &rev, &path, &kind, x, y, w, h, &comment, &by,
                )?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&created)?);
                } else {
                    println!(
                        "已添加批注 [id={}] #{} -> {} ({})",
                        created.id, created.seq_no, created.rel_path, created.comment
                    );
                }
            }
            AnnotateAction::Resolve { id, reopen } => {
                let engine = open_engine(cli.vault.as_ref())?;
                engine.update_annotation(id, None, Some(!reopen))?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "ok": true,
                            "id": id,
                            "resolved": !reopen
                        }))?
                    );
                } else {
                    println!(
                        "已将批注 id={} 标记为 {}",
                        id,
                        if reopen { "未修复" } else { "已修复" }
                    );
                }
            }
            AnnotateAction::Delete { id } => {
                let engine = open_engine(cli.vault.as_ref())?;
                engine.delete_annotation(id)?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({ "ok": true, "deleted_id": id }))?
                    );
                } else {
                    println!("已删除批注 id={}", id);
                }
            }
        },
        Commands::Baseline { action } => match action {
            BaselineAction::Set { project, rev } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let proj = engine.set_baseline(&project, &rev)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&proj)?);
                } else {
                    println!(
                        "已将项目 {} 的当前 UI 基线设置为 r{:03}",
                        proj.name,
                        proj.baseline_seq.unwrap_or(0)
                    );
                }
            }
        },
        Commands::Report {
            project,
            from,
            to,
            format,
            out,
            only_rejected,
        } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let from_opt = if from.eq_ignore_ascii_case("empty") {
                None
            } else {
                Some(from.as_str())
            };
            let saved = engine.generate_report_with_options(
                &project,
                from_opt,
                &to,
                &format,
                &out,
                only_rejected,
            )?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": true,
                        "output_path": saved,
                        "format": format
                    }))?
                );
            } else {
                println!("报告已生成: {}", saved);
            }
        }
        Commands::Stats => {
            let engine = open_engine(cli.vault.as_ref())?;
            let stats = engine.storage_stats()?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&stats)?);
            } else {
                println!(
                    "仓库: {} | 项目: {} | 快照: {} | 唯一对象: {} | 磁盘占用: {} B | 去重节省: {} B",
                    stats.vault_root,
                    stats.total_projects,
                    stats.total_revisions,
                    stats.total_unique_blobs,
                    stats.actual_disk_bytes,
                    stats.saved_bytes
                );
            }
        }
        Commands::Governance {
            project,
            rev,
            min_similarity,
            cross_dir_only,
            include_skipped,
            backfill,
        } => {
            let engine = open_engine(cli.vault.as_ref())?;
            if backfill {
                let bf = engine.backfill_visual_features(&project, &rev)?;
                if !as_json {
                    println!(
                        "视觉特征补算完成：新增 {}，跳过 {}，失败 {}",
                        bf.updated, bf.skipped, bf.failed
                    );
                }
            }
            let opts = artvault_core::analytics::SimilarityOptions {
                min_similarity_pct: min_similarity.clamp(70, 99),
                cross_dir_only,
                exclude_skip_lint: !include_skipped,
            };
            let report = engine.get_governance_report_with_options(&project, &rev, opts)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!(
                    "资产治理 r{:03}: 总文件 {} (图片 {}, 已建视觉索引 {}) | 精确重复 {} 组 (浪费 {} B) | 视觉相似 {} 组 | RGBA32 显存 {} B / ASTC 4x4 {} B",
                    report.revision_seq,
                    report.total_files,
                    report.total_images,
                    report.indexed_visual_images,
                    report.exact_duplicate_groups.len(),
                    report.exact_duplicate_wasted_bytes,
                    report.similar_groups.len(),
                    report.total_vram_rgba32_bytes,
                    report.total_vram_astc_4x4_bytes
                );
            }
        }
        Commands::Gc { dry_run } => {
            let mut engine = open_engine(cli.vault.as_ref())?;
            let report = engine.run_gc(dry_run)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!(
                    "{}: DB孤立对象={} | CAS实体={} | 缩略图={} | 预览图={} | 临时文件={} | {} {} B",
                    if dry_run { "GC 预检" } else { "GC 完成" },
                    report.removed_db_blobs,
                    report.removed_object_files,
                    report.removed_thumb_files,
                    report.removed_preview_files,
                    report.removed_tmp_files,
                    if dry_run { "可释放" } else { "已释放" },
                    report.freed_bytes
                );
            }
        }
        Commands::Verify { full_hash } => {
            let engine = open_engine(cli.vault.as_ref())?;
            let report = engine.verify_vault(full_hash)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else if report.ok {
                println!("仓库校验通过：共检查 {} 个实体对象，全部完好。", report.checked_blobs);
            } else {
                println!(
                    "仓库校验发现异常（已查 {}）：缺失={} | 体积不符={} | 哈希不符={}",
                    report.checked_blobs,
                    report.missing_files.len(),
                    report.size_mismatches.len(),
                    report.hash_mismatches.len()
                );
            }
        }
        Commands::Revision { action } => match action {
            RevisionAction::Delete { project, rev } => {
                let mut engine = open_engine(cli.vault.as_ref())?;
                engine.delete_revision(&project, &rev)?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "ok": true,
                            "deleted": rev
                        }))?
                    );
                } else {
                    println!("已删除快照 {}（可执行 `artvault-cli gc` 释放孤立磁盘对象）", rev);
                }
            }
        },
        Commands::Agent { action } => match action {
            AgentAction::Detect => {
                let cfg = load_global_config().unwrap_or_default();
                let list = detect_agent_tools(&cfg.agent_review);
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&list)?);
                } else {
                    for s in list {
                        println!(
                            "{:18} | {:6} | {}",
                            s.display_name,
                            if s.installed { "已安装" } else { "未找到" },
                            s.resolved_path.as_deref().unwrap_or("-")
                        );
                    }
                }
            }
            AgentAction::Review {
                project,
                path,
                from,
                to,
                tool,
                model,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let cfg = load_global_config().unwrap_or_default();
                let override_tool = match tool {
                    Some(t) => Some(match t.to_lowercase().as_str() {
                        "omp" => AgentToolKind::Omp,
                        "codex" => AgentToolKind::Codex,
                        "claude" | "claude-code" => AgentToolKind::Claude,
                        "pi" => AgentToolKind::Pi,
                        "agy" | "antigravity" => AgentToolKind::Agy,
                        other => anyhow::bail!("不支持的 Agent 工具: {}（可选: omp, codex, claude, pi, agy）", other),
                    }),
                    None => None,
                };
                let from_opt = if from.eq_ignore_ascii_case("empty") {
                    None
                } else {
                    Some(from.as_str())
                };
                let rec = engine.run_agent_review_single(
                    &project,
                    from_opt,
                    &to,
                    &path,
                    &cfg.agent_review,
                    override_tool,
                    model.as_deref(),
                )?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&rec)?);
                } else {
                    println!(
                        "[{} / {}] 结论={} 风险={} ({}ms)\n总结: {}",
                        rec.tool,
                        rec.model,
                        rec.verdict.as_str(),
                        rec.risk.as_str(),
                        rec.duration_ms,
                        rec.summary
                    );
                }
            }
        },
        Commands::DirReview { action } => match action {
            DirReviewAction::Prepare {
                project,
                dir,
                rev,
                no_subdirs,
                include_noise,
                workspace,
                no_stage,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let cfg = load_global_config().unwrap_or_default().agent_review;
                let prepared = prepare_directory_review(
                    &engine,
                    &project,
                    &rev,
                    &dir,
                    !no_subdirs,
                    !include_noise,
                    !no_stage,
                    workspace.as_deref(),
                    &cfg,
                )?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&prepared)?);
                } else {
                    let det_p0 = prepared
                        .deterministic_issues
                        .iter()
                        .filter(|i| i.severity == ReviewIssueSeverity::P0)
                        .count();
                    let det_p1 = prepared
                        .deterministic_issues
                        .iter()
                        .filter(|i| i.severity == ReviewIssueSeverity::P1)
                        .count();
                    println!(
                        "准备完成 [{}]: {} 子模块 · {} 切图 · {} 基准图 · {} 公共复用件",
                        if prepared.dir_path.is_empty() {
                            "/"
                        } else {
                            &prepared.dir_path
                        },
                        prepared.submodules.len(),
                        prepared.total_slices,
                        prepared.total_refs,
                        prepared.total_shared
                    );
                    println!(
                        "确定性前置体检: P0={} · P1={} | 宿主索引={} | 关联代码线索={}",
                        det_p0,
                        det_p1,
                        prepared.host_summary_lines.len(),
                        prepared.linked_code_lines.len()
                    );
                    if let Some(ws) = &prepared.workspace_dir {
                        println!("工作区目录: {}", ws);
                    }
                }
            }
            DirReviewAction::Commit {
                project,
                dir,
                rev,
                input,
                tool,
                model,
                no_merge_precheck,
                out,
                no_export,
                no_subdirs,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let raw = std::fs::read_to_string(&input)?;
                let mut payload: DirectoryReviewCommitInput = serde_json::from_str(&raw)?;
                if let Some(t) = tool {
                    payload.tool = t;
                }
                if let Some(m) = model {
                    payload.model = m;
                }
                let res = commit_directory_review(
                    &engine,
                    &project,
                    &rev,
                    &dir,
                    !no_subdirs,
                    !no_merge_precheck,
                    !no_export,
                    out.as_deref(),
                    payload,
                )?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res)?);
                } else {
                    println!(
                        "已写入审核记录 #{} [{}]: P0 阻断 {} 项 · P1 建议 {} 项（剔除 {} 项）",
                        res.record.id,
                        res.record.dir_path,
                        res.p0_count,
                        res.p1_count,
                        res.excluded_count
                    );
                    if let Some(b) = &res.bundle {
                        println!("标准化审核目录: {}", b.export_dir);
                        println!("HTML 报告: {}", b.html_path);
                        println!(
                            "标注图: {} 张问题切图 + {} 张基准图标注",
                            b.annotated_slice_count, b.annotated_ref_count
                        );
                    }
                }
            }
            DirReviewAction::Run {
                project,
                dir,
                rev,
                tool,
                model,
                extra,
                skip_reviewed,
                no_subdirs,
                out,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let proj = engine.get_project(&project)?;
                let base_cfg = load_global_config().unwrap_or_default().agent_review;
                let cfg = base_cfg.merged_with_project(&proj.config);
                let standard = proj.config.review_standard.clone();
                let override_tool = match tool {
                    Some(t) => Some(match t.to_lowercase().as_str() {
                        "omp" => AgentToolKind::Omp,
                        "codex" => AgentToolKind::Codex,
                        "claude" | "claude-code" => AgentToolKind::Claude,
                        "pi" => AgentToolKind::Pi,
                        "agy" | "antigravity" => AgentToolKind::Agy,
                        other => anyhow::bail!(
                            "不支持的 Agent 工具: {}（可选: omp, codex, claude, pi, agy）",
                            other
                        ),
                    }),
                    None => None,
                };
                let active_tool = override_tool.unwrap_or(cfg.active_tool);
                let all_entries = engine.get_revision_entries(&proj.id, &rev)?;
                let norm_dir = dir.replace('\\', "/").trim_matches('/').to_string();
                let include_subdirs = !no_subdirs;

                let dir_entries: Vec<&RevisionEntry> = all_entries
                    .iter()
                    .filter(|e| {
                        let ed = e.rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                        let in_scope = if norm_dir.is_empty() {
                            include_subdirs || ed.is_empty()
                        } else if include_subdirs {
                            ed == norm_dir || ed.starts_with(&format!("{}/", norm_dir))
                        } else {
                            ed == norm_dir
                        };
                        in_scope && !artvault_core::agent_review::is_noise_asset_path(&e.rel_path)
                    })
                    .collect();
                if dir_entries.is_empty() {
                    anyhow::bail!("该目录下没有可审核的美术资源");
                }

                let collected = artvault_core::agent_review::collect_directory_references(
                    &norm_dir,
                    &dir_entries,
                    &all_entries,
                    None,
                );
                let ref_entries = collected.refs;
                let inherited = collected.inherited_parent_paths;
                let ref_set: HashSet<&str> =
                    ref_entries.iter().map(|e| e.rel_path.as_str()).collect();
                let non_refs: Vec<&RevisionEntry> = dir_entries
                    .iter()
                    .copied()
                    .filter(|e| !ref_set.contains(e.rel_path.as_str()))
                    .collect();
                let (candidates, exclude_refs) = if non_refs.is_empty() {
                    (dir_entries.clone(), false)
                } else {
                    (non_refs, true)
                };
                let target_entries: Vec<&RevisionEntry> = candidates
                    .iter()
                    .copied()
                    .filter(|e| !(skip_reviewed && e.agent_review.is_some()))
                    .collect();
                if target_entries.is_empty() {
                    anyhow::bail!("目录内全部切图均已有审核记录，请移除 --skip-reviewed 重审");
                }

                let active_linked: Vec<_> = proj
                    .config
                    .linked_projects
                    .iter()
                    .filter(|lp| lp.ai_readonly && !lp.path.trim().is_empty())
                    .cloned()
                    .collect();

                let wall_start = std::time::Instant::now();
                let precheck = artvault_core::review_precheck::run_directory_precheck(
                    engine.vault_root(),
                    &norm_dir,
                    &target_entries,
                    &all_entries,
                    &standard,
                    &proj.config.target_project_root,
                    &active_linked,
                );

                let plans = artvault_core::agent_review::plan_workspace_submodules(
                    &norm_dir,
                    &target_entries,
                    &ref_entries,
                    &inherited,
                    &dir_entries,
                );
                let supports_ws = artvault_core::agent_review::tool_supports_workspace_mode(active_tool);

                let mut summaries: Vec<String> = Vec::new();
                let mut missing_assets: Vec<String> = Vec::new();
                let mut consistency_issues: Vec<String> = Vec::new();
                let mut recommendations: Vec<String> = Vec::new();
                let mut collected_issues: Vec<DirectoryReviewIssue> = Vec::new();
                let mut raw_parts: Vec<String> = Vec::new();
                let mut exec_parts: Vec<String> = Vec::new();
                let mut succeeded = 0usize;
                let mut failed = 0usize;
                let mut tool_used = active_tool.as_str().to_string();
                let mut model_used = model.clone().unwrap_or_default();

                if supports_ws {
                    let plan_total = plans.len();
                    let workers = standard.parallel_submodule_workers.clamp(1, 4).min(plan_total);
                    let queue: Mutex<VecDeque<usize>> = Mutex::new((0..plan_total).collect());
                    let gathered: Mutex<Vec<(usize, Result<artvault_core::agent_review::DirectoryChunkOutcome, String>)>> =
                        Mutex::new(Vec::new());
                    let vault_root_path = engine.vault_root().to_path_buf();

                    std::thread::scope(|scope| {
                        for _ in 0..workers {
                            let q_ref = &queue;
                            let g_ref = &gathered;
                            let plans_ref = &plans;
                            let vr_ref = &vault_root_path;
                            let proj_ref = &proj;
                            let all_ref = &all_entries;
                            let linked_ref = &active_linked;
                            let std_ref = &standard;
                            let pre_ref = &precheck;
                            let extra_ref = &extra;
                            let cfg_ref = &cfg;
                            let model_ref = model.as_deref();

                            scope.spawn(move || loop {
                                let idx_opt = q_ref.lock().unwrap().pop_front();
                                let Some(idx) = idx_opt else { break };
                                let plan = &plans_ref[idx];
                                let eng = match VaultEngine::open_fast(vr_ref) {
                                    Ok(e) => e,
                                    Err(e) => {
                                        g_ref.lock().unwrap().push((idx, Err(e.to_string())));
                                        continue;
                                    }
                                };
                                let mod_pre = pre_ref.scoped_to_targets(&plan.target_entries);
                                let mod_label = plan.label.clone();
                                eprintln!(
                                    "[dir-review] 开始模块 [{}]（{} 切图 · {} 基准图 · 确定性预检 {} 条）",
                                    mod_label,
                                    plan.target_entries.len(),
                                    plan.ref_entries.len(),
                                    mod_pre.issues.len()
                                );
                                let stream_cb = move |ev: artvault_core::models::AgentStreamEvent| {
                                    match ev.kind.as_str() {
                                        "status" | "warning" | "usage" => {
                                            eprintln!("[dir-review][{}] [{}] {}", mod_label, ev.kind, ev.text);
                                        }
                                        "tool_start" => {
                                            let tn = ev.tool_name.as_deref().unwrap_or("tool");
                                            eprintln!("[dir-review][{}] tool_start({}): {}", mod_label, tn, ev.text);
                                        }
                                        _ => {}
                                    }
                                };
                                let res = artvault_core::agent_review::run_agent_review_directory_workspace_with_stream(
                                    &eng,
                                    &proj_ref.id,
                                    &proj_ref.name,
                                    &plan.module_dir,
                                    &plan.target_entries,
                                    &plan.ref_entries,
                                    &plan.inherited_parent_paths,
                                    &plan.all_module_entries,
                                    all_ref,
                                    linked_ref,
                                    std_ref,
                                    Some(&mod_pre),
                                    exclude_refs,
                                    extra_ref,
                                    cfg_ref,
                                    override_tool,
                                    model_ref,
                                    None,
                                    Some(&stream_cb),
                                )
                                .map_err(|e| e.to_string());
                                match &res {
                                    Ok(o) => eprintln!(
                                        "[dir-review] 完成模块 [{}]：AI 发现 {} 条问题（耗时 {:.1}s）",
                                        plan.label,
                                        o.issues.len(),
                                        o.duration_ms as f64 / 1000.0
                                    ),
                                    Err(e) => eprintln!("[dir-review] 模块 [{}] 失败: {}", plan.label, e),
                                }
                                g_ref.lock().unwrap().push((idx, res));
                            });
                        }
                    });

                    let mut list = gathered.into_inner().unwrap_or_default();
                    list.sort_by_key(|(idx, _)| *idx);
                    for (idx, res) in list {
                        match res {
                            Ok(o) => {
                                tool_used = o.tool_used;
                                model_used = o.model_used;
                                if !o.summary.trim().is_empty() {
                                    summaries.push(format!("[{}] {}", plans[idx].label, o.summary.trim()));
                                }
                                missing_assets.extend(o.missing_assets);
                                consistency_issues.extend(o.consistency_issues);
                                recommendations.extend(o.recommendations);
                                collected_issues.extend(o.issues);
                                if !o.raw_output.trim().is_empty() {
                                    raw_parts.push(o.raw_output);
                                }
                                if !o.execution_log.trim().is_empty() {
                                    exec_parts.push(o.execution_log);
                                }
                                for (_, r) in o.item_results {
                                    if r.is_ok() {
                                        succeeded += 1;
                                    } else {
                                        failed += 1;
                                    }
                                }
                            }
                            Err(e) => {
                                failed += plans[idx].target_entries.len();
                                eprintln!("[{}] 模块执行失败: {}", plans[idx].label, e);
                            }
                        }
                    }
                } else {
                    let paths: Vec<String> = target_entries.iter().map(|e| e.rel_path.clone()).collect();
                    let chunks = artvault_core::agent_review::group_paths_by_module_chunks(
                        &paths,
                        cfg.batch_chunk_size,
                    );
                    for cpaths in chunks {
                        let centries: Vec<&RevisionEntry> = cpaths
                            .iter()
                            .filter_map(|p| target_entries.iter().copied().find(|e| &e.rel_path == p))
                            .collect();
                        if centries.is_empty() {
                            continue;
                        }
                        let sd = centries[0].rel_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                        let mrefs = artvault_core::agent_review::match_references_for_subfolder(sd, &ref_entries);
                        let cpre = precheck.scoped_to_targets(&centries);
                        let o = artvault_core::agent_review::run_agent_review_for_directory_chunk_with_refs_and_stream(
                            &engine,
                            &proj.id,
                            &proj.name,
                            &norm_dir,
                            &centries,
                            &mrefs,
                            &dir_entries,
                            &all_entries,
                            &active_linked,
                            &standard,
                            Some(&cpre),
                            "",
                            &extra,
                            &cfg,
                            override_tool,
                            model.as_deref(),
                            None,
                            None,
                        )?;
                        tool_used = o.tool_used;
                        model_used = o.model_used;
                        if !o.summary.trim().is_empty() {
                            summaries.push(o.summary);
                        }
                        missing_assets.extend(o.missing_assets);
                        consistency_issues.extend(o.consistency_issues);
                        recommendations.extend(o.recommendations);
                        collected_issues.extend(o.issues);
                        if !o.raw_output.trim().is_empty() {
                            raw_parts.push(o.raw_output);
                        }
                        for (_, r) in o.item_results {
                            if r.is_ok() {
                                succeeded += 1;
                            } else {
                                failed += 1;
                            }
                        }
                    }
                }

                if collected_issues.is_empty() {
                    for m in &missing_assets {
                        collected_issues.push(DirectoryReviewIssue {
                            severity: ReviewIssueSeverity::P0,
                            category: ReviewIssueCategory::MissingSlice,
                            module_path: norm_dir.clone(),
                            title: m.chars().take(48).collect(),
                            detail: m.clone(),
                            fix_action: "请对照效果图/标注图补齐该切图。".into(),
                            source: "ai".into(),
                            included: true,
                            ..Default::default()
                        });
                    }
                }

                let mut final_issues = artvault_core::review_precheck::merge_and_normalize_issues(
                    precheck.issues,
                    collected_issues,
                    &standard,
                );
                let p0_count = final_issues
                    .iter()
                    .filter(|i| i.included && i.severity == ReviewIssueSeverity::P0)
                    .count();
                let p1_count = final_issues
                    .iter()
                    .filter(|i| i.included && i.severity == ReviewIssueSeverity::P1)
                    .count();
                let summary_str = if summaries.is_empty() {
                    format!("完成目录 {} 验收（P0 {} / P1 {}）", norm_dir, p0_count, p1_count)
                } else {
                    summaries.join(" | ")
                };
                let rev_id = target_entries
                    .first()
                    .map(|e| e.revision_id.clone())
                    .or_else(|| proj.latest_revision_id.clone())
                    .unwrap_or_default();

                let mut export_dir = String::new();
                let mut bundle_opt = None;
                if standard.auto_export_bundle || out.is_some() {
                    let (b, updated) = export_directory_review_bundle(
                        engine.vault_root(),
                        &proj.id,
                        &proj.name,
                        &rev_id,
                        &norm_dir,
                        &tool_used,
                        &model_used,
                        &summary_str,
                        &all_entries,
                        &final_issues,
                        Some(&precheck.metrics),
                        &standard,
                        out.as_deref(),
                    )?;
                    export_dir = b.export_dir.clone();
                    final_issues = updated;
                    bundle_opt = Some(b);
                }

                let art_feedback = build_artist_feedback_from_issues(&norm_dir, &final_issues);
                let verdict = if p0_count > 0 || p1_count > 0 || failed > 0 {
                    AgentVerdict::NeedsReview
                } else {
                    AgentVerdict::Approve
                };
                let risk = if p0_count > 0 {
                    AgentRiskLevel::High
                } else if p1_count > 0 {
                    AgentRiskLevel::Medium
                } else {
                    AgentRiskLevel::Low
                };
                let rec = engine.record_directory_agent_review(
                    &proj.id,
                    &rev_id,
                    &norm_dir,
                    include_subdirs,
                    &tool_used,
                    &model_used,
                    verdict,
                    risk,
                    &summary_str,
                    &missing_assets,
                    &consistency_issues,
                    &recommendations,
                    &art_feedback,
                    extra.trim(),
                    candidates.len(),
                    succeeded,
                    candidates.len().saturating_sub(target_entries.len()),
                    failed,
                    wall_start.elapsed().as_millis() as u64,
                    &raw_parts.join("\n\n"),
                    &exec_parts.join("\n\n"),
                    &final_issues,
                    &export_dir,
                )?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "record": rec,
                            "bundle": bundle_opt,
                            "p0_count": p0_count,
                            "p1_count": p1_count
                        }))?
                    );
                } else {
                    println!(
                        "目录审核完成 #{} [{}]: P0={} · P1={} · 输出={}",
                        rec.id, rec.dir_path, p0_count, p1_count, rec.export_dir
                    );
                }
            }
            DirReviewAction::Reexport {
                review_id,
                input,
                out,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let rec = engine.get_directory_agent_review(review_id)?;
                let proj = engine.get_project(&rec.project_id)?;
                let all_entries = engine
                    .get_revision_entries(&proj.id, &rec.revision_id)
                    .or_else(|_| engine.get_revision_entries(&proj.id, "latest"))?;
                let issues: Vec<DirectoryReviewIssue> = if let Some(path) = input {
                    serde_json::from_str(&std::fs::read_to_string(&path)?)?
                } else {
                    rec.issues.clone()
                };
                let out_buf = out.or_else(|| {
                    if rec.export_dir.trim().is_empty() {
                        None
                    } else {
                        Some(PathBuf::from(rec.export_dir.trim()))
                    }
                });
                let (bundle, updated_issues) = export_directory_review_bundle(
                    engine.vault_root(),
                    &proj.id,
                    &proj.name,
                    &rec.revision_id,
                    &rec.dir_path,
                    &rec.tool,
                    &rec.model,
                    &rec.summary,
                    &all_entries,
                    &issues,
                    None,
                    &proj.config.review_standard,
                    out_buf.as_deref(),
                )?;
                let feedback = build_artist_feedback_from_issues(&rec.dir_path, &updated_issues);
                let updated = engine.update_directory_agent_review_export(
                    rec.id,
                    &updated_issues,
                    &bundle.export_dir,
                    &feedback,
                )?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "record": updated,
                            "bundle": bundle
                        }))?
                    );
                } else {
                    println!(
                        "已重新导出审核记录 #{} -> {} (P0={} / P1={})",
                        updated.id, bundle.export_dir, bundle.p0_count, bundle.p1_count
                    );
                }
            }
        },
        Commands::Ocr { action } => match action {
            OcrAction::Status {
                variant,
                models_dir,
            } => {
                let mut ocr_cfg = load_global_config()
                    .map(|g| g.agent_review.ocr)
                    .unwrap_or_default();
                if let Some(v) = variant.as_deref() {
                    ocr_cfg.variant = artvault_core::models::OcrModelVariant::from_str(v)
                        .ok_or_else(|| {
                            anyhow::anyhow!("无效的 --variant `{}`，请使用 mobile 或 server", v)
                        })?;
                }
                if let Some(d) = models_dir {
                    ocr_cfg.models_dir = d.to_string_lossy().to_string();
                }
                let cached = resolve_vault_root(cli.vault.as_deref())
                    .ok()
                    .and_then(|r| VaultEngine::open(&r).ok())
                    .and_then(|e| e.count_ocr_cache().ok())
                    .unwrap_or(0);
                let status = artvault_core::ocr::inspect_ocr_status(&ocr_cfg, cached)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&status)?);
                } else {
                    println!(
                        "PP-OCRv5 ({}) 状态: {}",
                        status.variant.as_str(),
                        if status.ready {
                            "已就绪 (Ready)"
                        } else {
                            "未安装模型"
                        }
                    );
                    println!("模型目录: {}", status.models_dir);
                    println!("缓存条目: {} 张", status.cached_images);
                    for f in &status.files {
                        println!(
                            "  - [{}] {} ({} B / 预期 {} B) -> {}",
                            if f.exists { "OK" } else { "MISSING" },
                            f.name,
                            f.size_bytes,
                            f.expected_bytes,
                            f.path
                        );
                    }
                }
            }
            OcrAction::Install {
                variant,
                models_dir,
                force,
            } => {
                let mut ocr_cfg = load_global_config()
                    .map(|g| g.agent_review.ocr)
                    .unwrap_or_default();
                if let Some(v) = variant.as_deref() {
                    ocr_cfg.variant = artvault_core::models::OcrModelVariant::from_str(v)
                        .ok_or_else(|| {
                            anyhow::anyhow!("无效的 --variant `{}`，请使用 mobile 或 server", v)
                        })?;
                }
                if let Some(d) = models_dir {
                    ocr_cfg.models_dir = d.to_string_lossy().to_string();
                }
                if !as_json {
                    eprintln!(
                        "正在下载 PP-OCRv5 ({}) ONNX 模型与字典...",
                        ocr_cfg.variant.as_str()
                    );
                }
                let cached = resolve_vault_root(cli.vault.as_deref())
                    .ok()
                    .and_then(|r| VaultEngine::open(&r).ok())
                    .and_then(|e| e.count_ocr_cache().ok())
                    .unwrap_or(0);
                let status = artvault_core::ocr::download_ocr_models(&ocr_cfg, force, cached)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&status)?);
                } else {
                    println!(
                        "PP-OCRv5 ({}) 模型安装完成！目录: {}",
                        status.variant.as_str(),
                        status.models_dir
                    );
                    for f in &status.files {
                        println!("  - [OK] {} ({} B)", f.name, f.size_bytes);
                    }
                }
            }
            OcrAction::Run {
                file,
                variant,
                models_dir,
                no_tile,
                min_confidence,
            } => {
                let mut ocr_cfg = load_global_config()
                    .map(|g| g.agent_review.ocr)
                    .unwrap_or_default();
                if let Some(v) = variant.as_deref() {
                    ocr_cfg.variant = artvault_core::models::OcrModelVariant::from_str(v)
                        .ok_or_else(|| {
                            anyhow::anyhow!("无效的 --variant `{}`，请使用 mobile 或 server", v)
                        })?;
                }
                if let Some(d) = models_dir {
                    ocr_cfg.models_dir = d.to_string_lossy().to_string();
                }
                if no_tile {
                    ocr_cfg.enable_tiling = false;
                }
                if let Some(mc) = min_confidence {
                    ocr_cfg.min_confidence = mc;
                }
                let res = artvault_core::ocr::run_ocr_on_file(&file, &ocr_cfg)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res)?);
                } else {
                    println!(
                        "识别完成 [{} | {}x{} | 切片:{} | 耗时:{}ms | 共 {} 行]:",
                        res.engine_key,
                        res.image_width,
                        res.image_height,
                        if res.tiled { "开" } else { "关" },
                        res.duration_ms,
                        res.lines.len()
                    );
                    for (i, line) in res.lines.iter().enumerate() {
                        println!(
                            "  {:>3}. [{:.2},{:.2},{:.2},{:.2}] ({:>3.0}%) {}",
                            i + 1,
                            line.x,
                            line.y,
                            line.w,
                            line.h,
                            line.confidence * 100.0,
                            line.text
                        );
                    }
                }
            }
            OcrAction::Asset {
                project,
                path,
                rev,
                variant,
                force,
            } => {
                let engine = open_engine(cli.vault.as_ref())?;
                let mut ocr_cfg = load_global_config()
                    .map(|g| g.agent_review.ocr)
                    .unwrap_or_default();
                if let Some(v) = variant.as_deref() {
                    ocr_cfg.variant = artvault_core::models::OcrModelVariant::from_str(v)
                        .ok_or_else(|| {
                            anyhow::anyhow!("无效的 --variant `{}`，请使用 mobile 或 server", v)
                        })?;
                }
                let res = engine.ocr_asset(&project, &rev, &path, &ocr_cfg, force)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res)?);
                } else {
                    println!(
                        "资产 `{}` 识别完成 [{} | {}x{} | {} | 耗时:{}ms | 共 {} 行]:",
                        path,
                        res.engine_key,
                        res.image_width,
                        res.image_height,
                        if res.from_cache { "缓存命中" } else { "实时推理" },
                        res.duration_ms,
                        res.lines.len()
                    );
                    for (i, line) in res.lines.iter().enumerate() {
                        println!(
                            "  {:>3}. [{:.2},{:.2},{:.2},{:.2}] ({:>3.0}%) {}",
                            i + 1,
                            line.x,
                            line.y,
                            line.w,
                            line.h,
                            line.confidence * 100.0,
                            line.text
                        );
                    }
                }
            }
            OcrAction::ClearCache => {
                let engine = open_engine(cli.vault.as_ref())?;
                let removed = engine.clear_ocr_cache()?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({ "cleared": removed }))?
                    );
                } else {
                    println!("已清空 OCR 缓存记录 {} 条", removed);
                }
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
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": false,
                        "error": err.to_string()
                    }))
                    .unwrap_or_else(|_| r#"{"ok":false,"error":"unknown error"}"#.into())
                );
            } else {
                eprintln!("Error: {}", err);
            }
            ExitCode::FAILURE
        }
    }
}
