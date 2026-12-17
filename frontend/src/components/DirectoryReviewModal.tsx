import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Brain,
  FolderGit2,
  FolderTree,
  Layers,
  Link2,
  Plus,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import type { DirectoryReviewMode } from "../types";
import { getDirPath, getFileName, isNoiseAsset } from "./assetBrowserUtils";
import { formatEffortBadge, getEffortOptionsForTool } from "./agentEffortUtils";
import {
  detectDirectoryReferences,
  detectSharedAssetDirs,
  estimateModuleChunkCount,
  estimateWorkspaceSubmoduleCount,
  mergeReviewStandard,
  toolSupportsWorkspaceMode,
} from "./directoryReviewUtils";

export const DirectoryReviewModal: React.FC = () => {
  const {
    directoryReviewModalTarget,
    closeDirectoryReviewModal,
    revisionEntries,
    projects,
    activeProjectId,
    globalConfig,
    agentBatchState,
    runAgentReviewDirectory,
    updateAgentReviewConfig,
    setSettingsModalOpen,
    setProjectModalMode,
  } = useVaultStore();

  const [includeSubdirs, setIncludeSubdirs] = useState(true);
  const [excludeNoise, setExcludeNoise] = useState(true);
  const [skipAlreadyReviewed, setSkipAlreadyReviewed] = useState(true);
  const [excludeRefsFromItems, setExcludeRefsFromItems] = useState(true);
  const [reviewMode, setReviewMode] = useState<DirectoryReviewMode>("auto");
  const [extraInstruction, setExtraInstruction] = useState("");
  const [customRefPaths, setCustomRefPaths] = useState<string[] | null>(null);
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [refPickerQuery, setRefPickerQuery] = useState("");
  const [includeLinkedProjects, setIncludeLinkedProjects] = useState(true);
  const [disabledLinkedPaths, setDisabledLinkedPaths] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (directoryReviewModalTarget) {
      setIncludeSubdirs(directoryReviewModalTarget.includeSubdirs);
      setExcludeNoise(true);
      setSkipAlreadyReviewed(!directoryReviewModalTarget.isReReview);
      setExcludeRefsFromItems(true);
      setReviewMode("auto");
      setExtraInstruction("");
      setCustomRefPaths(null);
      setRefPickerOpen(false);
      setRefPickerQuery("");
      setIncludeLinkedProjects(true);
      setDisabledLinkedPaths(new Set());
    }
  }, [directoryReviewModalTarget]);

  const dirPath = directoryReviewModalTarget?.dirPath ?? "";
  const activeTool = globalConfig?.agent_review?.active_tool ?? "agy";
  const activeProfile = globalConfig?.agent_review?.profiles?.[activeTool];
  const activeModel = activeProfile?.model || "(默认模型)";
  const activeEffort = (activeProfile?.reasoning_effort ?? "").trim().toLowerCase();
  const effortOptions = useMemo(() => getEffortOptionsForTool(activeTool), [activeTool]);
  const effortBadge = formatEffortBadge(activeEffort);
  const supportsWorkspace = toolSupportsWorkspaceMode(activeTool);

  const handleQuickChangeEffort = (nextEffort: string) => {
    const agentCfg = globalConfig?.agent_review;
    if (!agentCfg) return;
    const clean = nextEffort.trim().toLowerCase();
    if (clean === activeEffort) return;
    updateAgentReviewConfig({
      ...agentCfg,
      profiles: {
        ...agentCfg.profiles,
        [activeTool]: {
          ...(agentCfg.profiles[activeTool] ?? {
            executable_path: "",
            model: "",
            reasoning_effort: "",
            extra_args: "",
          }),
          reasoning_effort: clean,
        },
      },
    });
  };

  const effectiveWorkspace =
    reviewMode === "workspace"
      ? supportsWorkspace
      : reviewMode === "chunked"
        ? false
        : supportsWorkspace;

  const scopeData = useMemo(() => {
    if (!directoryReviewModalTarget) {
      return {
        rawTotal: 0,
        noiseCount: 0,
        eligible: [] as typeof revisionEntries,
        autoDetected: {
          refs: [] as typeof revisionEntries,
          inheritedPaths: new Set<string>(),
          parentDir: null as string | null,
          candidatePool: [] as typeof revisionEntries,
        },
      };
    }
    const inScope = revisionEntries.filter((e) => {
      const d = getDirPath(e.rel_path);
      if (!dirPath) return includeSubdirs || d === "";
      return includeSubdirs ? d === dirPath || d.startsWith(`${dirPath}/`) : d === dirPath;
    });
    const noiseCount = inScope.filter((e) => isNoiseAsset(e.rel_path)).length;
    const eligible = excludeNoise ? inScope.filter((e) => !isNoiseAsset(e.rel_path)) : inScope;
    const autoDetected = detectDirectoryReferences(dirPath, eligible, revisionEntries);
    return {
      rawTotal: inScope.length,
      noiseCount,
      eligible,
      autoDetected,
    };
  }, [directoryReviewModalTarget, revisionEntries, dirPath, includeSubdirs, excludeNoise]);

  // Reset custom ref edits when scope switches (includeSubdirs / excludeNoise) change
  useEffect(() => {
    setCustomRefPaths(null);
  }, [dirPath, includeSubdirs, excludeNoise]);

  const entryByPath = useMemo(() => {
    const map = new Map<string, (typeof revisionEntries)[number]>();
    for (const e of revisionEntries) {
      map.set(e.rel_path, e);
    }
    return map;
  }, [revisionEntries]);

  const selectedRefPaths = useMemo(() => {
    if (customRefPaths !== null) return customRefPaths;
    return scopeData.autoDetected.refs.map((e) => e.rel_path);
  }, [customRefPaths, scopeData.autoDetected.refs]);

  const selectedRefSet = useMemo(() => new Set(selectedRefPaths), [selectedRefPaths]);

  const eligiblePathSet = useMemo(
    () => new Set(scopeData.eligible.map((e) => e.rel_path)),
    [scopeData.eligible],
  );

  const selectedRefEntries = useMemo(
    () =>
      selectedRefPaths
        .map((p) => entryByPath.get(p))
        .filter((e): e is (typeof revisionEntries)[number] => Boolean(e)),
    [selectedRefPaths, entryByPath],
  );

  const inheritedSelectedCount = useMemo(
    () => selectedRefPaths.filter((p) => !eligiblePathSet.has(p)).length,
    [selectedRefPaths, eligiblePathSet],
  );

  const sharedAssetPreview = useMemo(() => {
    const activeProject = projects.find((p) => p.id === activeProjectId);
    const projectGlobs = activeProject?.config?.ai_shared_asset_globs ?? [];
    const effectiveGlobs =
      projectGlobs.length > 0
        ? projectGlobs
        : (globalConfig?.agent_review?.shared_asset_globs ?? []);
    const excluded = new Set<string>([...eligiblePathSet, ...selectedRefSet]);
    return {
      isProjectOverride: projectGlobs.length > 0,
      globs: effectiveGlobs,
      ...detectSharedAssetDirs(revisionEntries, excluded, effectiveGlobs),
    };
  }, [
    projects,
    activeProjectId,
    globalConfig?.agent_review?.shared_asset_globs,
    revisionEntries,
    eligiblePathSet,
    selectedRefSet,
  ]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );
  const reviewStandard = useMemo(
    () => mergeReviewStandard(activeProject?.config?.review_standard),
    [activeProject?.config?.review_standard],
  );

  const configuredLinkedProjects = useMemo(() => {
    return (activeProject?.config?.linked_projects ?? []).filter(
      (lp) => lp.ai_readonly !== false && lp.path.trim() !== "",
    );
  }, [activeProject]);

  const activeLinkedPaths = useMemo(() => {
    if (!includeLinkedProjects) return [];
    return configuredLinkedProjects
      .map((lp) => lp.path.trim())
      .filter((p) => !disabledLinkedPaths.has(p));
  }, [includeLinkedProjects, configuredLinkedProjects, disabledLinkedPaths]);

  const analysis = useMemo(() => {
    const nonRefSlices = excludeRefsFromItems
      ? scopeData.eligible.filter((e) => !selectedRefSet.has(e.rel_path))
      : scopeData.eligible;
    const fellBackToAll = excludeRefsFromItems && nonRefSlices.length === 0 && scopeData.eligible.length > 0;
    const sliceCandidates = fellBackToAll ? scopeData.eligible : nonRefSlices;

    const skippedCount = skipAlreadyReviewed
      ? sliceCandidates.filter((e) => e.agent_review != null).length
      : 0;
    const toReviewEntries = skipAlreadyReviewed
      ? sliceCandidates.filter((e) => e.agent_review == null)
      : sliceCandidates;
    const toReviewCount = toReviewEntries.length;

    const chunkCap = globalConfig?.agent_review?.batch_chunk_size ?? 30;
    const estimatedSubmodules = effectiveWorkspace
      ? estimateWorkspaceSubmoduleCount(dirPath, toReviewEntries, selectedRefEntries.length)
      : 0;
    const estimatedChunks = effectiveWorkspace
      ? estimatedSubmodules
      : estimateModuleChunkCount(toReviewEntries, chunkCap);

    return {
      rawTotal: scopeData.rawTotal,
      noiseCount: scopeData.noiseCount,
      sliceCandidateCount: sliceCandidates.length,
      skippedCount,
      toReviewCount,
      estimatedSubmodules,
      estimatedChunks,
      fellBackToAll,
    };
  }, [
    scopeData,
    dirPath,
    selectedRefEntries.length,
    selectedRefSet,
    excludeRefsFromItems,
    skipAlreadyReviewed,
    effectiveWorkspace,
    globalConfig?.agent_review?.batch_chunk_size,
  ]);

  const addableCandidates = useMemo(() => {
    const q = refPickerQuery.trim().toLowerCase();
    return scopeData.autoDetected.candidatePool.filter((e) => {
      if (selectedRefSet.has(e.rel_path)) return false;
      if (!q) return true;
      return e.rel_path.toLowerCase().includes(q);
    });
  }, [scopeData.autoDetected.candidatePool, selectedRefSet, refPickerQuery]);

  useEffect(() => {
    if (!directoryReviewModalTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDirectoryReviewModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [directoryReviewModalTarget, closeDirectoryReviewModal]);

  if (!directoryReviewModalTarget) return null;

  const applyMode = globalConfig?.agent_review?.apply_mode ?? "suggest_only";
  const applyModeLabel =
    applyMode === "suggest_only"
      ? "仅提供建议（人工确认）"
      : applyMode === "auto_approve_safe"
        ? "低风险自动放行"
        : "全自动应用 AI 判定";

  const handleRemoveRef = (relPath: string) => {
    setCustomRefPaths(selectedRefPaths.filter((p) => p !== relPath));
  };

  const handleAddRef = (relPath: string) => {
    if (selectedRefSet.has(relPath)) return;
    setCustomRefPaths([...selectedRefPaths, relPath]);
  };

  const handleStart = () => {
    runAgentReviewDirectory({
      dir_path: dirPath,
      include_subdirs: includeSubdirs,
      exclude_noise: excludeNoise,
      skip_already_reviewed: skipAlreadyReviewed,
      extra_instruction: extraInstruction.trim(),
      review_mode: reviewMode,
      reference_paths: selectedRefPaths,
      exclude_references_from_items: excludeRefsFromItems,
      include_linked_projects: includeLinkedProjects && activeLinkedPaths.length > 0,
      linked_project_paths:
        configuredLinkedProjects.length > 0 ? activeLinkedPaths : null,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={closeDirectoryReviewModal}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl max-h-[90vh] rounded-2xl bg-bg-surface border border-border-subtle shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-violet-600/20 border border-violet-500/40 flex items-center justify-center text-violet-300">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-text-primary">目录级 AI Agent 联合审核</h3>
                {directoryReviewModalTarget.isReReview && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-500/15 text-amber-300 border border-amber-500/30">
                    重审模式
                  </span>
                )}
              </div>
              <p className="text-[11px] text-text-muted">
                挂载真实目录树与配套基准图，对功能模块做整体完整性、漏切与规范验收
              </p>
            </div>
          </div>
          <button
            onClick={closeDirectoryReviewModal}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="p-5 space-y-3.5 text-xs overflow-y-auto flex-1">
          {/* Target Dir & 3-Metric Summary */}
          <div className="p-3 rounded-xl bg-bg-base/80 border border-border-subtle space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-text-secondary font-medium min-w-0">
                <FolderTree className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <span className="font-mono text-text-primary truncate" title={dirPath || "/"}>
                  {dirPath || "(全部根目录)"}
                </span>
              </span>
              <span className="text-[11px] font-mono text-text-muted shrink-0">
                目录共 {analysis.rawTotal} 项
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 pt-1 text-center">
              <div className="rounded-lg bg-violet-500/10 border border-violet-500/25 py-1.5 px-2">
                <div className="text-[10px] text-violet-300/80">待审切图</div>
                <div className="text-sm font-mono font-bold text-violet-200 mt-0.5">
                  {analysis.toReviewCount}
                </div>
                <div className="text-[9.5px] text-text-muted truncate">
                  {analysis.skippedCount > 0 ? `已跳过 ${analysis.skippedCount} 项` : `共 ${analysis.sliceCandidateCount} 项切图`}
                </div>
              </div>
              <div className="rounded-lg bg-sky-500/10 border border-sky-500/25 py-1.5 px-2">
                <div className="text-[10px] text-sky-300/80">核验基准图</div>
                <div className="text-sm font-mono font-bold text-sky-200 mt-0.5">
                  {selectedRefEntries.length}
                </div>
                <div className="text-[9.5px] text-text-muted truncate">
                  {inheritedSelectedCount > 0
                    ? `含 ${inheritedSelectedCount} 张父目录继承`
                    : excludeRefsFromItems && !analysis.fellBackToAll
                      ? "仅作核验依据"
                      : "计入待审清单"}
                </div>
              </div>
              <div className="rounded-lg bg-bg-surface border border-border-subtle py-1.5 px-2">
                <div className="text-[10px] text-text-muted">执行方式</div>
                <div className="text-xs font-semibold text-emerald-300 mt-1 truncate">
                  {effectiveWorkspace
                    ? analysis.estimatedSubmodules > 1
                      ? `并发工作区 (${analysis.estimatedSubmodules} 模块)`
                      : "工作区自主探索"
                    : `按模块分批 (${analysis.estimatedChunks})`}
                </div>
                <div className="text-[9.5px] text-text-muted truncate">
                  {effectiveWorkspace
                    ? analysis.estimatedSubmodules > 1
                      ? `${Math.min(reviewStandard.parallel_submodule_workers, analysis.estimatedSubmodules)} 路并发 · 增量落库`
                      : "单会话 · 全局上下文"
                    : "每批带齐本模块基准图"}
                </div>
              </div>
            </div>
          </div>

          {/* Execution Mode Selector */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-text-secondary">执行模式</span>
              <span className="text-[10.5px] text-text-muted">
                {effectiveWorkspace
                  ? "像代码 Agent 一样挂载真实目录树，AI 自己翻看基准图与切图"
                  : "按子目录隔离分批，每批自动附带该模块的全部基准图"}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  {
                    id: "auto" as const,
                    label: "自动 (推荐)",
                    sub: supportsWorkspace ? "→ 工作区单会话" : "→ 按模块分批",
                    icon: Sparkles,
                    disabled: false,
                  },
                  {
                    id: "workspace" as const,
                    label: "工作区自主探索",
                    sub: supportsWorkspace ? "Codex/Claude/Agy" : "当前工具不支持",
                    icon: FolderGit2,
                    disabled: !supportsWorkspace,
                  },
                  {
                    id: "chunked" as const,
                    label: "按模块分批",
                    sub: "多批隔离 · 省单次上下文",
                    icon: Layers,
                    disabled: false,
                  },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                const active = reviewMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={opt.disabled}
                    onClick={() => setReviewMode(opt.id)}
                    className={`p-2 rounded-lg border text-left transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      active
                        ? "bg-violet-600/18 border-violet-500/60 text-violet-100"
                        : "bg-bg-base/60 border-border-subtle text-text-secondary hover:bg-bg-hover/60"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-medium text-[11px]">
                      <Icon className={`w-3.5 h-3.5 ${active ? "text-violet-300" : "text-text-muted"}`} />
                      <span className="truncate">{opt.label}</span>
                    </div>
                    <div className="text-[10px] text-text-muted mt-0.5 truncate">{opt.sub}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Interactive Reference / Spec Anchor Images Panel */}
          <div className="rounded-xl bg-sky-500/8 border border-sky-500/25 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="font-medium inline-flex items-center gap-1.5 text-[11px] text-sky-300">
                <Star className="w-3.5 h-3.5 shrink-0" />
                <span>
                  核验基准图（效果图 / 标注图 / 示意图 · {selectedRefEntries.length} 张）
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {customRefPaths !== null && (
                  <button
                    type="button"
                    onClick={() => setCustomRefPaths(null)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-bg-surface/80 hover:bg-bg-hover border border-border-subtle text-[10px] text-text-secondary cursor-pointer"
                    title="恢复自动识别结果"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    重置
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setRefPickerOpen((v) => !v)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-[10.5px] text-sky-200 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  手动添加
                </button>
              </div>
            </div>

            {selectedRefEntries.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-0.5">
                {selectedRefEntries.map((ref) => {
                  const isInherited = !eligiblePathSet.has(ref.rel_path);
                  const dim = ref.meta?.image
                    ? `${ref.meta.image.width}×${ref.meta.image.height}`
                    : "";
                  return (
                    <span
                      key={ref.rel_path}
                      title={ref.rel_path}
                      className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-bg-surface/90 border border-sky-500/35 text-[10.5px] text-sky-100 max-w-full"
                    >
                      {isInherited && (
                        <span className="px-1 py-0 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[9px] shrink-0">
                          父目录
                        </span>
                      )}
                      <span className="font-mono truncate max-w-[230px]">
                        {getFileName(ref.rel_path)}
                      </span>
                      {dim && <span className="text-[9.5px] text-text-muted shrink-0">{dim}</span>}
                      <button
                        type="button"
                        onClick={() => handleRemoveRef(ref.rel_path)}
                        className="p-0.5 rounded hover:bg-rose-500/25 text-text-muted hover:text-rose-300 cursor-pointer shrink-0"
                        title="移出基准图（改按普通切图处理）"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : (
              <div className="px-2.5 py-2 rounded-lg bg-amber-500/12 border border-amber-500/35 text-[11px] text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  未自动检测到效果图 / 标注图 / 示意图，本次将仅按切图规范与命名一致性核验。若设计稿使用了其他命名或位于父目录，请点击右上角「手动添加」。
                </div>
              </div>
            )}

            {/* Inline searchable reference picker */}
            {refPickerOpen && (
              <div className="mt-1 p-2 rounded-lg bg-bg-base/90 border border-border-subtle space-y-1.5">
                <div className="relative">
                  <Search className="w-3 h-3 text-text-muted absolute left-2 top-1/2 -translate-y-1/2" />
                  <input
                    value={refPickerQuery}
                    onChange={(e) => setRefPickerQuery(e.target.value)}
                    placeholder="搜索当前目录或父目录的图片作为核验基准图..."
                    className="w-full bg-bg-surface border border-border-subtle rounded-md pl-7 pr-2 py-1 text-[11px] text-text-primary focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div className="max-h-32 overflow-y-auto space-y-0.5">
                  {addableCandidates.length === 0 ? (
                    <div className="text-[10.5px] text-text-muted py-1.5 text-center">
                      没有更多可选图片
                    </div>
                  ) : (
                    addableCandidates.slice(0, 40).map((cand) => {
                      const isParent = !eligiblePathSet.has(cand.rel_path);
                      const dim = cand.meta?.image
                        ? `${cand.meta.image.width}×${cand.meta.image.height}`
                        : "";
                      return (
                        <button
                          key={cand.rel_path}
                          type="button"
                          onClick={() => handleAddRef(cand.rel_path)}
                          className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded hover:bg-sky-500/15 text-left text-[10.5px] cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            <Plus className="w-3 h-3 text-sky-400 shrink-0" />
                            {isParent && (
                              <span className="px-1 rounded bg-emerald-500/20 text-emerald-300 text-[9px] shrink-0">
                                父目录
                              </span>
                            )}
                            <span className="font-mono text-text-primary truncate" title={cand.rel_path}>
                              {cand.rel_path}
                            </span>
                          </span>
                          {dim && <span className="text-[9.5px] font-mono text-text-muted shrink-0">{dim}</span>}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Matched Shared / Public Asset Directories (Auto-Mounted Read-Only) */}
          <div className="px-3 py-2 rounded-xl bg-emerald-500/8 border border-emerald-500/25 text-[11px] flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-emerald-300 font-medium">
                <FolderGit2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  公共复用目录（
                  {effectiveWorkspace ? "将随工作区只读挂载，AI 按需看图查重" : "已注入查重清单"}
                  ）
                </span>
              </div>
              {sharedAssetPreview.dirs.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {sharedAssetPreview.dirs.slice(0, 6).map((d) => (
                    <span
                      key={d.dirPath}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-bg-surface/90 border border-emerald-500/30 font-mono text-[10px] text-emerald-100"
                    >
                      <span>{d.dirPath}</span>
                      <span className="text-emerald-300/80">{d.count} 项</span>
                    </span>
                  ))}
                  {sharedAssetPreview.dirs.length > 6 && (
                    <span className="text-[10px] text-text-muted self-center">
                      等共 {sharedAssetPreview.totalFiles} 项
                    </span>
                  )}
                </div>
              ) : (
                <div className="text-[10.5px] text-text-muted mt-0.5">
                  未命中公共资源目录（当前规则：{sharedAssetPreview.globs.join(", ") || "未配置"}）
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                closeDirectoryReviewModal();
                setSettingsModalOpen(true, "agent");
              }}
              className="shrink-0 text-[10.5px] text-emerald-300 hover:text-emerald-200 underline underline-offset-2 cursor-pointer"
              title="前往全局设置编辑 shared_asset_globs 公共资源匹配规则"
            >
              规则配置
            </button>
          </div>

          {/* Active Acceptance Standard & Standardized Export Summary Strip */}
          <div className="px-3 py-2 rounded-xl bg-amber-500/8 border border-amber-500/25 text-[11px] flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-1.5 text-amber-200 font-medium flex-wrap">
                <ShieldCheck className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>已启用结构化切图验收标准与确定性前置体检</span>
                {reviewStandard.auto_export_bundle && (
                  <span className="px-1.5 py-0 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 text-[9.5px]">
                    自动导出 HTML + 标注切图
                  </span>
                )}
              </div>
              <div className="text-[10.5px] text-text-muted leading-relaxed">
                <span className="text-rose-300 font-medium">P0</span>：
                {[
                  reviewStandard.check_missing_slices && "漏切",
                  reviewStandard.check_wrong_or_broken_slices && "差异/错切/破损",
                ]
                  .filter(Boolean)
                  .join("·") || "未启用"}{" "}
                ｜ <span className="text-amber-300 font-medium">P1</span>：
                {[
                  reviewStandard.check_edge_clipping_0px && "0px贴边",
                  reviewStandard.check_naming_typos && "拼写",
                  reviewStandard.check_excessive_transparency &&
                    `透明≥${reviewStandard.transparent_waste_threshold_pct}%`,
                  reviewStandard.check_nine_slice_friendly && "九宫格",
                  reviewStandard.check_font_spec_baked_text_conflict && "程序字/切图冲突",
                ]
                  .filter(Boolean)
                  .join("·") || "未启用"}{" "}
                ｜ <span className="text-emerald-300">已静默</span>：
                {[
                  reviewStandard.ignore_ui_logic_and_button_states && "按钮逻辑",
                  reviewStandard.ignore_reference_sheet_defects && "基准图瑕疵",
                  reviewStandard.ignore_i18n_baked_text && "纯多语言烤字",
                  reviewStandard.ignore_design_spec_copy_diffs && "策划文案差异",
                  reviewStandard.ignore_code_solvable_effects && "程序可解效果",
                ]
                  .filter(Boolean)
                  .join("·") || "无"}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                closeDirectoryReviewModal();
                setProjectModalMode("edit", "ai");
              }}
              className="shrink-0 text-[10.5px] text-amber-300 hover:text-amber-200 underline underline-offset-2 cursor-pointer"
            >
              调整标准
            </button>
          </div>

          {/* Linked External Reference Projects (Read-Only AI Context) */}
          <div className="px-3 py-2 rounded-xl bg-indigo-500/8 border border-indigo-500/25 text-[11px] flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <label className="inline-flex items-center gap-1.5 text-indigo-300 font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeLinkedProjects && configuredLinkedProjects.length > 0}
                    disabled={configuredLinkedProjects.length === 0}
                    onChange={(e) => setIncludeLinkedProjects(e.target.checked)}
                    className="w-3.5 h-3.5 accent-indigo-500 cursor-pointer disabled:opacity-40"
                  />
                  <Link2 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    关联参考工程（AI 只读查阅代码 / 规范
                    {configuredLinkedProjects.length > 0
                      ? ` · 已启用 ${activeLinkedPaths.length}/${configuredLinkedProjects.length}`
                      : ""}
                    ）
                  </span>
                </label>
              </div>
              {configuredLinkedProjects.length > 0 ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {configuredLinkedProjects.map((lp) => {
                    const p = lp.path.trim();
                    const enabled = includeLinkedProjects && !disabledLinkedPaths.has(p);
                    return (
                      <button
                        key={p}
                        type="button"
                        onClick={() => {
                          if (!includeLinkedProjects) {
                            setIncludeLinkedProjects(true);
                            setDisabledLinkedPaths(new Set());
                            return;
                          }
                          setDisabledLinkedPaths((prev) => {
                            const next = new Set(prev);
                            if (next.has(p)) next.delete(p);
                            else next.add(p);
                            return next;
                          });
                        }}
                        title={`${p}${lp.note ? `\n${lp.note}` : ""}\n点击切换本次是否提供给 AI 只读参考`}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-mono text-[10px] transition cursor-pointer ${
                          enabled
                            ? "bg-indigo-500/20 border-indigo-400/45 text-indigo-100"
                            : "bg-bg-surface/60 border-border-subtle text-text-muted line-through opacity-65"
                        }`}
                      >
                        <span className="truncate max-w-[180px]">{lp.name || p}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="text-[10.5px] text-text-muted mt-0.5">
                  尚未关联客户端代码或规范工程，点击右侧「管理关联」添加
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                closeDirectoryReviewModal();
                setProjectModalMode("edit", "linked");
              }}
              className="shrink-0 text-[10.5px] text-indigo-300 hover:text-indigo-200 underline underline-offset-2 cursor-pointer"
              title="前往项目设置管理关联参考工程"
            >
              管理关联
            </button>
          </div>

          {/* Vision Proxy Compatibility Notice for agy-tui models */}
          {activeTool === "agy" &&
            globalConfig?.agent_review?.attach_images !== false &&
            activeModel.toLowerCase().includes("agy-tui/") && (
              <div className="px-3 py-2 rounded-xl bg-rose-500/12 border border-rose-500/35 text-[11px] text-rose-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div>
                  当前模型 <strong className="font-mono">{activeModel}</strong> 走的是{" "}
                  <code className="px-1 rounded bg-black/25">agy-tui</code> 代理通道，该通道会在工具读图时省略图片像素，导致无法做真正的画面级视觉核验。建议在顶部快捷切换为支持自主看图的{" "}
                  <strong>Codex</strong> 或其他支持多模态视觉的模型后再送审。
                </div>
              </div>
            )}

          {/* Large Directory Warning */}
          {analysis.toReviewCount > 80 && (
            <div className="px-3 py-2 rounded-xl bg-amber-500/12 border border-amber-500/35 text-[11px] text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                本次待审切图共 <strong>{analysis.toReviewCount}</strong> 项，工作区自主审阅耗时与 Token 消耗较高；建议优先按功能模块子目录逐个送审，以获得最细致的视觉核验质量。
              </div>
            </div>
          )}

          {/* Scope & Behavior Switches */}
          <div className="space-y-1.5">
            <label className="flex items-center justify-between p-2 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
              <div>
                <div className="font-medium text-text-primary">包含子目录</div>
                <div className="text-[10.5px] text-text-muted">
                  关闭后仅审核当前目录直属文件，不递归子文件夹
                </div>
              </div>
              <input
                type="checkbox"
                checked={includeSubdirs}
                onChange={(e) => setIncludeSubdirs(e.target.checked)}
                className="w-4 h-4 accent-indigo-500 cursor-pointer"
              />
            </label>

            <label className="flex items-center justify-between p-2 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
              <div>
                <div className="font-medium text-text-primary">
                  基准图仅作核验依据（不计入待审切图配额）
                </div>
                <div className="text-[10.5px] text-text-muted">
                  效果图/标注图只用于对照查漏切，不对它们生成切图级尺寸/命名告警
                </div>
              </div>
              <input
                type="checkbox"
                checked={excludeRefsFromItems}
                onChange={(e) => setExcludeRefsFromItems(e.target.checked)}
                className="w-4 h-4 accent-indigo-500 cursor-pointer"
              />
            </label>

            <label className="flex items-center justify-between p-2 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
              <div>
                <div className="font-medium text-text-primary">
                  自动排除非美术杂项{" "}
                  {analysis.noiseCount > 0 && (
                    <span className="text-[10.5px] font-mono text-text-muted">
                      ({analysis.noiseCount} 个 .meta/.mat 等)
                    </span>
                  )}
                </div>
                <div className="text-[10.5px] text-text-muted">
                  跳过 Unity .meta / .mat / .asset 等工程杂项，节省上下文
                </div>
              </div>
              <input
                type="checkbox"
                checked={excludeNoise}
                onChange={(e) => setExcludeNoise(e.target.checked)}
                className="w-4 h-4 accent-indigo-500 cursor-pointer"
              />
            </label>

            <label className="flex items-center justify-between p-2 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
              <div>
                <div className="font-medium text-text-primary">跳过已有同指纹 AI 审核的文件</div>
                <div className="text-[10.5px] text-text-muted">
                  {directoryReviewModalTarget.isReReview
                    ? "当前从「重审」进入，已默认关闭此项以全量重审；可按需重新勾选"
                    : "已跳过的兄弟文件清单与基准图仍会作为只读上下文传入，避免误报漏切"}
                </div>
              </div>
              <input
                type="checkbox"
                checked={skipAlreadyReviewed}
                onChange={(e) => setSkipAlreadyReviewed(e.target.checked)}
                className="w-4 h-4 accent-indigo-500 cursor-pointer"
              />
            </label>
          </div>

          {/* Optional Per-Run Extra Instruction */}
          <div>
            <label className="block text-[11px] font-medium text-text-secondary mb-1">
              本次目录审核临时补充要求（选填，不影响全局提示词）
            </label>
            <input
              value={extraInstruction}
              onChange={(e) => setExtraInstruction(e.target.value)}
              placeholder="例如：重点核对按钮普通/按下/选中状态是否齐全、检查命名拼写与标注尺寸..."
              className="w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-2 text-xs text-text-primary focus:outline-none focus:border-indigo-500"
            />
          </div>

          {/* Active Engine & Quick Reasoning Effort Strip */}
          <div className="px-3 py-2 rounded-lg bg-bg-base/50 border border-border-subtle space-y-2 text-[11px] text-text-muted">
            <div className="flex items-center justify-between gap-2">
              <div className="truncate">
                引擎：<span className="font-mono text-violet-300">{activeTool}</span> ·{" "}
                <span className="font-mono text-text-secondary">{activeModel}</span>
                {effortBadge && (
                  <span className="ml-1.5 px-1.5 py-0 rounded bg-violet-500/20 text-violet-200 border border-violet-500/35 font-mono text-[10px]">
                    思考: {effortBadge}
                  </span>
                )}{" "}
                · {applyModeLabel}
              </div>
              <button
                onClick={() => {
                  closeDirectoryReviewModal();
                  setSettingsModalOpen(true, "agent");
                }}
                className="shrink-0 inline-flex items-center gap-1 text-indigo-400 hover:text-indigo-300 cursor-pointer ml-2"
              >
                <Settings2 className="w-3 h-3" />
                切换
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-border-subtle/60">
              <span className="inline-flex items-center gap-1 text-[10.5px] text-text-muted shrink-0">
                <Brain className="w-3 h-3 text-violet-400" />
                思考强度
              </span>
              <div className="flex flex-wrap justify-end gap-1">
                {effortOptions.map((opt) => {
                  const selected = activeEffort === opt.value;
                  return (
                    <button
                      key={opt.value || "default"}
                      type="button"
                      onClick={() => handleQuickChangeEffort(opt.value)}
                      title={opt.tip}
                      className={`px-2 py-0.5 rounded-md text-[10.5px] font-medium transition cursor-pointer border ${
                        selected
                          ? "bg-violet-600/28 border-violet-500/55 text-violet-100"
                          : "bg-bg-surface/70 border-border-subtle/70 text-text-muted hover:text-text-primary hover:bg-bg-hover"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border-subtle bg-bg-base/40 flex items-center justify-end gap-2 shrink-0">
          <button
            onClick={closeDirectoryReviewModal}
            className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-secondary cursor-pointer"
          >
            取消
          </button>
          <button
            onClick={handleStart}
            disabled={analysis.toReviewCount === 0 || Boolean(agentBatchState)}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-45 text-white text-xs font-medium shadow-sm shadow-violet-600/30 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {analysis.toReviewCount === 0
              ? "无可审核切图（可取消跳过已审）"
              : effectiveWorkspace
                ? analysis.estimatedSubmodules > 1
                  ? `启动并发工作区审核 (${analysis.estimatedSubmodules} 模块 · ${analysis.toReviewCount} 切图)`
                  : `挂载工作区并开始审核 (${analysis.toReviewCount} 切图 · ${selectedRefEntries.length} 基准图)`
                : `开始按模块审核 (${analysis.toReviewCount} 切图 · ${analysis.estimatedChunks} 批)`}
          </button>
        </div>
      </div>
    </div>
  );
};
