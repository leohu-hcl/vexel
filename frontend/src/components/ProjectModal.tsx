import React, { useEffect, useRef, useState } from "react";
import {
  Bell,
  Bot,
  CheckCircle2,
  Download,
  ExternalLink,
  Filter,
  FolderSearch,
  FolderSync,
  HardDrive,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  api,
  pickDirectory,
  pickOpenProfilePath,
  pickSaveProfilePath,
} from "../api/tauri";
import { useVaultStore, type ProjectModalTab } from "../store/useVaultStore";
import type {
  DetectMode,
  ExportProcessOptions,
  LargeFilePolicy,
  LinkedProjectConfig,
  ProjectConfig,
  ReviewStandardConfig,
  ScanTriggerMode,
  SourceCheckResult,
  SyncPathMapping,
  WebhookConfig,
} from "../types";
import { DEFAULT_REVIEW_STANDARD, mergeReviewStandard } from "./directoryReviewUtils";

const DEFAULT_CONFIG: ProjectConfig = {
  scan_trigger_mode: "manual",
  poll_interval_minutes: 15,
  detect_mode: "fast",
  stability_window_secs: 5,
  include_globs: [],
  ignore_globs: [
    "**/Thumbs.db",
    "**/.DS_Store",
    "**/desktop.ini",
    "**/~$*",
    "**/*.tmp",
    "**/*.bak",
    "**/.git/**",
  ],
  large_file_threshold_mb: 50,
  large_file_policy: "metadata_only",
  large_file_extensions: [".psd", ".psb", ".ai", ".mp4", ".mov", ".zip", ".rar", ".7z"],
  large_ext_policy: "metadata_only",
  lint_rules: {
    check_dimension_change: true,
    check_even_dimensions: true,
    check_multiple_of_4: true,
    skip_lint_globs: [],
    align_exempt_globs: [],
    check_max_resolution: true,
    max_resolution_px: 2048,
    check_max_file_size: true,
    max_file_size_kb: 1024,
    check_filename_chars: true,
    warn_non_ascii_filename: false,
    check_transparent_margin: false,
    transparent_margin_threshold_pct: 35,
  },
  ai_custom_prompt: "",
  ai_shared_asset_globs: [],
  target_project_root: "",
  linked_projects: [],
  sync_mappings: [],
  default_export_options: {
    trim_transparent: false,
    pad_align_4: false,
    write_unity_meta_border: true,
    backup_before_overwrite: true,
  },
  webhook: {
    enabled: false,
    provider: "feishu",
    url: "",
    notify_on_nas_change: true,
    notify_on_auto_ingest: true,
  },
};

