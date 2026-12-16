import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ClipboardCopy,
  Clock,
  FolderTree,
  History,
  ListChecks,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { api, formatDateTime } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { DirectoryAgentReviewRecord } from "../types";

export function buildArtistFeedbackText(rec: DirectoryAgentReviewRecord): string {
  const dirLabel = rec.dir_path || "(根目录)";
  if (rec.art_feedback.trim()) {
    return `【美术资源验收反馈 - ${dirLabel}】\n${rec.art_feedback.trim()}`;
  }
  const lines: string[] = [`【美术资源验收反馈 - ${dirLabel}】`, `总评：${rec.summary}`];
  if (rec.missing_assets.length > 0) {
    lines.push("", "1. 疑似漏切 / 缺失元件：");
    rec.missing_assets.forEach((m, i) => lines.push(`   ${i + 1}) ${m}`));
  }
  if (rec.consistency_issues.length > 0) {
    lines.push("", "2. 成套与命名一致性问题：");
    rec.consistency_issues.forEach((c, i) => lines.push(`   ${i + 1}) ${c}`));
  }
  if (rec.recommendations.length > 0) {
    lines.push("", "3. 建议事项：");
    rec.recommendations.forEach((r, i) => lines.push(`   ${i + 1}) ${r}`));
  }
  return lines.join("\n");
}

