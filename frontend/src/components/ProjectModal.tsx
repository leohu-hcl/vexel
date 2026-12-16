import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  FolderSearch,
  Loader2,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { api, pickDirectory } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type {
  DetectMode,
  LargeFilePolicy,
  ProjectConfig,
  ScanTriggerMode,
  SourceCheckResult,
} from "../types";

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
};

export const ProjectModal: React.FC = () => {
  const {
    projects,
    activeProjectId,
    globalConfig,
    projectModalMode,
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

  const [tab, setTab] = useState<"basic" | "scan" | "filter" | "lint" | "ai">("basic");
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

  const [checking, setChecking] = useState(false);
  const [checkRes, setCheckRes] = useState<SourceCheckResult | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!projectModalMode) return;
    setTab("basic");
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
    }
  }, [projectModalMode, editingProject, globalConfig]);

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
      <div className="w-full max-w-2xl bg-bg-surface border border-border-strong rounded-2xl shadow-2xl flex flex-col max-h-[86vh] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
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

        {/* Sub-tabs */}
        <div className="px-5 pt-2.5 border-b border-border-subtle flex gap-4 text-xs">
          {(
            [
              ["basic", "基本信息与 NAS"],
              ["scan", "扫描与入库策略"],
              ["filter", "过滤与大文件防爆盘"],
              ["lint", "切图规范体检"],
              ["ai", "AI 审核规范"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`pb-2.5 border-b-2 font-medium transition cursor-pointer ${
                tab === id
                  ? "border-indigo-500 text-indigo-400"
                  : "border-transparent text-text-muted hover:text-text-primary"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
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
                    忽略规则黑名单（每行一条 glob）
                  </label>
                  <textarea
                    rows={5}
                    value={ignoreText}
                    onChange={(e) => setIgnoreText(e.target.value)}
                    className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 font-mono text-[11px]"
                  />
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
                多项目并行时，可在此配置<strong>当前项目专属</strong>的 AI 审核规范与公共资源路径白名单，避免不同项目（如二次元竖屏 vs 写实横屏）相互串规则。留空则完全沿用「全局设置 → Agent 审核」配置。
              </div>

              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  项目专属 AI 审核追加规范（将自动追加在全局自定义规范之后）
                </label>
                <textarea
                  rows={6}
                  value={aiCustomPrompt}
                  onChange={(e) => setAiCustomPrompt(e.target.value)}
                  placeholder={
                    "例如：\n- 本项目为 1080×1920 竖屏二次元卡牌 UI，按钮切图需重点关注九宫格边框对称性与描边防截断\n- UI/Activity/ 下带 _temp 后缀的图标必须判为 needs_review 并提醒美术出正式稿"
                  }
                  className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  项目专属公共/共享资源目录白名单（每行一条 glob；留空则继承全局默认配置）
                </label>
                <textarea
                  rows={4}
                  value={aiSharedGlobsText}
                  onChange={(e) => setAiSharedGlobsText(e.target.value)}
                  placeholder={"留空使用全局配置，填写则覆盖。例如：\n**/Common/**\n**/UI_Shared/**\nArt/Public/**"}
                  className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-between">
          <div>
            {projectModalMode === "edit" && (
              <button
                onClick={handleDelete}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 text-xs cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                删除项目
              </button>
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