export const ProjectModal: React.FC = () => {
  const {
    projects,
    activeProjectId,
    globalConfig,
    projectModalMode,
    projectModalInitialTab,
    setProjectModalMode,
    bootstrap,
    selectProject,
    refreshActiveProject,
    askConfirm,
    showToast,
  } = useVaultStore();

  const editingProject =
    projectModalMode === "edit"
      ? projects.find((p) => p.id === activeProjectId) ?? null
      : null;

  const [tab, setTab] = useState<ProjectModalTab>("basic");
  const [name, setName] = useState("");
  const [sourcePath, setSourcePath] = useState("");
  const [cfg, setCfg] = useState<ProjectConfig>(DEFAULT_CONFIG);
  const [includeText, setIncludeText] = useState("");
  const [ignoreText, setIgnoreText] = useState("");
  const [largeExtText, setLargeExtText] = useState("");
  const [skipLintText, setSkipLintText] = useState("");
  const [exemptText, setExemptText] = useState("");
  const [aiCustomPrompt, setAiCustomPrompt] = useState("");
  const [aiSharedGlobsText, setAiSharedGlobsText] = useState("");
  const [reviewStandard, setReviewStandard] = useState<ReviewStandardConfig>(
    DEFAULT_REVIEW_STANDARD,
  );
  const [targetProjectRoot, setTargetProjectRoot] = useState("");
  const [linkedProjects, setLinkedProjects] = useState<LinkedProjectConfig[]>([]);
  const [syncMappings, setSyncMappings] = useState<SyncPathMapping[]>([]);
  const [defaultExportOpts, setDefaultExportOpts] = useState<ExportProcessOptions>(
    DEFAULT_CONFIG.default_export_options!,
  );
  const [webhookCfg, setWebhookCfg] = useState<WebhookConfig>(DEFAULT_CONFIG.webhook!);
  const [testingWebhook, setTestingWebhook] = useState(false);

  const [checking, setChecking] = useState(false);
  const [checkRes, setCheckRes] = useState<SourceCheckResult | null>(null);
  const [saving, setSaving] = useState(false);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [tab]);

  useEffect(() => {
    if (!projectModalMode) return;
    setTab(projectModalInitialTab || "basic");
    setCheckRes(null);
    if (projectModalMode === "edit" && editingProject) {
      setName(editingProject.name);
      setSourcePath(editingProject.source_path);
      setCfg(editingProject.config);
      setIncludeText(editingProject.config.include_globs.join("\n"));
      setIgnoreText(editingProject.config.ignore_globs.join("\n"));
      setLargeExtText(editingProject.config.large_file_extensions.join(", "));
      setSkipLintText((editingProject.config.lint_rules.skip_lint_globs ?? []).join("\n"));
      setExemptText((editingProject.config.lint_rules.align_exempt_globs ?? []).join("\n"));
      setAiCustomPrompt(editingProject.config.ai_custom_prompt ?? "");
      setAiSharedGlobsText((editingProject.config.ai_shared_asset_globs ?? []).join("\n"));
      setReviewStandard(mergeReviewStandard(editingProject.config.review_standard));
      setTargetProjectRoot(editingProject.config.target_project_root ?? "");
      setLinkedProjects(editingProject.config.linked_projects ?? []);
      setSyncMappings(editingProject.config.sync_mappings ?? []);
      setDefaultExportOpts({
        ...DEFAULT_CONFIG.default_export_options!,
        ...(editingProject.config.default_export_options ?? {}),
      });
      setWebhookCfg({
        ...DEFAULT_CONFIG.webhook!,
        ...(editingProject.config.webhook ?? {}),
      });
    } else {
      const baseCfg = globalConfig?.default_project_config ?? DEFAULT_CONFIG;
      setName("");
      setSourcePath("");
      setCfg(baseCfg);
      setIncludeText(baseCfg.include_globs.join("\n"));
      setIgnoreText(baseCfg.ignore_globs.join("\n"));
      setLargeExtText(baseCfg.large_file_extensions.join(", "));
      setSkipLintText((baseCfg.lint_rules.skip_lint_globs ?? []).join("\n"));
      setExemptText((baseCfg.lint_rules.align_exempt_globs ?? []).join("\n"));
      setAiCustomPrompt(baseCfg.ai_custom_prompt ?? "");
      setAiSharedGlobsText((baseCfg.ai_shared_asset_globs ?? []).join("\n"));
      setReviewStandard(mergeReviewStandard(baseCfg.review_standard));
      setTargetProjectRoot(baseCfg.target_project_root ?? "");
      setLinkedProjects(baseCfg.linked_projects ?? []);
      setSyncMappings(baseCfg.sync_mappings ?? []);
      setDefaultExportOpts({
        ...DEFAULT_CONFIG.default_export_options!,
        ...(baseCfg.default_export_options ?? {}),
      });
      setWebhookCfg({
        ...DEFAULT_CONFIG.webhook!,
        ...(baseCfg.webhook ?? {}),
      });
    }
  }, [projectModalMode, projectModalInitialTab, editingProject, globalConfig]);

  useEffect(() => {
    if (!projectModalMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving && !useVaultStore.getState().confirmDialog) {
        setProjectModalMode(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [projectModalMode, saving, setProjectModalMode]);

  if (!projectModalMode) return null;

  const handleTestSource = async () => {
    if (!sourcePath.trim()) return;
    setChecking(true);
    try {
      const res = await api.checkSourcePath(sourcePath.trim());
      setCheckRes(res);
    } catch (e) {
      setCheckRes({
        accessible: false,
        is_dir: false,
        normalized_path: sourcePath,
        sample_entries: 0,
        error: String(e),
      });
    } finally {
      setChecking(false);
    }
  };

  const handleSave = async () => {
    if (!name.trim() || !sourcePath.trim()) {
      showToast("error", "请填写项目名称和 NAS 源目录路径");
      return;
    }
    const finalCfg: ProjectConfig = {
      ...cfg,
      include_globs: includeText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
      ignore_globs: ignoreText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
      large_file_extensions: largeExtText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => (s.startsWith(".") ? s : `.${s}`)),
      lint_rules: {
        ...cfg.lint_rules,
        skip_lint_globs: skipLintText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
        align_exempt_globs: exemptText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      },
      ai_custom_prompt: aiCustomPrompt.trim(),
      ai_shared_asset_globs: aiSharedGlobsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
      review_standard: {
        ...reviewStandard,
        transparent_waste_threshold_pct: Math.max(
          15,
          Math.min(95, Number(reviewStandard.transparent_waste_threshold_pct) || 45),
        ),
        parallel_submodule_workers: Math.max(
          1,
          Math.min(4, Math.round(Number(reviewStandard.parallel_submodule_workers) || 2)),
        ),
        report_output_dir: reviewStandard.report_output_dir.trim(),
        custom_ignore_notes: reviewStandard.custom_ignore_notes.trim(),
      },
      target_project_root: targetProjectRoot.trim(),
      linked_projects: linkedProjects
        .map((lp) => {
          const cleanPath = lp.path.trim();
          const fallbackName =
            cleanPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || cleanPath;
          return {
            name: lp.name.trim() || fallbackName,
            path: cleanPath,
            role: lp.role || "client_code",
            note: lp.note.trim(),
            ai_readonly: lp.ai_readonly !== false,
          };
        })
        .filter((lp) => lp.path !== ""),
      sync_mappings: syncMappings
        .map((m) => ({
          source_prefix: m.source_prefix.trim(),
          target_dir: m.target_dir.trim(),
          enabled: m.enabled,
        }))
        .filter((m) => m.source_prefix !== "" || m.target_dir !== ""),
      default_export_options: defaultExportOpts,
      webhook: {
        ...webhookCfg,
        url: webhookCfg.url.trim(),
      },
    };

    setSaving(true);
    try {
      if (projectModalMode === "edit" && editingProject) {
        await api.updateProject(editingProject.id, name.trim(), sourcePath.trim(), finalCfg);
        setProjectModalMode(null);
        await refreshActiveProject();
        showToast("success", "项目配置已保存");
      } else {
        const created = await api.createProject(name.trim(), sourcePath.trim(), finalCfg);
        setProjectModalMode(null);
        await bootstrap();
        await selectProject(created.id);
        showToast("success", `已创建项目「${created.name}」`);
      }
    } catch (e) {
      showToast("error", `保存失败: ${String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editingProject) return;
    const confirmed = await askConfirm({
      title: "删除监听项目",
      message: `确定删除项目「${editingProject.name}」及其所有快照记录？此操作不可恢复。`,
      confirmText: "确认删除",
      cancelText: "取消",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api.deleteProject(editingProject.id);
      setProjectModalMode(null);
      await bootstrap();
      showToast("info", `已删除项目「${editingProject.name}」`);
    } catch (e) {
      showToast("error", `删除失败: ${String(e)}`);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-4xl h-[min(660px,84vh)] bg-bg-surface border border-border-strong rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        <div className="shrink-0 px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
          <h3 className="text-sm font-semibold text-text-primary">
            {projectModalMode === "edit"
              ? `项目配置 — ${editingProject?.name}`
              : "新建 NAS 监听项目"}
          </h3>
          <button
            onClick={() => setProjectModalMode(null)}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Fixed-height body: Left vertical sidebar navigation + Right scrollable form pane */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          <nav className="w-48 shrink-0 border-r border-border-subtle bg-bg-base/35 p-2.5 overflow-y-auto space-y-1">
            {(
              [
                ["basic", "基本信息与 NAS", HardDrive],
                ["scan", "扫描与入库策略", RefreshCw],
                ["filter", "过滤与防爆盘", Filter],
                ["lint", "切图规范体检", ShieldCheck],
                ["ai", "AI 审核规范", Bot],
                ["linked", "关联项目", Link2],
                ["sync", "引擎交付映射", FolderSync],
                ["webhook", "群通知 Webhook", Bell],
              ] as const
            ).map(([id, label, Icon]) => {
              const active = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-left transition cursor-pointer border ${
                    active
                      ? "bg-indigo-600/18 text-indigo-300 border-indigo-500/35 shadow-xs"
                      : "border-transparent text-text-secondary hover:text-text-primary hover:bg-bg-hover/70"
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      active ? "text-indigo-400" : "text-text-muted"
                    }`}
                  />
                  <span className="truncate flex-1">{label}</span>
                  {id === "linked" && linkedProjects.filter((lp) => lp.path.trim()).length > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-indigo-500/20 text-indigo-300 font-mono text-[10px]">
                      {linkedProjects.filter((lp) => lp.path.trim()).length}
                    </span>
                  )}
                  {id === "sync" && syncMappings.length > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-emerald-500/15 text-emerald-300 font-mono text-[10px]">
                      {syncMappings.length}
                    </span>
                  )}
                  {id === "webhook" && webhookCfg.enabled && (
                    <span className="w-1.5 h-1.5 rounded-full bg-sky-400 shrink-0" />
                  )}
                </button>
              );
            })}
          </nav>

          <div
            ref={contentScrollRef}
            className="flex-1 min-w-0 overflow-y-auto p-5 space-y-4 text-xs"
          >
          {tab === "basic" && (
            <>
              <div>
                <label className="block text-text-secondary font-medium mb-1">项目名称</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：示例项目 - 美术资源"
                  className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-text-primary focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  NAS 共享目录路径（支持 SMB UNC 路径或映射盘符）
                </label>
                <div className="flex gap-2">
                  <input
                    value={sourcePath}
                    onChange={(e) => setSourcePath(e.target.value)}
                    placeholder="\\NAS\Public\MyGame\Art"
                    className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-3 py-2 font-mono text-text-primary focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    onClick={async () => {
                      const d = await pickDirectory("选择 NAS / 美术资源目录");
                      if (d) setSourcePath(d);
                    }}
                    className="px-3 py-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <FolderSearch className="w-3.5 h-3.5" />
                    浏览
                  </button>
                  <button
                    onClick={handleTestSource}
                    disabled={checking}
                    className="px-3 py-2 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {checking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wifi className="w-3.5 h-3.5" />}
                    连通测试
                  </button>
                </div>

                {checkRes && (
                  <div
                    className={`mt-2 px-3 py-2 rounded-lg border flex items-center gap-2 ${
                      checkRes.accessible
                        ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                        : "bg-rose-500/10 border-rose-500/30 text-rose-300"
                    }`}
                  >
                    {checkRes.accessible ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>
                          连接成功！可读取源目录（顶层抽样发现 {checkRes.sample_entries} 项）
                        </span>
                      </>
                    ) : (
                      <>
                        <WifiOff className="w-4 h-4 shrink-0" />
                        <span>{checkRes.error}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {tab === "scan" && (
            <div className="space-y-4">
              <div>
                <label className="block text-text-secondary font-medium mb-1.5">
                  扫描与入库触发方式
                </label>
                <div className="grid grid-cols-1 gap-2">
                  {(
                    [
                      ["manual", "纯手动扫描与入库", "点击「扫描 NAS 变更」预检后由你手动确认入库，零后台网络访问。"],
                      ["watch_notify", "定时静默巡检 + 桌面通知（推荐）", "后台按间隔巡检 NAS，发现变动时弹系统通知并高亮提醒，仍由你确认后再拉取入库。"],
                      ["auto_ingest", "定时巡检并自动静默入库", "后台检测到稳定变更后自动生成新快照并弹窗通知，随时打开直接核对 Diff。"],
                    ] as [ScanTriggerMode, string, string][]
                  ).map(([val, title, desc]) => (
                    <label
                      key={val}
                      className={`p-3 rounded-xl border cursor-pointer flex items-start gap-2.5 ${
                        cfg.scan_trigger_mode === val
                          ? "bg-indigo-600/12 border-indigo-500/50"
                          : "bg-bg-base/50 border-border-subtle hover:border-border-strong"
                      }`}
                    >
                      <input
                        type="radio"
                        name="scan_trigger_mode"
                        checked={cfg.scan_trigger_mode === val}
                        onChange={() => setCfg({ ...cfg, scan_trigger_mode: val })}
                        className="mt-0.5 accent-indigo-500"
                      />
                      <div>
                        <div className="font-medium text-text-primary">{title}</div>
                        <div className="text-[11px] text-text-muted mt-0.5">{desc}</div>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-text-secondary mb-1">巡检间隔（分钟）</label>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    disabled={cfg.scan_trigger_mode === "manual"}
                    value={cfg.poll_interval_minutes}
                    onChange={(e) =>
                      setCfg({ ...cfg, poll_interval_minutes: Math.max(1, Number(e.target.value) || 15) })
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5 disabled:opacity-40"
                  />
                </div>
                <div>
                  <label className="block text-text-secondary mb-1">变更探测模式</label>
                  <select
                    value={cfg.detect_mode}
                    onChange={(e) => setCfg({ ...cfg, detect_mode: e.target.value as DetectMode })}
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5"
                  >
                    <option value="fast">快速增量（大小+时间变才哈希）</option>
                    <option value="strict">严格模式（每次全量哈希）</option>
                  </select>
                </div>
                <div>
                  <label className="block text-text-secondary mb-1">防半图稳定窗口（秒）</label>
                  <input
                    type="number"
                    min={0}
                    max={120}
                    value={cfg.stability_window_secs}
                    onChange={(e) =>
                      setCfg({ ...cfg, stability_window_secs: Math.max(0, Number(e.target.value) || 0) })
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5"
                  />
                </div>
              </div>
            </div>
          )}

          {tab === "filter" && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    大文件体积阈值（MB）
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={cfg.large_file_threshold_mb}
                    onChange={(e) =>
                      setCfg({ ...cfg, large_file_threshold_mb: Math.max(1, Number(e.target.value) || 50) })
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    超阈值大文件策略
                  </label>
                  <select
                    value={cfg.large_file_policy}
                    onChange={(e) =>
                      setCfg({ ...cfg, large_file_policy: e.target.value as LargeFilePolicy })
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5"
                  >
                    <option value="metadata_only">仅记录元数据（不占本地空间，推荐）</option>
                    <option value="ignore">直接忽略不追踪</option>
                    <option value="store_full">照常完整拷贝入库</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    源文件/大后缀列表（逗号分隔）
                  </label>
                  <input
                    value={largeExtText}
                    onChange={(e) => setLargeExtText(e.target.value)}
                    placeholder=".psd, .psb, .ai, .mp4, .zip"
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    上述特定后缀处理策略
                  </label>
                  <select
                    value={cfg.large_ext_policy}
                    onChange={(e) =>
                      setCfg({ ...cfg, large_ext_policy: e.target.value as LargeFilePolicy })
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5"
                  >
                    <option value="metadata_only">仅记录元数据（看得出 PSD 改了，不爆盘）</option>
                    <option value="ignore">直接忽略</option>
                    <option value="store_full">完整入库</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    忽略规则黑名单（每行一条 glob，支持目录忽略且与「目录导航」双向同步）
                  </label>
                  <textarea
                    rows={6}
                    value={ignoreText}
                    onChange={(e) => setIgnoreText(e.target.value)}
                    placeholder={"例如：\nUI/废弃/**\n风格测试素材/**\n**/废弃/**\n**/*.tmp"}
                    className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 font-mono text-[11px]"
                  />
                  <p className="mt-1 text-[10.5px] text-text-muted leading-relaxed">
                    保存后立即在已有快照的目录树、体检、Diff 与治理统计中生效，且后续 NAS 扫描整目录跳过（不产生虚假删除，可随时恢复）。
                  </p>
                </div>
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    包含规则白名单（留空代表全目录追踪）
                  </label>
                  <textarea
                    rows={5}
                    value={includeText}
                    onChange={(e) => setIncludeText(e.target.value)}
                    placeholder="例如：&#10;UI/**&#10;**/*.png"
                    className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 font-mono text-[11px]"
                  />
                </div>
              </div>
            </div>
          )}

          {tab === "lint" && (
            <div className="space-y-3">
              {[
                ["check_dimension_change", "尺寸变动强预警（前后修改宽高变化即标红）"],
                ["check_even_dimensions", "宽高非偶数检测"],
                ["check_multiple_of_4", "宽高非 4 的倍数检测（纹理压缩友好性）"],
                ["check_filename_chars", "文件名空格与非法符号检测"],
                ["warn_non_ascii_filename", "文件名包含中文/非 ASCII 字符提醒"],
              ].map(([key, label]) => (
                <label key={key} className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(cfg.lint_rules[key as keyof ProjectConfig["lint_rules"]])}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        lint_rules: { ...cfg.lint_rules, [key]: e.target.checked },
                      })
                    }
                    className="accent-indigo-500"
                  />
                  <span className="text-text-primary">{label}</span>
                </label>
              ))}

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div className="p-3 rounded-xl bg-bg-base/60 border border-border-subtle space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cfg.lint_rules.check_max_resolution}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          lint_rules: { ...cfg.lint_rules, check_max_resolution: e.target.checked },
                        })
                      }
                      className="accent-indigo-500"
                    />
                    <span>单边分辨率上限（px）</span>
                  </label>
                  <input
                    type="number"
                    value={cfg.lint_rules.max_resolution_px}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        lint_rules: {
                          ...cfg.lint_rules,
                          max_resolution_px: Number(e.target.value) || 2048,
                        },
                      })
                    }
                    className="w-full bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1 font-mono"
                  />
                </div>

                <div className="p-3 rounded-xl bg-bg-base/60 border border-border-subtle space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cfg.lint_rules.check_max_file_size}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          lint_rules: { ...cfg.lint_rules, check_max_file_size: e.target.checked },
                        })
                      }
                      className="accent-indigo-500"
                    />
                    <span>单图体积上限（KB）</span>
                  </label>
                  <input
                    type="number"
                    value={cfg.lint_rules.max_file_size_kb}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        lint_rules: {
                          ...cfg.lint_rules,
                          max_file_size_kb: Number(e.target.value) || 1024,
                        },
                      })
                    }
                    className="w-full bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1 font-mono"
                  />
                </div>
              </div>

              <div className="p-3 rounded-xl bg-bg-base/60 border border-border-subtle flex items-center justify-between gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cfg.lint_rules.check_transparent_margin}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        lint_rules: {
                          ...cfg.lint_rules,
                          check_transparent_margin: e.target.checked,
                        },
                      })
                    }
                    className="accent-indigo-500"
                  />
                  <span>透明冗余留白检测（超过百分比告警）</span>
                </label>
                <input
                  type="number"
                  min={5}
                  max={95}
                  value={cfg.lint_rules.transparent_margin_threshold_pct}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      lint_rules: {
                        ...cfg.lint_rules,
                        transparent_margin_threshold_pct: Number(e.target.value) || 35,
                      },
                    })
                  }
                  className="w-20 bg-bg-surface border border-border-subtle rounded-lg px-2 py-1 font-mono text-right"
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="text-text-secondary font-medium">
                    跳过全部静态检查的路径规则（每行一条，照常入库留史，但跳过所有告警与尺寸变动预警）
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const presets = [
                        "*标注*",
                        "*效果图*",
                        "*示意*",
                        "*参考*",
                        "*mockup*",
                        "*_ref*",
                      ];
                      const existing = skipLintText
                        .split(/\r?\n/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      const merged = [...existing];
                      for (const p of presets) {
                        if (!merged.some((x) => x.toLowerCase() === p.toLowerCase())) {
                          merged.push(p);
                        }
                      }
                      setSkipLintText(merged.join("\n"));
                    }}
                    className="shrink-0 px-2 py-0.5 rounded-md bg-indigo-600/15 hover:bg-indigo-600/25 border border-indigo-500/35 text-indigo-300 text-[10.5px] cursor-pointer transition"
                  >
                    + 一键填入标注/效果图规则
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={skipLintText}
                  onChange={(e) => setSkipLintText(e.target.value)}
                  placeholder={"每行一条通配符（不区分大小写，无斜杠自动匹配任意子目录），例如：\n*标注*\n*效果图*\nUI/ref/**"}
                  className="w-full bg-bg-base border border-border-subtle rounded-lg p-2 font-mono text-[11px] focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-text-secondary mb-1">
                  仅豁免宽高对齐的路径（每行一条 glob，例如大图背景仅跳过偶数/4 倍数检查）
                </label>
                <textarea
                  rows={2}
                  value={exemptText}
                  onChange={(e) => setExemptText(e.target.value)}
                  placeholder="例如：bg/**"
                  className="w-full bg-bg-base border border-border-subtle rounded-lg p-2 font-mono text-[11px]"
                />
              </div>
            </div>
          )}

          {tab === "ai" && (
            <div className="space-y-4">
              <div className="p-3 rounded-xl bg-indigo-500/8 border border-indigo-500/25 text-[11px] text-text-secondary leading-relaxed">
                为当前项目制定明确的<strong>切图验收标准（P0 阻断 / P1 建议 / 明确不关心）</strong>、并发审核策略与标准化输出目录。AI 审核与确定性像素预检将严格遵守此标准，只给美术输出高信噪比整改项。
              </div>

              {/* P0 & P1 Acceptance Checklist */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-rose-500/6 border border-rose-500/25 space-y-2">
                  <div className="font-semibold text-rose-300 text-[11.5px]">
                    P0 阻断项（必须修改 / 补图）
                  </div>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reviewStandard.check_missing_slices}
                      onChange={(e) =>
                        setReviewStandard((prev) => ({
                          ...prev,
                          check_missing_slices: e.target.checked,
                        }))
                      }
                      className="mt-0.5 accent-rose-500 cursor-pointer"
                    />
                    <span className="text-text-primary leading-snug">
                      <strong>没切图 / 漏切 / 基准差异</strong>（当前目录、General 公共目录与宿主工程均缺失，含效果图与标注图资源差异）
                    </span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reviewStandard.check_wrong_or_broken_slices}
                      onChange={(e) =>
                        setReviewStandard((prev) => ({
                          ...prev,
                          check_wrong_or_broken_slices: e.target.checked,
                        }))
                      }
                      className="mt-0.5 accent-rose-500 cursor-pointer"
                    />
                    <span className="text-text-primary leading-snug">
                      <strong>切图不符 / 导错 / 破损</strong>（切图与基准图不符、空图、主体裁断；不审半透明效果、temporary 命名与效果图固有内容）
                    </span>
                  </label>
                </div>

                <div className="p-3 rounded-xl bg-amber-500/6 border border-amber-500/25 space-y-2">
                  <div className="font-semibold text-amber-300 text-[11.5px]">
                    P1 建议优化项（非阻断）
                  </div>
                  {(
                    [
                      ["check_naming_typos", "文件名拼写笔误 / 宿主命名冲突（不审 open/close 方向语义）"],
                      [
                        "check_font_spec_baked_text_conflict",
                        "程序字与文字切图差异（标注图同时给出两者时核对）",
                      ],
                      ["check_edge_clipping_0px", "0px 贴边（默认关闭，按需开启）"],
                      ["check_nine_slice_friendly", "九宫格不友好（默认关闭，不质疑刻意不对称造型）"],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(reviewStandard[key])}
                        onChange={(e) =>
                          setReviewStandard((prev) => ({
                            ...prev,
                            [key]: e.target.checked,
                          }))
                        }
                        className="mt-0.5 accent-amber-500 cursor-pointer"
                      />
                      <span className="text-text-primary leading-snug">{label}</span>
                    </label>
                  ))}
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={reviewStandard.check_excessive_transparency}
                        onChange={(e) =>
                          setReviewStandard((prev) => ({
                            ...prev,
                            check_excessive_transparency: e.target.checked,
                          }))
                        }
                        className="accent-amber-500 cursor-pointer"
                      />
                      <span className="text-text-primary">透明留白过大阈值（默认关闭）</span>
                    </label>
                    <div className="inline-flex items-center gap-1">
                      <input
                        type="number"
                        min={15}
                        max={95}
                        disabled={!reviewStandard.check_excessive_transparency}
                        value={reviewStandard.transparent_waste_threshold_pct}
                        onChange={(e) =>
                          setReviewStandard((prev) => ({
                            ...prev,
                            transparent_waste_threshold_pct: Number(e.target.value) || 45,
                          }))
                        }
                        className="w-16 bg-bg-surface border border-border-subtle rounded-md px-2 py-0.5 font-mono text-right disabled:opacity-40"
                      />
                      <span className="text-text-muted">%</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Explicit Ignore / Noise Suppression List */}
              <div className="p-3 rounded-xl bg-bg-base/70 border border-border-subtle space-y-2">
                <div className="font-semibold text-text-secondary text-[11.5px]">
                  明确不关心清单（已内置静默：美术半透明效果、temporary 临时命名、效果图固有错字/审美与造型不对称）
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                  {(
                    [
                      ["ignore_ui_logic_and_button_states", "忽略界面交互逻辑 / 按钮显隐与亮暗态"],
                      ["ignore_reference_sheet_defects", "忽略效果图/标注图本身导出瑕疵（如 A3 忘关标注层）"],
                      ["ignore_i18n_baked_text", "默认忽略单纯多语言烤字（仅核对程序字+切图矛盾）"],
                      ["ignore_design_spec_copy_diffs", "忽略策划案文案 / 字段 / 数值口径差异"],
                      ["ignore_code_solvable_effects", "忽略纯色分割线 / 置灰变暗 / 缩放等程序可解决效果"],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(reviewStandard[key])}
                        onChange={(e) =>
                          setReviewStandard((prev) => ({
                            ...prev,
                            [key]: e.target.checked,
                          }))
                        }
                        className="mt-0.5 accent-emerald-500 cursor-pointer"
                      />
                      <span className="text-text-secondary leading-snug">{label}</span>
                    </label>
                  ))}
                </div>
              </div>

              {/* Concurrency & Standardized Report Export */}
              <div className="p-3 rounded-xl bg-bg-base/70 border border-border-subtle space-y-2.5">
                <div className="font-semibold text-text-secondary text-[11.5px]">
                  并发审核与标准化审核目录导出
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-center">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reviewStandard.auto_export_bundle}
                      onChange={(e) =>
                        setReviewStandard((prev) => ({
                          ...prev,
                          auto_export_bundle: e.target.checked,
                        }))
                      }
                      className="accent-indigo-500 cursor-pointer"
                    />
                    <span className="text-text-primary">
                      审核完成后自动导出目录（report.html / md / json + 标注切图）
                    </span>
                  </label>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-text-secondary">多子模块并发工作区数</span>
                    <select
                      value={reviewStandard.parallel_submodule_workers}
                      onChange={(e) =>
                        setReviewStandard((prev) => ({
                          ...prev,
                          parallel_submodule_workers: Number(e.target.value) || 2,
                        }))
                      }
                      className="bg-bg-surface border border-border-subtle rounded-md px-2.5 py-1 text-text-primary cursor-pointer"
                    >
                      <option value={1}>1 路串行（低负载）</option>
                      <option value={2}>2 路并发（推荐）</option>
                      <option value={3}>3 路并发</option>
                      <option value={4}>4 路并发（最快）</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="block text-[10.5px] text-text-muted mb-1">
                    审核输出根目录（留空默认存入本地仓库的 <code className="font-mono">review_reports/</code>）
                  </label>
                  <div className="flex gap-2">
                    <input
                      value={reviewStandard.report_output_dir}
                      onChange={(e) =>
                        setReviewStandard((prev) => ({
                          ...prev,
                          report_output_dir: e.target.value,
                        }))
                      }
                      placeholder="留空使用 <仓库根目录>/review_reports/<项目>/<目录_时间戳>/"
                      className="flex-1 bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-text-primary focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const d = await pickDirectory("选择审核报告默认输出根目录");
                        if (d) {
                          setReviewStandard((prev) => ({ ...prev, report_output_dir: d }));
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary inline-flex items-center gap-1 cursor-pointer shrink-0 text-[11px]"
                    >
                      <FolderSearch className="w-3 h-3" />
                      浏览
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-[10.5px] text-text-muted mb-1">
                    本项目补充豁免说明（选填，追加到验收标准末尾）
                  </label>
                  <textarea
                    rows={2}
                    value={reviewStandard.custom_ignore_notes}
                    onChange={(e) =>
                      setReviewStandard((prev) => ({
                        ...prev,
                        custom_ignore_notes: e.target.value,
                      }))
                    }
                    placeholder="例如：立绘与角色半身像允许 0px 贴底边；活动横幅标题允许直接烤字..."
                    className="w-full bg-bg-surface border border-border-subtle rounded-lg p-2 text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  项目专属 AI 审核追加规范（将自动追加在全局自定义规范之后）
                </label>
                <textarea
                  rows={4}
                  value={aiCustomPrompt}
                  onChange={(e) => setAiCustomPrompt(e.target.value)}
                  placeholder={
                    "例如：\n- 本项目为 1080×1920 竖屏二次元卡牌 UI，按钮切图需重点关注描边防截断\n- UI/Activity/ 下带 _temp 后缀的图标必须判为 P0 并提醒美术出正式稿"
                  }
                  className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  项目专属公共/共享资源目录白名单（每行一条 glob；留空则继承全局默认配置）
                </label>
                <textarea
                  rows={3}
                  value={aiSharedGlobsText}
                  onChange={(e) => setAiSharedGlobsText(e.target.value)}
                  placeholder={"留空使用全局配置，填写则覆盖。例如：\n**/Common/**\n**/UI_Shared/**\nArt/Public/**"}
                  className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>
          )}

          {tab === "linked" && (
            <div className="space-y-4">
              <div className="p-3 rounded-xl bg-indigo-500/8 border border-indigo-500/25 text-[11px] text-text-secondary leading-relaxed">
                将相关的<strong>客户端代码工程（如 UPM 包）</strong>、<strong>引擎宿主工程</strong>或<strong>设计/开发规范仓库</strong>关联到当前美术项目。启用「对 AI 审核只读可见」后，AI Agent 在审核切图或整目录时可按需只读查阅关联工程中的 UI 代码、资源引用路径与 <code className="font-mono">Documentation~/</code>、<code className="font-mono">AGENTS.md</code> 规范，严禁修改任何文件。
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-text-secondary font-medium">
                  已关联的外部参考工程（{linkedProjects.length}）
                </span>
                <div className="flex items-center gap-2">
                  {targetProjectRoot.trim() &&
                    !linkedProjects.some(
                      (lp) =>
                        lp.path.trim().replace(/\//g, "\\").toLowerCase() ===
                        targetProjectRoot.trim().replace(/\//g, "\\").toLowerCase(),
                    ) && (
                      <button
                        type="button"
                        onClick={() => {
                          const root = targetProjectRoot.trim();
                          const base = root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root;
                          setLinkedProjects((prev) => [
                            ...prev,
                            {
                              name: base,
                              path: root,
                              role: "engine_host",
                              note: "Unity 宿主工程：核对已有同步资产、Prefab 引用与 .meta 九宫格配置",
                              ai_readonly: true,
                            },
                          ]);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600/15 hover:bg-emerald-600/25 border border-emerald-500/35 text-emerald-300 text-[11px] cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        导入当前引擎工程
                      </button>
                    )}
                  <button
                    type="button"
                    onClick={async () => {
                      const picked = await pickDirectory("选择要关联的本地工程目录");
                      if (!picked) return;
                      const base = picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || picked;
                      setLinkedProjects((prev) => [
                        ...prev,
                        {
                          name: base,
                          path: picked,
                          role: "client_code",
                          note: "UI 客户端代码、资源引用路径与开发规范参考",
                          ai_readonly: true,
                        },
                      ]);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-200 text-[11px] font-medium cursor-pointer"
                  >
                    <FolderSearch className="w-3 h-3" />
                    浏览添加关联工程
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setLinkedProjects((prev) => [
                        ...prev,
                        {
                          name: "",
                          path: "",
                          role: "client_code",
                          note: "",
                          ai_readonly: true,
                        },
                      ])
                    }
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary text-[11px] cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    手动填一行
                  </button>
                </div>
              </div>

              {linkedProjects.length === 0 ? (
                <div className="p-6 rounded-xl border border-dashed border-border-subtle text-center text-text-muted space-y-1.5">
                  <Link2 className="w-6 h-6 mx-auto opacity-50" />
                  <div className="text-xs text-text-secondary">尚未关联外部参考工程</div>
                  <div className="text-[11px]">
                    点击上方「浏览添加关联工程」选择本地代码仓库（如 <code className="font-mono">D:\_work\projects\Daifugo-Client</code>）即可关联。
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {linkedProjects.map((lp, idx) => (
                    <div
                      key={idx}
                      className="p-3 rounded-xl bg-bg-base/75 border border-border-subtle space-y-2.5"
                    >
                      <div className="grid grid-cols-12 gap-2 items-center">
                        <div className="col-span-5">
                          <label className="block text-[10px] text-text-muted mb-0.5">工程名称</label>
                          <input
                            value={lp.name}
                            onChange={(e) =>
                              setLinkedProjects((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, name: e.target.value } : it,
                                ),
                              )
                            }
                            placeholder="例如：Daifugo-Client"
                            className="w-full bg-bg-surface border border-border-subtle rounded-md px-2.5 py-1.5 text-xs text-text-primary focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div className="col-span-4">
                          <label className="block text-[10px] text-text-muted mb-0.5">工程角色</label>
                          <select
                            value={lp.role || "client_code"}
                            onChange={(e) =>
                              setLinkedProjects((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, role: e.target.value } : it,
                                ),
                              )
                            }
                            className="w-full bg-bg-surface border border-border-subtle rounded-md px-2 py-1.5 text-xs text-text-primary focus:outline-none focus:border-indigo-500 cursor-pointer"
                          >
                            <option value="client_code">客户端代码工程</option>
                            <option value="engine_host">引擎宿主工程</option>
                            <option value="docs">规范与文档库</option>
                            <option value="other">其他参考工程</option>
                          </select>
                        </div>
                        <div className="col-span-3 flex items-end justify-end gap-1 pt-3.5">
                          {lp.path.trim() && (
                            <button
                              type="button"
                              onClick={() => api.revealInExplorer(lp.path.trim(), false)}
                              title="在资源管理器中打开该目录"
                              className="p-1.5 rounded-md bg-bg-surface hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              setLinkedProjects((prev) => prev.filter((_, i) => i !== idx))
                            }
                            title="移除关联"
                            className="p-1.5 rounded-md bg-bg-surface hover:bg-rose-500/20 border border-border-subtle text-text-muted hover:text-rose-300 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div>
                        <label className="block text-[10px] text-text-muted mb-0.5">本地目录路径</label>
                        <div className="flex gap-2">
                          <input
                            value={lp.path}
                            onChange={(e) =>
                              setLinkedProjects((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, path: e.target.value } : it,
                                ),
                              )
                            }
                            placeholder="例如：D:\_work\projects\Daifugo-Client"
                            className="flex-1 bg-bg-surface border border-border-subtle rounded-md px-2.5 py-1.5 font-mono text-[11px] text-text-primary focus:outline-none focus:border-indigo-500"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              const picked = await pickDirectory("选择关联工程根目录");
                              if (!picked) return;
                              const base =
                                picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || picked;
                              setLinkedProjects((prev) =>
                                prev.map((it, i) =>
                                  i === idx
                                    ? { ...it, path: picked, name: it.name.trim() || base }
                                    : it,
                                ),
                              );
                            }}
                            className="px-2.5 py-1.5 rounded-md bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary inline-flex items-center gap-1 cursor-pointer shrink-0 text-[11px]"
                          >
                            <FolderSearch className="w-3 h-3" />
                            浏览
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3">
                        <input
                          value={lp.note}
                          onChange={(e) =>
                            setLinkedProjects((prev) =>
                              prev.map((it, i) =>
                                i === idx ? { ...it, note: e.target.value } : it,
                              ),
                            )
                          }
                          placeholder="用途说明（选填）：例如 UI 代码、资源命名与开发规范参考..."
                          className="flex-1 bg-bg-surface border border-border-subtle rounded-md px-2.5 py-1 text-[11px] text-text-secondary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                        />
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer shrink-0">
                          <input
                            type="checkbox"
                            checked={lp.ai_readonly !== false}
                            onChange={(e) =>
                              setLinkedProjects((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, ai_readonly: e.target.checked } : it,
                                ),
                              )
                            }
                            className="w-3.5 h-3.5 accent-indigo-500 cursor-pointer"
                          />
                          <span>AI 审核只读可见</span>
                        </label>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === "sync" && (
            <div className="space-y-4">
              <div className="p-3 rounded-xl bg-emerald-500/8 border border-emerald-500/25 text-[11px] text-text-secondary leading-relaxed">
                配置本地 Unity / Unreal / Cocos 工程根目录与目录映射规则后，可在差异工作台一键同步已放行资产，并支持无损更新已有 Unity <code className="font-mono">.meta</code> 九宫格边框。
              </div>

              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  目标引擎工程根目录
                </label>
                <div className="flex gap-2">
                  <input
                    value={targetProjectRoot}
                    onChange={(e) => setTargetProjectRoot(e.target.value)}
                    placeholder="例如：D:\Work\MyUnityProject"
                    className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-3 py-2 font-mono text-text-primary focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const d = await pickDirectory("选择目标引擎工程根目录");
                      if (d) setTargetProjectRoot(d);
                    }}
                    className="px-3 py-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <FolderSearch className="w-3.5 h-3.5" />
                    浏览
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-text-secondary font-medium">
                    NAS → 引擎目录前缀映射规则（最长前缀优先；NAS 前缀留空表示兜底映射）
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setSyncMappings((prev) => [
                        ...prev,
                        { source_prefix: "", target_dir: "Assets/Art", enabled: true },
                      ])
                    }
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600/15 hover:bg-indigo-600/25 border border-indigo-500/35 text-indigo-300 text-[11px] cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    新增规则
                  </button>
                </div>

                {syncMappings.length === 0 ? (
                  <div className="p-3 rounded-lg bg-bg-base/50 border border-border-subtle text-text-muted text-[11px]">
                    暂无映射规则（默认保持 NAS 相对路径原样落盘到目标工程根目录）。
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {syncMappings.map((m, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={m.enabled}
                          onChange={(e) =>
                            setSyncMappings((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, enabled: e.target.checked } : row,
                              ),
                            )
                          }
                          title="启用/停用该映射"
                          className="accent-indigo-500"
                        />
                        <input
                          value={m.source_prefix}
                          onChange={(e) =>
                            setSyncMappings((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, source_prefix: e.target.value } : row,
                              ),
                            )
                          }
                          placeholder="NAS 前缀，如 UI/Icon（空=兜底）"
                          className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px]"
                        />
                        <span className="text-text-muted">→</span>
                        <input
                          value={m.target_dir}
                          onChange={(e) =>
                            setSyncMappings((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, target_dir: e.target.value } : row,
                              ),
                            )
                          }
                          placeholder="目标相对路径，如 Assets/Art/UI/Icon"
                          className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px]"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setSyncMappings((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="p-1.5 rounded hover:bg-rose-500/15 text-text-muted hover:text-rose-400 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-3 rounded-xl bg-bg-base/60 border border-border-subtle space-y-2">
                <div className="font-medium text-text-secondary">默认导出/同步预处理选项</div>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      ["trim_transparent", "导出 PNG 自动裁透明留白"],
                      ["pad_align_4", "导出 PNG 自动居中补齐 4× 尺寸"],
                      ["write_unity_meta_border", "无损回写已有 Unity .meta 九宫格"],
                      ["backup_before_overwrite", "覆盖目标文件前自动备份"],
                    ] as [keyof ExportProcessOptions, string][]
                  ).map(([k, lbl]) => (
                    <label key={k} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={defaultExportOpts[k]}
                        onChange={(e) =>
                          setDefaultExportOpts((prev) => ({
                            ...prev,
                            [k]: e.target.checked,
                          }))
                        }
                        className="accent-emerald-500"
                      />
                      <span className="text-text-primary">{lbl}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}

          {tab === "webhook" && (
            <div className="space-y-4">
              <div className="p-3 rounded-xl bg-sky-500/8 border border-sky-500/25 text-[11px] text-text-secondary leading-relaxed">
                默认严格关闭（零隐式外发网络请求）。按需开启后，支持将后台 NAS 巡检发现的新变更、自动入库摘要或差异工作台漏斗推送到飞书 / 企业微信 / 钉钉群机器人。
              </div>

              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={webhookCfg.enabled}
                  onChange={(e) =>
                    setWebhookCfg((prev) => ({ ...prev, enabled: e.target.checked }))
                  }
                  className="accent-indigo-500"
                />
                <span className="font-medium text-text-primary inline-flex items-center gap-1.5">
                  <Bell className="w-3.5 h-3.5 text-sky-400" />
                  启用本项目群通知 Webhook
                </span>
              </label>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    群机器人平台
                  </label>
                  <select
                    value={webhookCfg.provider}
                    onChange={(e) =>
                      setWebhookCfg((prev) => ({ ...prev, provider: e.target.value }))
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-2.5 py-2"
                  >
                    <option value="feishu">飞书 / Lark 群机器人</option>
                    <option value="wecom">企业微信群机器人</option>
                    <option value="dingtalk">钉钉群机器人</option>
                    <option value="generic">通用 JSON Webhook</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="block text-text-secondary font-medium mb-1">
                    Webhook URL（仅存于本机数据库，导出规范包时自动脱敏）
                  </label>
                  <input
                    value={webhookCfg.url}
                    onChange={(e) =>
                      setWebhookCfg((prev) => ({ ...prev, url: e.target.value }))
                    }
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 font-mono text-[11px] text-text-primary focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="p-3 rounded-xl bg-bg-base/60 border border-border-subtle space-y-2">
                <div className="font-medium text-text-secondary">自动推送触发时机</div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={webhookCfg.notify_on_nas_change}
                    onChange={(e) =>
                      setWebhookCfg((prev) => ({
                        ...prev,
                        notify_on_nas_change: e.target.checked,
                      }))
                    }
                    className="accent-indigo-500"
                  />
                  <span className="text-text-primary">后台静默巡检发现 NAS 新增/修改资源时通知</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={webhookCfg.notify_on_auto_ingest}
                    onChange={(e) =>
                      setWebhookCfg((prev) => ({
                        ...prev,
                        notify_on_auto_ingest: e.target.checked,
                      }))
                    }
                    className="accent-indigo-500"
                  />
                  <span className="text-text-primary">定时自动入库生成新快照后通知</span>
                </label>
              </div>

              <div className="flex items-center justify-end">
                <button
                  type="button"
                  disabled={testingWebhook || !webhookCfg.url.trim()}
                  onClick={async () => {
                    setTestingWebhook(true);
                    try {
                      const res = await api.testProjectWebhook(
                        name.trim() || editingProject?.name || "未命名项目",
                        webhookCfg,
                      );
                      showToast("success", `测试消息已发送（${res}）`);
                    } catch (e) {
                      showToast("error", `测试发送失败: ${String(e)}`);
                    } finally {
                      setTestingWebhook(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600/20 hover:bg-sky-600/30 disabled:opacity-45 border border-sky-500/40 text-sky-300 text-xs font-medium cursor-pointer"
                >
                  {testingWebhook ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  发送测试消息
                </button>
              </div>
            </div>
          )}
          </div>
        </div>

        <div className="shrink-0 px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {projectModalMode === "edit" && editingProject && (
              <>
                <button
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 text-xs cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  删除项目
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const out = await pickSaveProfilePath(
                      `${editingProject.name}.artvault-profile.json`,
                    );
                    if (!out) return;
                    try {
                      const savedPath = await api.exportProjectProfile(editingProject.id, out);
                      showToast("success", `已导出团队规范包（已脱敏）：${savedPath}`);
                    } catch (e) {
                      showToast("error", `导出规范包失败: ${String(e)}`);
                    }
                  }}
                  title="导出可共享给团队成员的规范包（含体检/过滤/AI规范/映射规则，自动剔除本机路径与 Webhook 密钥）"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-bg-base hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary text-xs cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  导出规范包
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const file = await pickOpenProfilePath();
                    if (!file) return;
                    try {
                      await api.importProjectProfile(editingProject.id, file);
                      setProjectModalMode(null);
                      await bootstrap();
                      await refreshActiveProject();
                      showToast("success", "已导入团队规范包（保留本机 NAS/工程路径与 Webhook）");
                    } catch (e) {
                      showToast("error", `导入规范包失败: ${String(e)}`);
                    }
                  }}
                  title="导入团队 .artvault-profile.json 规范包覆盖本项目规则"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-bg-base hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary text-xs cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  导入规范包
                </button>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setProjectModalMode(null)}
              className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-secondary cursor-pointer"
            >
              取消
            </button>
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
            >
              {saving ? "保存中..." : "保存项目"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