export const DirectoryReportModal: React.FC = () => {
  const {
    activeProjectId,
    directoryReportModalDir,
    directoryReviews,
    closeDirectoryReportModal,
    openDirectoryReviewModal,
    showToast,
  } = useVaultStore();

  const [historyList, setHistoryList] = useState<DirectoryAgentReviewRecord[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);

  useEffect(() => {
    if (directoryReportModalDir === null || !activeProjectId) {
      setHistoryList([]);
      setSelectedId(null);
      return;
    }
    const seed = directoryReviews[directoryReportModalDir];
    if (seed) {
      setHistoryList([seed]);
      setSelectedId(seed.id);
    }
    let cancelled = false;
    api
      .getDirectoryAgentReviewHistory(activeProjectId, directoryReportModalDir, 15)
      .then((list) => {
        if (cancelled) return;
        if (list.length > 0) {
          setHistoryList(list);
          setSelectedId(list[0].id);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, directoryReportModalDir, directoryReviews]);

  useEffect(() => {
    if (directoryReportModalDir === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDirectoryReportModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [directoryReportModalDir, closeDirectoryReportModal]);

  if (directoryReportModalDir === null) return null;

  const activeRec =
    historyList.find((r) => r.id === selectedId) ??
    historyList[0] ??
    directoryReviews[directoryReportModalDir] ??
    null;

  if (!activeRec) {
    return null;
  }

  const feedbackText = buildArtistFeedbackText(activeRec);
  const verdictBadge =
    activeRec.overall_verdict === "approve"
      ? {
          text: "整目录通过",
          cls: "bg-emerald-500/20 border-emerald-500/40 text-emerald-300",
        }
      : activeRec.overall_verdict === "ignore"
        ? {
            text: "建议忽略",
            cls: "bg-slate-500/20 border-slate-500/40 text-slate-300",
          }
        : {
            text: "需复核 / 有待整改",
            cls: "bg-amber-500/20 border-amber-500/45 text-amber-300",
          };

  const riskBadge =
    activeRec.overall_risk === "high"
      ? "bg-rose-500/20 text-rose-300 border-rose-500/40"
      : activeRec.overall_risk === "medium"
        ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
        : "bg-emerald-500/15 text-emerald-300 border-emerald-500/35";

  const handleCopyFeedback = () => {
    navigator.clipboard.writeText(feedbackText);
    showToast("success", "已复制目录整改反馈单，可直接粘贴发给美术");
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={closeDirectoryReportModal}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[86vh] rounded-2xl bg-bg-surface border border-border-subtle shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <Bot className="w-4 h-4 text-violet-400 shrink-0" />
              <h3 className="text-sm font-semibold text-text-primary">目录 AI 验收报告</h3>
              <span className={`px-2 py-0.5 rounded-full border text-[10.5px] font-medium ${verdictBadge.cls}`}>
                {verdictBadge.text}
              </span>
              <span className={`px-1.5 py-0.5 rounded-full border text-[10px] font-mono ${riskBadge}`}>
                risk: {activeRec.overall_risk}
              </span>
            </div>
            <div className="mt-1 flex items-center gap-2 flex-wrap text-[11px] text-text-muted">
              <span className="inline-flex items-center gap-1 font-mono text-text-secondary">
                <FolderTree className="w-3 h-3 text-indigo-400" />
                {activeRec.dir_path || "(根目录)"}
                {activeRec.include_subdirs ? " (含子目录)" : " (仅当前层)"}
              </span>
              <span>·</span>
              <span className="font-mono">
                {activeRec.tool}/{activeRec.model}
              </span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Clock className="w-3 h-3" />
                {formatDateTime(activeRec.created_at)}
              </span>
            </div>
          </div>

          <button
            onClick={closeDirectoryReportModal}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* History switcher + Run metrics */}
        <div className="px-5 py-2 border-b border-border-subtle bg-bg-base/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-3 font-mono text-text-secondary">
            <span>目录文件：{activeRec.item_count}</span>
            <span className="text-emerald-400">本次审核：{activeRec.reviewed_count}</span>
            {activeRec.skipped_count > 0 && (
              <span className="text-text-muted">跳过已审：{activeRec.skipped_count}</span>
            )}
            {activeRec.failed_count > 0 && (
              <span className="text-rose-400">失败：{activeRec.failed_count}</span>
            )}
            <span>耗时：{(activeRec.duration_ms / 1000).toFixed(1)}s</span>
          </div>

          {historyList.length > 1 && (
            <div className="inline-flex items-center gap-1.5">
              <History className="w-3 h-3 text-text-muted" />
              <select
                value={activeRec.id}
                onChange={(e) => setSelectedId(Number(e.target.value))}
                className="bg-bg-surface border border-border-subtle rounded-md px-2 py-0.5 text-[11px] text-text-primary cursor-pointer"
              >
                {historyList.map((h, idx) => (
                  <option key={h.id} value={h.id}>
                    {idx === 0 ? "最新：" : ""}
                    {formatDateTime(h.created_at)} ({h.tool})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Overall Summary */}
          <div className="p-3.5 rounded-xl bg-indigo-500/8 border border-indigo-500/25 space-y-1.5">
            <div className="text-[11px] font-semibold text-indigo-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5" />
              整目录总评
            </div>
            <p className="text-text-primary leading-relaxed">{activeRec.summary}</p>
            {activeRec.extra_instruction && (
              <div className="pt-1 text-[10.5px] text-text-muted">
                本次附加要求：{activeRec.extra_instruction}
              </div>
            )}
          </div>

          {/* Missing Assets */}
          <div className="p-3.5 rounded-xl bg-bg-base/70 border border-border-subtle space-y-2">
            <div className="font-semibold text-text-primary flex items-center gap-1.5">
              <AlertTriangle
                className={`w-3.5 h-3.5 ${
                  activeRec.missing_assets.length > 0 ? "text-rose-400" : "text-emerald-400"
                }`}
              />
              对照效果图漏切 / 缺失检查 ({activeRec.missing_assets.length})
            </div>
            {activeRec.missing_assets.length === 0 ? (
              <div className="text-[11px] text-emerald-400/90 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5" />
                未发现明显漏切或缺失状态元件。
              </div>
            ) : (
              <ul className="space-y-1.5 text-rose-200 text-[11.5px]">
                {activeRec.missing_assets.map((m, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="font-mono text-rose-400 shrink-0">{i + 1}.</span>
                    <span>{m}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Consistency Issues */}
          <div className="p-3.5 rounded-xl bg-bg-base/70 border border-border-subtle space-y-2">
            <div className="font-semibold text-text-primary flex items-center gap-1.5">
              <ShieldAlert
                className={`w-3.5 h-3.5 ${
                  activeRec.consistency_issues.length > 0 ? "text-amber-400" : "text-emerald-400"
                }`}
              />
              成套与命名一致性问题 ({activeRec.consistency_issues.length})
            </div>
            {activeRec.consistency_issues.length === 0 ? (
              <div className="text-[11px] text-emerald-400/90 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5" />
                命名规范、系列尺寸与风格一致性良好。
              </div>
            ) : (
              <ul className="space-y-1.5 text-amber-200 text-[11.5px]">
                {activeRec.consistency_issues.map((c, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="font-mono text-amber-400 shrink-0">{i + 1}.</span>
                    <span>{c}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Recommendations */}
          {activeRec.recommendations.length > 0 && (
            <div className="p-3.5 rounded-xl bg-bg-base/70 border border-border-subtle space-y-2">
              <div className="font-semibold text-text-primary flex items-center gap-1.5">
                <ListChecks className="w-3.5 h-3.5 text-sky-400" />
                开发与同步建议 ({activeRec.recommendations.length})
              </div>
              <ul className="space-y-1 text-text-secondary text-[11.5px]">
                {activeRec.recommendations.map((r, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="text-sky-400 shrink-0">•</span>
                    <span>{r}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Artist Feedback Ready-to-Copy Block */}
          <div className="p-3.5 rounded-xl bg-bg-base border border-border-subtle space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-text-primary text-[11.5px]">
                发给美术的整改反馈单
              </span>
              <button
                onClick={handleCopyFeedback}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 text-[11px] font-medium cursor-pointer"
              >
                <ClipboardCopy className="w-3 h-3" />
                一键复制发给美术
              </button>
            </div>
            <pre className="text-[11px] font-mono text-text-secondary whitespace-pre-wrap break-words bg-bg-surface/80 rounded-lg p-2.5 border border-border-subtle/70 select-text leading-relaxed">
              {feedbackText}
            </pre>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border-subtle bg-bg-base/40 flex items-center justify-between gap-2">
          <button
            onClick={() => {
              const targetDir = activeRec.dir_path;
              const inc = activeRec.include_subdirs;
              closeDirectoryReportModal();
              openDirectoryReviewModal(targetDir, inc);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600/20 hover:bg-violet-600/35 border border-violet-500/40 text-violet-300 text-xs font-medium cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重新审核此目录
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={handleCopyFeedback}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-primary cursor-pointer"
            >
              <ClipboardCopy className="w-3.5 h-3.5" />
              复制整改单
            </button>
            <button
              onClick={closeDirectoryReportModal}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
            >
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
