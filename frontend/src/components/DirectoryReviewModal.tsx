import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  FolderTree,
  Settings2,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";
import { getDirPath, getFileName, isNoiseAsset } from "./assetBrowserUtils";

const REF_KEYWORDS = [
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

function isRefFile(relPath: string): boolean {
  const lower = getFileName(relPath).toLowerCase();
  return REF_KEYWORDS.some((k) => lower.includes(k));
}

export const DirectoryReviewModal: React.FC = () => {
  const {
    directoryReviewModalTarget,
    closeDirectoryReviewModal,
    revisionEntries,
    globalConfig,
    agentBatchState,
    runAgentReviewDirectory,
    setSettingsModalOpen,
  } = useVaultStore();

  const [includeSubdirs, setIncludeSubdirs] = useState(true);
  const [excludeNoise, setExcludeNoise] = useState(true);
  const [skipAlreadyReviewed, setSkipAlreadyReviewed] = useState(true);
  const [extraInstruction, setExtraInstruction] = useState("");

  useEffect(() => {
    if (directoryReviewModalTarget) {
      setIncludeSubdirs(directoryReviewModalTarget.includeSubdirs);
      setExcludeNoise(true);
      setSkipAlreadyReviewed(true);
      setExtraInstruction("");
    }
  }, [directoryReviewModalTarget]);

  const dirPath = directoryReviewModalTarget?.dirPath ?? "";

  const analysis = useMemo(() => {
    if (!directoryReviewModalTarget) {
      return {
        rawTotal: 0,
        noiseCount: 0,
        eligibleCount: 0,
        skippedCount: 0,
        toReviewCount: 0,
        refNames: [] as string[],
        estimatedChunks: 0,
      };
    }
    const inScope = revisionEntries.filter((e) => {
      const d = getDirPath(e.rel_path);
      if (!dirPath) return includeSubdirs || d === "";
      return includeSubdirs ? d === dirPath || d.startsWith(`${dirPath}/`) : d === dirPath;
    });
    const noiseCount = inScope.filter((e) => isNoiseAsset(e.rel_path)).length;
    const eligible = excludeNoise
      ? inScope.filter((e) => !isNoiseAsset(e.rel_path))
      : inScope;
    const skippedCount = skipAlreadyReviewed
      ? eligible.filter((e) => e.agent_review != null).length
      : 0;
    const toReviewCount = eligible.length - skippedCount;
    const refNames = eligible
      .filter((e) => isRefFile(e.rel_path))
      .map((e) => getFileName(e.rel_path));
    const chunkCap = globalConfig?.agent_review?.batch_chunk_size ?? 30;
    const estimatedChunks =
      toReviewCount === 0
        ? 0
        : chunkCap === 0 || (chunkCap > 1 && toReviewCount <= chunkCap)
          ? 1
          : Math.ceil(toReviewCount / Math.max(1, chunkCap));

    return {
      rawTotal: inScope.length,
      noiseCount,
      eligibleCount: eligible.length,
      skippedCount,
      toReviewCount,
      refNames,
      estimatedChunks,
    };
  }, [
    directoryReviewModalTarget,
    revisionEntries,
    dirPath,
    includeSubdirs,
    excludeNoise,
    skipAlreadyReviewed,
    globalConfig?.agent_review?.batch_chunk_size,
  ]);

  useEffect(() => {
    if (!directoryReviewModalTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDirectoryReviewModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [directoryReviewModalTarget, closeDirectoryReviewModal]);

  if (!directoryReviewModalTarget) return null;

  const activeTool = globalConfig?.agent_review?.active_tool ?? "agy";
  const activeModel = globalConfig?.agent_review?.profiles?.[activeTool]?.model || "(默认模型)";
  const applyMode = globalConfig?.agent_review?.apply_mode ?? "suggest_only";
  const applyModeLabel =
    applyMode === "suggest_only"
      ? "仅提供建议（人工确认）"
      : applyMode === "auto_approve_safe"
        ? "低风险自动放行"
        : "全自动应用 AI 判定";

  const handleStart = () => {
    runAgentReviewDirectory({
      dir_path: dirPath,
      include_subdirs: includeSubdirs,
      exclude_noise: excludeNoise,
      skip_already_reviewed: skipAlreadyReviewed,
      extra_instruction: extraInstruction.trim(),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={closeDirectoryReviewModal}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-2xl bg-bg-surface border border-border-subtle shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-violet-600/20 border border-violet-500/40 flex items-center justify-center text-violet-300">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-text-primary">目录级 AI Agent 联合审核</h3>
              <p className="text-[11px] text-text-muted">
                脱离单次 Diff，对整个功能目录做模块完整性与规范验收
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

        {/* Body */}
        <div className="p-5 space-y-4 text-xs">
          {/* Target Dir Box */}
          <div className="p-3 rounded-xl bg-bg-base/80 border border-border-subtle space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-text-secondary font-medium min-w-0">
                <FolderTree className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <span className="font-mono text-text-primary truncate" title={dirPath || "/"}>
                  {dirPath || "(全部根目录)"}
                </span>
              </span>
              <span className="text-[11px] font-mono text-text-muted shrink-0">
                共 {analysis.rawTotal} 项
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 pt-1 text-center">
              <div className="rounded-lg bg-violet-500/10 border border-violet-500/25 py-1.5 px-2">
                <div className="text-[10px] text-violet-300/80">本次送审</div>
                <div className="text-sm font-mono font-bold text-violet-200 mt-0.5">
                  {analysis.toReviewCount}
                </div>
              </div>
              <div className="rounded-lg bg-bg-surface border border-border-subtle py-1.5 px-2">
                <div className="text-[10px] text-text-muted">跳过已审</div>
                <div className="text-sm font-mono font-semibold text-text-secondary mt-0.5">
                  {analysis.skippedCount}
                </div>
              </div>
              <div className="rounded-lg bg-bg-surface border border-border-subtle py-1.5 px-2">
                <div className="text-[10px] text-text-muted">预计分批</div>
                <div className="text-sm font-mono font-semibold text-text-secondary mt-0.5">
                  {analysis.estimatedChunks} 批
                </div>
              </div>
            </div>
          </div>

          {/* Detected Reference/Spec Anchor Files */}
          {analysis.refNames.length > 0 && (
            <div className="px-3 py-2 rounded-xl bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-200 space-y-1">
              <div className="font-medium inline-flex items-center gap-1 text-sky-300">
                <Star className="w-3 h-3" />
                已自动识别目录参考/标注基准图（将优先高清挂载对照查漏切）：
              </div>
              <div className="font-mono text-[10.5px] text-sky-200/90 break-all">
                {analysis.refNames.join(" · ")}
              </div>
            </div>
          )}

          {/* Large Directory Warning */}
          {analysis.toReviewCount > 40 && (
            <div className="px-3 py-2 rounded-xl bg-amber-500/12 border border-amber-500/35 text-[11px] text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                本次送审共 <strong>{analysis.toReviewCount}</strong> 个文件（预计 {analysis.estimatedChunks}{" "}
                批），耗时与模型消耗较高。建议优先选中更细的功能子目录（或保持开启「跳过已审核」）。
              </div>
            </div>
          )}

          {/* Scope Switches */}
          <div className="space-y-2">
            <label className="flex items-center justify-between p-2.5 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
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

            <label className="flex items-center justify-between p-2.5 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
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

            <label className="flex items-center justify-between p-2.5 rounded-lg bg-bg-base/60 border border-border-subtle cursor-pointer">
              <div>
                <div className="font-medium text-text-primary">跳过已有同指纹 AI 审核的文件</div>
                <div className="text-[10.5px] text-text-muted">
                  已跳过的兄弟文件清单与效果图仍会作为只读上下文传入，避免误报漏切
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

          {/* Active Engine Strip */}
          <div className="px-3 py-2 rounded-lg bg-bg-base/50 border border-border-subtle flex items-center justify-between text-[11px] text-text-muted">
            <div className="truncate">
              引擎：<span className="font-mono text-violet-300">{activeTool}</span> ·{" "}
              <span className="font-mono text-text-secondary">{activeModel}</span> · {applyModeLabel}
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
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border-subtle bg-bg-base/40 flex items-center justify-end gap-2">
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
              ? "无可审核文件（可取消跳过已审）"
              : `开始目录 AI 审核 (${analysis.toReviewCount} 项)`}
          </button>
        </div>
      </div>
    </div>
  );
};
