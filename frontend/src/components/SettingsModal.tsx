import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Copy,
  Database,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  Moon,
  RefreshCw,
  RotateCcw,
  ScanText,
  ShieldCheck,
  Sun,
  Terminal,
  Trash2,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { api, formatBytes, pickDirectory, pickImageFile } from "../api/tauri";
import { useVaultStore, type SettingsTab } from "../store/useVaultStore";
import { useOcrStore } from "../store/useOcrStore";
import {
  getEffortCliHint,
  getEffortOptionsForTool,
} from "./agentEffortUtils";
import type {
  AgentApplyMode,
  AgentModelOption,
  AgentProfileConfig,
  AgentReviewConfig,
  AgentTestResult,
  AgentToolKind,
  AgentToolStatus,
  GcReport,
  OcrConfig,
  OcrImageResult,
  OcrModelVariant,
  OcrStatus,
  VaultVerifyReport,
} from "../types";

const FALLBACK_BASE_PROMPT =
  "你是专业游戏 UI 与美术资源审核专家。请审核下面这次从 NAS 美术目录拉取的资源变更，判断它是否适合放行给后续的 Unity 同步流程。\n\n判定准则：\n- approve + low：常规美术迭代/新增切图，无明显裁切破损、无严重意外尺寸变动或致命规范错误，可安全放行。\n- needs_review + medium/high：尺寸改变可能影响 UI 布局、视觉明显异常/模糊/错图、大文件/重要删除需人工二次确认。\n- ignore + low：明显临时文件、废弃备份或无需进入 UI 工程的参考图。";

const DEFAULT_SHARED_GLOBS = [
  "**/General/**",
  "**/Common/**",
  "**/Shared/**",
  "**/Public/**",
  "**/公共/**",
  "**/通用/**",
];

const DEFAULT_OCR_CONFIG: OcrConfig = {
  enabled: true,
  variant: "mobile",
  models_dir: "",
  enable_tiling: true,
  tile_trigger_px: 1800,
  tile_size_px: 1280,
  tile_overlap_px: 200,
  min_confidence: 0.6,
  max_lines_in_prompt: 200,
  only_reference_images: true,
};

const DEFAULT_AGENT_CONFIG: AgentReviewConfig = {
  enabled: true,
  active_tool: "agy",
  apply_mode: "suggest_only",
  attach_images: true,
  timeout_secs: 120,
  batch_chunk_size: 30,
  shared_asset_globs: DEFAULT_SHARED_GLOBS,
  base_prompt: FALLBACK_BASE_PROMPT,
  custom_prompt: "",
  profiles: {
    omp: { executable_path: "", model: "", reasoning_effort: "", extra_args: "" },
    codex: { executable_path: "", model: "", reasoning_effort: "", extra_args: "" },
    claude: { executable_path: "", model: "", reasoning_effort: "", extra_args: "" },
    pi: { executable_path: "", model: "", reasoning_effort: "", extra_args: "" },
    agy: { executable_path: "", model: "", reasoning_effort: "", extra_args: "" },
  },
  ocr: DEFAULT_OCR_CONFIG,
};

// Session-level cache so re-opening Settings -> Agent tab is instantaneous with zero subprocess spawns.
const cachedModelsByKey: Record<string, AgentModelOption[]> = {};

export const SettingsModal: React.FC = () => {
  const {
    globalConfig,
    storageStats,
    cliInfo,
    projects,
    activeProjectId,
    settingsModalOpen,
    settingsInitialTab,
    setSettingsModalOpen,
    applyTheme,
    bootstrap,
    refreshStorageAndCli,
    askConfirm,
    showToast,
  } = useVaultStore();

  const [tab, setTab] = useState<SettingsTab>("general");
  const [vaultRoot, setVaultRoot] = useState("");
  const [theme, setTheme] = useState("dark");
  const [canvasBg, setCanvasBg] = useState("checker");
  const [agentCfg, setAgentCfg] = useState<AgentReviewConfig>(DEFAULT_AGENT_CONFIG);
  const [saving, setSaving] = useState(false);

  // Agent discovery & test states
  const [toolStatuses, setToolStatuses] = useState<AgentToolStatus[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [modelOptions, setModelOptions] = useState<AgentModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const modelReqRef = useRef(0);
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<AgentTestResult | null>(null);

  // Storage maintenance (GC & verify) states
  const [gcRunning, setGcRunning] = useState(false);
  const [gcReport, setGcReport] = useState<GcReport | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyReport, setVerifyReport] = useState<VaultVerifyReport | null>(null);
  // PP-OCRv5 states
  const [ocrStatus, setOcrStatus] = useState<OcrStatus | null>(null);
  const [ocrLoadingStatus, setOcrLoadingStatus] = useState(false);
  const [ocrDownloading, setOcrDownloading] = useState(false);
  const [ocrTesting, setOcrTesting] = useState(false);
  const [ocrTestResult, setOcrTestResult] = useState<OcrImageResult | null>(null);
  const [ocrTestFile, setOcrTestFile] = useState<string>("");
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [tab]);

  useEffect(() => {
    if (settingsModalOpen && globalConfig) {
      setTab(settingsInitialTab || "general");
      setVaultRoot(globalConfig.vault_root ?? "");
      setTheme(globalConfig.theme || "dark");
      setCanvasBg(globalConfig.default_canvas_bg || "checker");
      const loadedAgent = globalConfig.agent_review ?? DEFAULT_AGENT_CONFIG;
      setAgentCfg({
        ...DEFAULT_AGENT_CONFIG,
        ...loadedAgent,
        ocr: { ...DEFAULT_OCR_CONFIG, ...(loadedAgent.ocr ?? {}) },
        base_prompt: loadedAgent.base_prompt?.trim()
          ? loadedAgent.base_prompt
          : FALLBACK_BASE_PROMPT,
      });
      setTestRes(null);
      setOcrTestResult(null);
      setOcrTestFile("");
      setGcReport(null);
      setVerifyReport(null);
      refreshDetection();
    }
  }, [settingsModalOpen, settingsInitialTab, globalConfig]);

  const ocrCfg: OcrConfig = { ...DEFAULT_OCR_CONFIG, ...(agentCfg.ocr ?? {}) };

  const updateOcrCfg = (patch: Partial<OcrConfig>) => {
    setAgentCfg((prev) => ({
      ...prev,
      ocr: { ...DEFAULT_OCR_CONFIG, ...(prev.ocr ?? {}), ...patch },
    }));
  };

  const refreshOcrStatus = async (variant?: OcrModelVariant, modelsDir?: string) => {
    setOcrLoadingStatus(true);
    try {
      const st = await api.getOcrStatus(
        variant ?? ocrCfg.variant,
        modelsDir ?? ocrCfg.models_dir,
      );
      setOcrStatus(st);
    } catch {
      // ignore
    } finally {
      setOcrLoadingStatus(false);
    }
  };

  useEffect(() => {
    if (!settingsModalOpen || tab !== "agent") return;
    refreshOcrStatus(ocrCfg.variant, ocrCfg.models_dir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsModalOpen, tab, ocrCfg.variant, ocrCfg.models_dir]);

  const handleDownloadOcrModels = async (force = false) => {
    setOcrDownloading(true);
    try {
      const st = await api.downloadOcrModels(ocrCfg.variant, ocrCfg.models_dir, force);
      setOcrStatus(st);
      showToast("success", `PP-OCRv5 (${st.variant}) 模型下载完成，已就绪`);
    } catch (e) {
      showToast("error", `下载 PP-OCRv5 模型失败: ${String(e)}`);
    } finally {
      setOcrDownloading(false);
    }
  };

  const handleTestOcrImage = async () => {
    const file = await pickImageFile("选择一张标注图/设计稿测试 PP-OCRv5 识别");
    if (!file) return;
    setOcrTestFile(file);
    setOcrTesting(true);
    setOcrTestResult(null);
    try {
      const res = await api.runOcrOnFile(file, ocrCfg);
      setOcrTestResult(res);
      showToast(
        "success",
        `识别完成：提取 ${res.lines.length} 条文字（耗时 ${(res.duration_ms / 1000).toFixed(2)}s）`,
      );
    } catch (e) {
      showToast("error", `OCR 识别测试失败: ${String(e)}`);
    } finally {
      setOcrTesting(false);
    }
  };

  const handleClearOcrCache = async () => {
    try {
      const n = await api.clearOcrCache();
      useOcrStore.getState().clearLocalResults();
      await refreshOcrStatus();
      showToast("info", `已清空 ${n} 条 OCR 识别缓存`);
    } catch (e) {
      showToast("error", `清空缓存失败: ${String(e)}`);
    }
  };

  const activeTool = agentCfg.active_tool;
  const activeProfile: AgentProfileConfig = agentCfg.profiles[activeTool] ?? {
    executable_path: "",
    model: "",
    reasoning_effort: "",
    extra_args: "",
  };
  const selectedModelOpt =
    modelOptions.find((m) => m.id === activeProfile.model.trim()) ?? null;
  const activeEffort = (activeProfile.reasoning_effort ?? "").trim().toLowerCase();
  const effortOptions = getEffortOptionsForTool(activeTool, selectedModelOpt);
  const activeStatus = toolStatuses.find((t) => t.tool === activeTool) ?? null;

  useEffect(() => {
    if (!settingsModalOpen || tab !== "agent") return;
    setTestRes(null);
    loadModelsFor(activeTool, activeProfile.executable_path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsModalOpen, tab, activeTool]);

  const refreshDetection = async () => {
    setDetecting(true);
    try {
      const list = await api.detectAgentTools();
      setToolStatuses(list);
    } catch {
      // ignore
    } finally {
      setDetecting(false);
    }
  };

  const loadModelsFor = async (
    tool: AgentToolKind,
    customPath?: string,
    forceRefresh = false,
  ) => {
    const reqId = ++modelReqRef.current;
    const cacheKey = `${tool}::${(customPath ?? "").trim()}`;
    if (!forceRefresh && cachedModelsByKey[cacheKey]?.length) {
      setModelOptions(cachedModelsByKey[cacheKey]);
      setLoadingModels(false);
      return;
    }
    setModelOptions([]);
    setLoadingModels(true);
    try {
      const opts = await api.fetchAgentModels(tool, customPath || null);
      if (modelReqRef.current !== reqId) return;
      if (opts.length > 0) {
        cachedModelsByKey[cacheKey] = opts;
      } else {
        delete cachedModelsByKey[cacheKey];
      }
      setModelOptions(opts);
    } catch {
      if (modelReqRef.current !== reqId) return;
      setModelOptions([]);
    } finally {
      if (modelReqRef.current === reqId) {
        setLoadingModels(false);
      }
    }
  };

  const updateActiveProfile = (patch: Partial<AgentProfileConfig>) => {
    setAgentCfg((prev) => ({
      ...prev,
      profiles: {
        ...prev.profiles,
        [prev.active_tool]: {
          ...(prev.profiles[prev.active_tool] ?? {
            executable_path: "",
            model: "",
            reasoning_effort: "",
            extra_args: "",
          }),
          ...patch,
        },
      },
    }));
  };

  const handleTestAgent = async () => {
    setTesting(true);
    setTestRes(null);
    try {
      const res = await api.testAgentConnection(
        activeTool,
        activeProfile,
        Math.min(60, agentCfg.timeout_secs || 45),
      );
      setTestRes(res);
    } catch (e) {
      setTestRes({
        ok: false,
        tool: activeTool,
        model: activeProfile.model || "(默认)",
        duration_ms: 0,
        output: "",
        error: String(e),
      });
    } finally {
      setTesting(false);
    }
  };

  useEffect(() => {
    if (!settingsModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) setSettingsModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsModalOpen, saving, setSettingsModalOpen]);

  const handleScanGc = async () => {
    setGcRunning(true);
    try {
      const dry = await api.runGc(true);
      setGcReport(dry);
      const totalItems =
        dry.removed_db_blobs +
        dry.removed_object_files +
        dry.removed_thumb_files +
        dry.removed_preview_files +
        dry.removed_tmp_files;
      if (totalItems === 0) {
        showToast("info", "仓库非常干净，暂无孤立对象或冗余缓存可清理");
        return;
      }
      const ok = await askConfirm({
        title: "清理孤立 CAS 对象与缓存",
        message:
          `扫描发现可清理：\n` +
          `• 孤立数据库对象记录：${dry.removed_db_blobs} 条\n` +
          `• 孤立实体/缩略图/预览/临时文件：${
            dry.removed_object_files +
            dry.removed_thumb_files +
            dry.removed_preview_files +
            dry.removed_tmp_files
          } 个\n` +
          `• 预计释放磁盘空间：${formatBytes(dry.freed_bytes)}\n\n` +
          `仅清理不再被任何快照引用的对象，不会影响现有版本。确认执行清理？`,
        confirmText: "确认清理",
        danger: true,
      });
      if (!ok) return;
      const actual = await api.runGc(false);
      setGcReport(actual);
      await refreshStorageAndCli();
      showToast("success", `仓库清理完成，已释放 ${formatBytes(actual.freed_bytes)}`);
    } catch (e) {
      showToast("error", `仓库清理失败: ${String(e)}`);
    } finally {
      setGcRunning(false);
    }
  };

  const handleVerifyVault = async (fullHash = false) => {
    setVerifying(true);
    try {
      const rep = await api.verifyVault(fullHash);
      setVerifyReport(rep);
      if (rep.ok) {
        showToast("success", `完整性校验通过：${rep.checked_blobs} 个实体对象全部完好`);
      } else {
        showToast(
          "error",
          `发现仓库异常：缺失 ${rep.missing_files.length} / 体积不符 ${rep.size_mismatches.length} / 哈希不符 ${rep.hash_mismatches.length}`,
        );
      }
    } catch (e) {
      showToast("error", `完整性校验失败: ${String(e)}`);
    } finally {
      setVerifying(false);
    }
  };

  if (!settingsModalOpen || !globalConfig) return null;

  const activeProjectName =
    projects.find((p) => p.id === activeProjectId)?.name ?? "示例项目-美术";

  const handleSave = async () => {
    setSaving(true);
    try {
      const updated = await api.saveGlobalSettings({
        ...globalConfig,
        vault_root: vaultRoot.trim() || null,
        theme,
        default_canvas_bg: canvasBg,
        agent_review: agentCfg,
      });
      applyTheme(updated.theme);
      setSettingsModalOpen(false);
      await bootstrap();
      showToast("success", "全局设置与 Agent 审核配置已保存");
    } catch (e) {
      showToast("error", `保存设置失败: ${String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const cliBin = cliInfo?.cli_path || "artvault-cli.exe";
  const sampleCommands = `# 1. 列出监听项目与当前基线
"${cliBin}" project list --json

# 2. 获取「当前基线 → 最新版」已人工/AI放行(approved)的净变更清单
"${cliBin}" diff --project "${activeProjectName}" --from baseline --to latest --status approved --json

# 3. 将所有已放行的变更资源安全导出到暂存目录供 Agent 写入 Unity
"${cliBin}" export --project "${activeProjectName}" --from baseline --rev latest --status approved --out "D:\\tmp\\ui_staging" --json

# 4. Agent 写入 Unity 后回写同步状态与 Unity 目标路径（桌面端会自动刷新变绿）
"${cliBin}" review set --project "${activeProjectName}" --path "大厅/btn_buy.png" --status synced --by agent --consumer-note "Assets/UI/Lobby/btn_buy.png" --json

# 5. Agent 打回返修并写入画布红框批注 / 核销历史返修项
"${cliBin}" annotate list --project "${activeProjectName}" --path "大厅/btn_buy.png" --only-unresolved --json
"${cliBin}" annotate add --project "${activeProjectName}" --path "大厅/btn_buy.png" --kind rect --x 0.72 --y 0.12 --w 0.2 --h 0.18 --comment "右上角描边裁切 2px" --by agent:codex --json
"${cliBin}" review set --project "${activeProjectName}" --path "大厅/btn_buy.png" --status rejected --by agent --human-note "请修补右上角描边" --json
"${cliBin}" report --project "${activeProjectName}" --from baseline --to latest --only-rejected --format html --out "D:\\tmp\\rework.html"

# 6. 按项目目录映射一键同步到 Unity 工程（支持自动裁边/4x对齐/.meta 九宫格回写）
"${cliBin}" sync --project "${activeProjectName}" --from baseline --rev latest --status approved --write-unity-meta --json

# 7. 全部消化完毕后推进当前 UI 基线
"${cliBin}" baseline set --project "${activeProjectName}" --rev latest --json

# 8. 本地离线 PP-OCRv5 标注图文字识别（安装模型 / 单图测试 / 按仓库资产识别并缓存）
"${cliBin}" ocr status --json
"${cliBin}" ocr install --variant mobile --json
"${cliBin}" ocr run --file "D:\\tmp\\spec_annotated.png" --json
"${cliBin}" ocr asset --project "${activeProjectName}" --path "大厅/大厅-标注.png" --json`;

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-3xl h-[min(680px,86vh)] bg-bg-surface border border-border-strong rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        <div className="shrink-0 px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
          <h3 className="text-sm font-semibold text-text-primary">全局设置与 Agent 审核配置</h3>
          <button
            onClick={() => setSettingsModalOpen(false)}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="shrink-0 px-5 pt-2.5 border-b border-border-subtle flex gap-5 text-xs">
          <button
            onClick={() => setTab("general")}
            className={`pb-2.5 border-b-2 font-medium cursor-pointer flex items-center gap-1.5 ${
              tab === "general"
                ? "border-indigo-500 text-indigo-400"
                : "border-transparent text-text-muted hover:text-text-primary"
            }`}
          >
            <HardDrive className="w-3.5 h-3.5" />
            存储与外观
          </button>
          <button
            onClick={() => setTab("agent")}
            className={`pb-2.5 border-b-2 font-medium cursor-pointer flex items-center gap-1.5 ${
              tab === "agent"
                ? "border-indigo-500 text-indigo-400"
                : "border-transparent text-text-muted hover:text-text-primary"
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            Agent 审核（OMP / Codex / Claude / Pi / AGY）
          </button>
          <button
            onClick={() => setTab("cli")}
            className={`pb-2.5 border-b-2 font-medium cursor-pointer flex items-center gap-1.5 ${
              tab === "cli"
                ? "border-indigo-500 text-indigo-400"
                : "border-transparent text-text-muted hover:text-text-primary"
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            Agent Skill / CLI 接口
          </button>
        </div>

        <div ref={contentScrollRef} className="flex-1 min-h-0 overflow-y-auto p-5 space-y-5 text-xs">
          {tab === "general" && (
            <>
              <div>
                <label className="block text-text-secondary font-medium mb-1">
                  本地仓库根目录（CAS 实体仓 + SQLite 数据库）
                </label>
                <div className="flex gap-2">
                  <input
                    value={vaultRoot}
                    onChange={(e) => setVaultRoot(e.target.value)}
                    className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-3 py-2 font-mono text-text-primary"
                  />
                  <button
                    onClick={async () => {
                      const d = await pickDirectory("选择本地仓库目录");
                      if (d) setVaultRoot(d);
                    }}
                    className="px-3 py-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary cursor-pointer"
                  >
                    更改目录
                  </button>
                  {vaultRoot && (
                    <button
                      onClick={() => api.revealInExplorer(vaultRoot, false)}
                      title="打开仓库目录"
                      className="p-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
                    >
                      <FolderOpen className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {storageStats && (
                <div className="p-4 rounded-xl bg-bg-base/60 border border-border-subtle space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-text-primary">
                      <Database className="w-4 h-4 text-indigo-400" />
                      CAS 去重存储与健康维护
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => handleVerifyVault(false)}
                        disabled={verifying || gcRunning}
                        title="校验所有有效 CAS 对象的存在性与文件体积"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[11px] text-text-secondary hover:text-text-primary cursor-pointer disabled:opacity-50"
                      >
                        {verifying ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <ShieldCheck className="w-3 h-3 text-emerald-400" />
                        )}
                        完整性巡检
                      </button>
                      <button
                        onClick={handleScanGc}
                        disabled={gcRunning || verifying}
                        title="扫描并回收已删除项目/快照残留的孤立实体与缓存"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/12 hover:bg-rose-500/22 border border-rose-500/35 text-[11px] text-rose-300 font-medium cursor-pointer disabled:opacity-50"
                      >
                        {gcRunning ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Trash2 className="w-3 h-3" />
                        )}
                        清理孤立缓存 (GC)
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-5 gap-2 text-center">
                    <div className="p-2 rounded-lg bg-bg-surface border border-border-subtle">
                      <div className="font-mono font-bold text-sm text-text-primary">
                        {formatBytes(storageStats.actual_disk_bytes)}
                      </div>
                      <div className="text-[10px] text-text-muted mt-0.5">实际实体占用</div>
                    </div>
                    <div className="p-2 rounded-lg bg-bg-surface border border-border-subtle">
                      <div className="font-mono font-bold text-sm text-sky-400">
                        {formatBytes(storageStats.thumbs_bytes)}
                      </div>
                      <div className="text-[10px] text-text-muted mt-0.5">缩略图/预览</div>
                    </div>
                    <div className="p-2 rounded-lg bg-bg-surface border border-border-subtle">
                      <div className="font-mono font-bold text-sm text-emerald-400">
                        {formatBytes(storageStats.saved_bytes)}
                      </div>
                      <div className="text-[10px] text-text-muted mt-0.5">去重节省空间</div>
                    </div>
                    <div className="p-2 rounded-lg bg-bg-surface border border-border-subtle">
                      <div className="font-mono font-bold text-sm text-text-primary">
                        {storageStats.total_unique_blobs}
                      </div>
                      <div className="text-[10px] text-text-muted mt-0.5">唯一文件对象</div>
                    </div>
                    <div className="p-2 rounded-lg bg-bg-surface border border-border-subtle">
                      <div className="font-mono font-bold text-sm text-text-primary">
                        {storageStats.total_revisions}
                      </div>
                      <div className="text-[10px] text-text-muted mt-0.5">总快照版本数</div>
                    </div>
                  </div>

                  {gcReport && (
                    <div className="px-3 py-2 rounded-lg bg-bg-surface border border-border-subtle text-[11px] text-text-secondary flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-semibold text-text-primary">
                        {gcReport.dry_run ? "GC 预检结果：" : "GC 清理完成："}
                      </span>
                      <span>DB 孤立记录 {gcReport.removed_db_blobs}</span>
                      <span>实体文件 {gcReport.removed_object_files}</span>
                      <span>缩略图 {gcReport.removed_thumb_files}</span>
                      <span>预览图 {gcReport.removed_preview_files}</span>
                      <span className="font-mono text-emerald-400 ml-auto">
                        {gcReport.dry_run ? "可释放 " : "已释放 "}
                        {formatBytes(gcReport.freed_bytes)}
                      </span>
                    </div>
                  )}

                  {verifyReport && (
                    <div
                      className={`px-3 py-2 rounded-lg border text-[11px] ${
                        verifyReport.ok
                          ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-300"
                          : "bg-rose-500/10 border-rose-500/35 text-rose-300"
                      }`}
                    >
                      {verifyReport.ok
                        ? `校验通过：共检查 ${verifyReport.checked_blobs} 个实体对象，无缺失或体积异常。`
                        : `发现异常（已检查 ${verifyReport.checked_blobs} 个）：缺失 ${verifyReport.missing_files.length} · 体积不符 ${verifyReport.size_mismatches.length} · 哈希不符 ${verifyReport.hash_mismatches.length}`}
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-text-secondary font-medium mb-1.5">界面主题</label>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setTheme("dark")}
                      className={`flex-1 py-2 rounded-lg border flex items-center justify-center gap-1.5 cursor-pointer ${
                        theme === "dark"
                          ? "bg-indigo-600/20 border-indigo-500 text-indigo-300"
                          : "bg-bg-base border-border-subtle text-text-secondary"
                      }`}
                    >
                      <Moon className="w-3.5 h-3.5" />
                      专业暗色
                    </button>
                    <button
                      onClick={() => setTheme("light")}
                      className={`flex-1 py-2 rounded-lg border flex items-center justify-center gap-1.5 cursor-pointer ${
                        theme === "light"
                          ? "bg-indigo-600/20 border-indigo-500 text-indigo-500"
                          : "bg-bg-base border-border-subtle text-text-secondary"
                      }`}
                    >
                      <Sun className="w-3.5 h-3.5" />
                      浅色
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-text-secondary font-medium mb-1.5">
                    默认看图画布底色
                  </label>
                  <select
                    value={canvasBg}
                    onChange={(e) => setCanvasBg(e.target.value)}
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-text-primary"
                  >
                    <option value="checker">透明棋盘格（推荐）</option>
                    <option value="dark">纯黑（适合白色透明切图）</option>
                    <option value="gray">中性灰</option>
                    <option value="light">纯白</option>
                  </select>
                </div>
              </div>
            </>
          )}

          {tab === "agent" && (
            <div className="space-y-4">
              {/* Tool Picker Grid */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold text-text-primary">
                    1. 选择用于审核的本地 Agent 工具
                  </span>
                  <button
                    onClick={refreshDetection}
                    disabled={detecting}
                    className="inline-flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${detecting ? "animate-spin" : ""}`} />
                    重新检测本机安装状态
                  </button>
                </div>

                <div className="grid grid-cols-5 gap-2">
                  {(
                    [
                      ["omp", "OMP"],
                      ["codex", "Codex"],
                      ["claude", "Claude Code"],
                      ["pi", "Pi"],
                      ["agy", "Antigravity"],
                    ] as [AgentToolKind, string][]
                  ).map(([id, label]) => {
                    const st = toolStatuses.find((t) => t.tool === id);
                    const selected = activeTool === id;
                    return (
                      <button
                        key={id}
                        onClick={() => setAgentCfg((prev) => ({ ...prev, active_tool: id }))}
                        title={st?.resolved_path ?? "未检测到"}
                        className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                          selected
                            ? "bg-indigo-600/20 border-indigo-500 ring-1 ring-indigo-500/40"
                            : "bg-bg-base/60 border-border-subtle hover:border-border-strong"
                        }`}
                      >
                        <div className="font-semibold text-text-primary text-[11.5px] truncate">
                          {label}
                        </div>
                        <div className="mt-1 flex items-center gap-1 text-[10px]">
                          {st ? (
                            st.installed ? (
                              <span className="text-emerald-400 inline-flex items-center gap-0.5">
                                <CheckCircle2 className="w-3 h-3" />
                                已安装
                              </span>
                            ) : (
                              <span className="text-text-muted inline-flex items-center gap-0.5">
                                <XCircle className="w-3 h-3" />
                                未找到
                              </span>
                            )
                          ) : (
                            <span className="text-text-muted">检测中...</span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Active Tool Model & Executable Config */}
              <div className="p-4 rounded-xl bg-bg-base/60 border border-border-subtle space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-text-primary">
                    2. 配置 {activeStatus?.display_name ?? activeTool.toUpperCase()} 模型与路径
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => loadModelsFor(activeTool, activeProfile.executable_path, true)}
                      disabled={loadingModels}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[11px] text-text-secondary hover:text-text-primary cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${loadingModels ? "animate-spin" : ""}`} />
                      刷新模型列表
                    </button>
                    <button
                      onClick={handleTestAgent}
                      disabled={testing}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {testing ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Zap className="w-3 h-3" />
                      )}
                      {testing ? "测试中..." : "测试连通"}
                    </button>
                  </div>
                </div>

                {/* Model Input + Quick Select */}
                <div className="space-y-2">
                  <label className="block text-text-secondary">
                    模型 ID（留空则使用该工具默认模型，可直接输入或从该工具配置列表快选）
                  </label>
                  <div className="flex gap-2">
                    <input
                      value={activeProfile.model}
                      onChange={(e) => updateActiveProfile({ model: e.target.value })}
                      placeholder="留空 = 使用该工具默认模型"
                      className="flex-1 bg-bg-surface border border-border-subtle rounded-lg px-3 py-1.5 font-mono text-text-primary focus:outline-none focus:border-indigo-500"
                    />
                    {modelOptions.length > 0 && (
                      <select
                        value={
                          modelOptions.some((m) => m.id === activeProfile.model)
                            ? activeProfile.model
                            : ""
                        }
                        onChange={(e) => updateActiveProfile({ model: e.target.value })}
                        className="bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 text-text-secondary max-w-[260px] cursor-pointer"
                      >
                        <option value="">-- 从工具配置列表快选 ({modelOptions.length}) --</option>
                        {modelOptions.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {!loadingModels && modelOptions.length === 0 && (
                    <div className="text-[10.5px] text-text-muted">
                      未从当前工具的本地配置或 CLI 读取到可用模型，可留空使用默认模型或直接手动填写模型 ID。
                    </div>
                  )}
                </div>

                {/* Reasoning Effort Selector */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-text-secondary">
                      思考强度（Reasoning Effort / Thinking Level）
                    </label>
                    <span className="text-[10.5px] font-mono text-text-muted">
                      {getEffortCliHint(activeTool, activeEffort)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {effortOptions.map((opt) => {
                      const selected = activeEffort === opt.value;
                      return (
                        <button
                          key={opt.value || "default"}
                          type="button"
                          onClick={() => updateActiveProfile({ reasoning_effort: opt.value })}
                          title={opt.tip}
                          className={`px-3 py-1.5 rounded-lg border text-[11px] font-medium transition cursor-pointer ${
                            selected
                              ? "bg-violet-600/25 border-violet-500/60 text-violet-100"
                              : "bg-bg-surface border-border-subtle text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                          }`}
                        >
                          {opt.label}
                          {opt.value && (
                            <span className="ml-1 font-mono text-[10px] opacity-70">
                              ({opt.value})
                            </span>
                          )}
                          {!opt.value && selectedModelOpt?.default_reasoning_level && (
                            <span className="ml-1 font-mono text-[10px] opacity-70">
                              ({selectedModelOpt.default_reasoning_level})
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-text-secondary mb-1">
                      自定义可执行路径（留空自动探测）
                    </label>
                    <input
                      value={activeProfile.executable_path}
                      onChange={(e) => updateActiveProfile({ executable_path: e.target.value })}
                      placeholder={activeStatus?.resolved_path ?? "从系统 PATH 自动查找"}
                      className="w-full bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-text-primary"
                    />
                  </div>
                  <div>
                    <label className="block text-text-secondary mb-1">
                      额外 CLI 参数（可选）
                    </label>
                    <input
                      value={activeProfile.extra_args}
                      onChange={(e) => updateActiveProfile({ extra_args: e.target.value })}
                      placeholder="例如：--effort medium"
                      className="w-full bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-text-primary"
                    />
                  </div>
                </div>

                {testRes && (
                  <div
                    className={`p-2.5 rounded-lg border text-[11px] ${
                      testRes.ok
                        ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-300"
                        : "bg-rose-500/10 border-rose-500/35 text-rose-300"
                    }`}
                  >
                    <div className="font-semibold">
                      {testRes.ok
                        ? `连通正常！(${testRes.tool} · ${testRes.model} · ${(testRes.duration_ms / 1000).toFixed(1)}s)`
                        : `测试失败 (${testRes.tool})`}
                    </div>
                    <div className="mt-1 font-mono opacity-90 break-all">
                      {testRes.ok ? testRes.output : testRes.error}
                    </div>
                  </div>
                )}
              </div>

              {/* Apply Mode & Safety Controls */}
              <div className="space-y-2.5">
                <span className="font-semibold text-text-primary block">
                  3. 审核结论处理策略
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      ["suggest_only", "仅给审核意见（最稳妥）", "生成 AI 审核卡片供你一键采纳，不自动变更门禁状态"],
                      ["auto_approve_safe", "低风险自动放行（推荐）", "AI 判定 approve + 低风险时自动推进为「已放行」，其余留待人工"],
                      ["auto_apply_all", "全自动应用结论", "approve 自动放行、ignore 自动忽略，needs_review 保持待审"],
                    ] as [AgentApplyMode, string, string][]
                  ).map(([mode, title, desc]) => (
                    <label
                      key={mode}
                      className={`p-2.5 rounded-xl border cursor-pointer ${
                        agentCfg.apply_mode === mode
                          ? "bg-indigo-600/15 border-indigo-500/60"
                          : "bg-bg-base/50 border-border-subtle hover:border-border-strong"
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        <input
                          type="radio"
                          name="agent_apply_mode"
                          checked={agentCfg.apply_mode === mode}
                          onChange={() => setAgentCfg((p) => ({ ...p, apply_mode: mode }))}
                          className="accent-indigo-500"
                        />
                        <span className="font-medium text-text-primary text-[11.5px]">{title}</span>
                      </div>
                      <p className="text-[10.5px] text-text-muted mt-1 leading-snug">{desc}</p>
                    </label>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-text-primary">
                    <input
                      type="checkbox"
                      checked={agentCfg.attach_images}
                      onChange={(e) =>
                        setAgentCfg((p) => ({ ...p, attach_images: e.target.checked }))
                      }
                      className="accent-indigo-500"
                    />
                    自动附带旧图 / 新图 / 像素差异图（含 PSD 渲染预览）让 Agent 多模态看图审核
                  </label>

                  <div className="flex flex-wrap items-center gap-3 text-text-secondary">
                    <div
                      className="flex items-center gap-1.5"
                      title="待审总数不超过此值时整包一次联合审核（保留跨目录关联）；设为 0 表示永不拆分；设为 1 表示逐张独立精审"
                    >
                      <span>单批上限</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={agentCfg.batch_chunk_size ?? 30}
                        onChange={(e) =>
                          setAgentCfg((p) => ({
                            ...p,
                            batch_chunk_size: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                          }))
                        }
                        className="w-14 bg-bg-base border border-border-subtle rounded px-2 py-1 font-mono text-right text-text-primary"
                      />
                      <span className="text-[10.5px] text-text-muted">(0=不拆分 / 1=逐张 / 30=推荐)</span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span>单次超时</span>
                      <input
                        type="number"
                        min={15}
                        max={600}
                        value={agentCfg.timeout_secs}
                        onChange={(e) =>
                          setAgentCfg((p) => ({
                            ...p,
                            timeout_secs: Math.max(15, Number(e.target.value) || 120),
                          }))
                        }
                        className="w-16 bg-bg-base border border-border-subtle rounded px-2 py-1 font-mono text-right text-text-primary"
                      />
                      <span>秒</span>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    已有公共资源目录匹配规则（逗号分隔 glob，自动注入清单供 Agent 查重，避免把公共复用按钮误报漏切）
                  </label>
                  <input
                    value={(agentCfg.shared_asset_globs ?? DEFAULT_SHARED_GLOBS).join(", ")}
                    onChange={(e) =>
                      setAgentCfg((p) => ({
                        ...p,
                        shared_asset_globs: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      }))
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-1.5 font-mono text-[11px] text-text-primary focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-text-secondary font-medium">
                      基础审核提示词（角色设定与判定准则）
                    </label>
                    <button
                      onClick={async () => {
                        try {
                          const def = await api.getDefaultAgentBasePrompt();
                          setAgentCfg((p) => ({ ...p, base_prompt: def }));
                        } catch {
                          setAgentCfg((p) => ({ ...p, base_prompt: FALLBACK_BASE_PROMPT }));
                        }
                        showToast("info", "已恢复默认基础审核提示词（点击保存生效）");
                      }}
                      className="inline-flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      恢复默认
                    </button>
                  </div>
                  <textarea
                    rows={5}
                    value={agentCfg.base_prompt}
                    onChange={(e) =>
                      setAgentCfg((p) => ({ ...p, base_prompt: e.target.value }))
                    }
                    className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 text-text-primary leading-relaxed focus:outline-none focus:border-indigo-500"
                  />
                  <p className="text-[10.5px] text-text-muted mt-1">
                    文件元信息、像素差异、对比图路径及 JSON 返回结构约束会由系统自动拼接在后面，无需手写。
                  </p>
                </div>

                <div>
                  <label className="block text-text-secondary font-medium mb-1">
                    团队补充规范 Prompt（可选，追加在变更上下文之后）
                  </label>
                  <textarea
                    rows={3}
                    value={agentCfg.custom_prompt}
                    onChange={(e) =>
                      setAgentCfg((p) => ({ ...p, custom_prompt: e.target.value }))
                    }
                    placeholder="例如：重点关注按钮文字是否贴边裁切、尺寸变化是否破坏九宫格拉伸、透明边缘是否有杂色白边..."
                    className="w-full bg-bg-base border border-border-subtle rounded-lg p-2.5 text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* 4. Local Offline PP-OCRv5 Annotation OCR Module */}
              <div className="p-4 rounded-xl bg-bg-base/60 border border-border-subtle space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ScanText className="w-4 h-4 text-emerald-400" />
                    <span className="font-semibold text-text-primary">
                      4. 标注图本地 OCR 引擎（PP-OCRv5 · 离线 ONNX）
                    </span>
                    {ocrStatus && (
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-medium border ${
                          ocrStatus.ready
                            ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                            : "bg-amber-500/15 border-amber-500/40 text-amber-300"
                        }`}
                      >
                        {ocrStatus.ready ? "模型已就绪" : "尚未下载模型"}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => refreshOcrStatus()}
                      disabled={ocrLoadingStatus}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[11px] text-text-secondary cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${ocrLoadingStatus ? "animate-spin" : ""}`} />
                      检查状态
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadOcrModels(false)}
                      disabled={ocrDownloading}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {ocrDownloading ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Download className="w-3 h-3" />
                      )}
                      {ocrDownloading
                        ? "下载中..."
                        : ocrStatus?.ready
                          ? "校验/补齐模型"
                          : "一键下载模型"}
                    </button>
                    <button
                      type="button"
                      onClick={handleTestOcrImage}
                      disabled={ocrTesting || !ocrStatus?.ready}
                      title={ocrStatus?.ready ? "选择任意本地标注图测试识别" : "请先下载 PP-OCRv5 模型"}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-[11px] font-medium cursor-pointer disabled:opacity-40"
                    >
                      {ocrTesting ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Zap className="w-3 h-3" />
                      )}
                      {ocrTesting ? "识别中..." : "选图测试"}
                    </button>
                  </div>
                </div>

                <p className="text-[11px] text-text-muted leading-relaxed">
                  Agent 审核目录或变更批次时，自动用本地 PP-OCRv5 对高分辨率原始参考图/标注图提取精确字面（字号、色值、尺寸、间距、命名）及归一化坐标，并按内容哈希缓存在 SQLite 中，避免多模态大模型看缩放图时漏读或误读小字。
                </p>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-text-primary">
                    <input
                      type="checkbox"
                      checked={ocrCfg.enabled}
                      onChange={(e) => updateOcrCfg({ enabled: e.target.checked })}
                      className="accent-emerald-500"
                    />
                    Agent 审核时自动对参考图 / 标注图执行 PP-OCRv5 原图识别并注入上下文
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer text-text-secondary">
                    <input
                      type="checkbox"
                      checked={ocrCfg.enable_tiling}
                      onChange={(e) => updateOcrCfg({ enable_tiling: e.target.checked })}
                      className="accent-emerald-500"
                    />
                    大图滑窗切片（&gt;{ocrCfg.tile_trigger_px}px 防小字漏检）
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      [
                        "mobile",
                        "PP-OCRv5 Mobile（推荐 · ~21 MB）",
                        "普通办公机 CPU 秒出，中英数字色值稳定，体积轻量",
                      ],
                      [
                        "server",
                        "PP-OCRv5 Server（高精度 · ~165 MB）",
                        "适合超密集小字、复杂渐变花底图或手写批注",
                      ],
                    ] as [OcrModelVariant, string, string][]
                  ).map(([variant, title, desc]) => (
                    <label
                      key={variant}
                      className={`p-2.5 rounded-xl border cursor-pointer ${
                        ocrCfg.variant === variant
                          ? "bg-emerald-600/15 border-emerald-500/60"
                          : "bg-bg-surface/60 border-border-subtle hover:border-border-strong"
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        <input
                          type="radio"
                          name="ocr_model_variant"
                          checked={ocrCfg.variant === variant}
                          onChange={() => updateOcrCfg({ variant })}
                          className="accent-emerald-500"
                        />
                        <span className="font-medium text-text-primary text-[11.5px]">{title}</span>
                      </div>
                      <p className="text-[10.5px] text-text-muted mt-1 leading-snug">{desc}</p>
                    </label>
                  ))}
                </div>

                <div className="grid grid-cols-3 gap-3 items-end">
                  <div className="col-span-2">
                    <label className="block text-text-secondary mb-1">
                      模型保存目录（留空使用默认配置目录）
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        value={ocrCfg.models_dir}
                        onChange={(e) => updateOcrCfg({ models_dir: e.target.value })}
                        placeholder={ocrStatus?.models_dir || "自动存放在应用配置目录/models/pp-ocrv5"}
                        className="flex-1 bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-text-primary"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const picked = await pickDirectory("选择 PP-OCRv5 模型目录");
                          if (picked) updateOcrCfg({ models_dir: picked });
                        }}
                        className="px-2 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary cursor-pointer"
                        title="浏览目录"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-text-secondary mb-1">
                      最低置信度 ({Math.round(ocrCfg.min_confidence * 100)}%)
                    </label>
                    <input
                      type="number"
                      min={0.1}
                      max={0.95}
                      step={0.05}
                      value={ocrCfg.min_confidence}
                      onChange={(e) =>
                        updateOcrCfg({
                          min_confidence: Math.max(
                            0.1,
                            Math.min(0.95, Number(e.target.value) || 0.6),
                          ),
                        })
                      }
                      className="w-full bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-text-primary"
                    />
                  </div>
                </div>

                {ocrStatus && (
                  <div className="p-2.5 rounded-lg bg-bg-surface/70 border border-border-subtle text-[11px] space-y-1.5">
                    <div className="flex items-center justify-between text-text-secondary">
                      <span>
                        已缓存识别图：<strong className="text-text-primary">{ocrStatus.cached_images}</strong> 张
                      </span>
                      {ocrStatus.cached_images > 0 && (
                        <button
                          type="button"
                          onClick={handleClearOcrCache}
                          className="inline-flex items-center gap-1 text-[10.5px] text-rose-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          清空缓存
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {ocrStatus.files.map((f) => (
                        <div
                          key={f.name}
                          className={`px-2 py-1 rounded border font-mono text-[10px] truncate ${
                            f.exists
                              ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-300"
                              : "bg-bg-base border-border-subtle text-text-muted"
                          }`}
                          title={`${f.name} (${formatBytes(f.size_bytes)} / 预期 ${formatBytes(f.expected_bytes)})`}
                        >
                          {f.exists ? "✓" : "○"} {f.role}: {f.exists ? formatBytes(f.size_bytes) : "未下载"}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {ocrTestResult && (
                  <div className="p-3 rounded-lg bg-[#0b0e14] border border-emerald-500/30 space-y-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-emerald-300 font-medium truncate">
                        测试结果：{ocrTestFile.split(/[\\/]/).pop()} ({ocrTestResult.image_width}×
                        {ocrTestResult.image_height} · {ocrTestResult.engine_key} ·{" "}
                        {ocrTestResult.tiled ? "滑窗切片" : "全图"} ·{" "}
                        {(ocrTestResult.duration_ms / 1000).toFixed(2)}s)
                      </span>
                      <span className="text-text-muted shrink-0">
                        共 {ocrTestResult.lines.length} 行
                      </span>
                    </div>
                    <div className="max-h-40 overflow-y-auto space-y-1 font-mono text-[10.5px] text-slate-200">
                      {ocrTestResult.lines.length === 0 ? (
                        <div className="text-text-muted">未检测到超过置信度阈值的文字。</div>
                      ) : (
                        ocrTestResult.lines.map((line, i) => (
                          <div key={i} className="flex items-start gap-2">
                            <span className="text-slate-500 shrink-0 w-6 text-right">{i + 1}.</span>
                            <span className="text-emerald-400/80 shrink-0">
                              [{line.x.toFixed(2)},{line.y.toFixed(2)}]
                            </span>
                            <span className="text-slate-100 break-all flex-1">{line.text}</span>
                            <span className="text-slate-400 shrink-0">
                              {Math.round(line.confidence * 100)}%
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "cli" && (
            <div className="space-y-3">
              <p className="text-text-secondary leading-relaxed">
                <strong className="text-text-primary">artvault-cli.exe</strong> 是与桌面端同源的零依赖原生命令行，共享同一个 SQLite WAL 数据库与 CAS 仓库。未来制作 Unity 资源同步 Skill 时，Agent 可直接调用下方严格 <code className="px-1 py-0.5 rounded bg-bg-elevated font-mono">--json</code> 命令；当 Agent 回写 <code className="px-1 py-0.5 rounded bg-bg-elevated font-mono">synced</code> 状态时，桌面端将在 3 秒内自动刷新显示！
              </p>

              <div className="p-3 rounded-xl bg-bg-base border border-border-subtle flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[10.5px] text-text-muted">CLI 可执行路径</div>
                  <div className="font-mono text-text-primary truncate">{cliBin}</div>
                </div>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(cliBin);
                    showToast("info", "已复制 CLI 路径");
                  }}
                  className="px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary inline-flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Copy className="w-3 h-3" />
                  复制路径
                </button>
              </div>

              <div className="relative">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-text-secondary font-medium">典型 Agent Skill 调用流程示例</span>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(sampleCommands);
                      showToast("info", "已复制全部示例命令");
                    }}
                    className="inline-flex items-center gap-1 text-indigo-400 hover:text-indigo-300 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    一键复制
                  </button>
                </div>
                <pre className="p-3.5 rounded-xl bg-[#090b10] border border-border-subtle text-[11px] font-mono text-slate-200 overflow-x-auto leading-relaxed">
                  {sampleCommands}
                </pre>
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex justify-end gap-2">
          <button
            onClick={() => setSettingsModalOpen(false)}
            className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-secondary cursor-pointer"
          >
            关闭
          </button>
          {tab !== "cli" && (
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
            >
              {saving ? "保存中..." : "保存配置"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
