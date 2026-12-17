import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Clock,
  ExternalLink,
  FolderOpen,
  FolderTree,
  History,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  RefreshCw,
  Save,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { api, formatDateTime, reviewExportAssetUrl } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type {
  DirectoryAgentReviewRecord,
  DirectoryReviewIssue,
  DirectoryReviewLog,
  ReviewIssueSeverity,
} from "../types";
import { issueCategoryLabelZh, joinFsPath } from "./directoryReviewUtils";

export function buildArtistFeedbackFromDraftIssues(
  dirPath: string,
  issues: DirectoryReviewIssue[],
): string {
  const active = issues.filter((i) => i.included);
  if (active.length === 0) return "";
  const p0s = active.filter((i) => i.severity === "p0");
  const p1s = active.filter((i) => i.severity === "p1");
  const dirLabel = dirPath || "(根目录)";
  const lines: string[] = [
    `【${dirLabel} 美术切图验收整改单】共 ${active.length} 项（P0 阻断 ${p0s.length} 项 / P1 建议 ${p1s.length} 项）`,
  ];
  if (p0s.length > 0) {
    lines.push("", "■ P0 阻断项（必须修改/补齐）");
    for (const iss of p0s) {
      const loc = iss.target_path || iss.reference_path || iss.module_path || dirLabel;
      lines.push(`- [${iss.id}] [${issueCategoryLabelZh(iss.category)}] ${iss.title}（${loc}）`);
      if (iss.fix_action.trim()) {
        lines.push(`  修改建议：${iss.fix_action.trim()}`);
      } else if (iss.detail.trim()) {
        lines.push(`  说明：${iss.detail.trim()}`);
      }
    }
  }
  if (p1s.length > 0) {
    lines.push("", "■ P1 建议优化项（非阻断）");
    for (const iss of p1s) {
      const loc = iss.target_path || iss.reference_path || iss.module_path || dirLabel;
      lines.push(`- [${iss.id}] [${issueCategoryLabelZh(iss.category)}] ${iss.title}（${loc}）`);
      if (iss.fix_action.trim()) {
        lines.push(`  修改建议：${iss.fix_action.trim()}`);
      }
    }
  }
  return lines.join("\n");
}

export function buildArtistFeedbackText(rec: DirectoryAgentReviewRecord): string {
  if (rec.issues && rec.issues.length > 0) {
    const built = buildArtistFeedbackFromDraftIssues(rec.dir_path, rec.issues);
    if (built) return built;
  }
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

function sourceLabelZh(source: string): string {
  switch (source) {
    case "deterministic":
      return "程序实测";
    case "hybrid":
      return "实测+视觉";
    case "manual":
      return "人工补充";
    default:
      return "AI 视觉";
  }
}

export const DirectoryReportModal: React.FC = () => {
  const {
    activeProjectId,
    directoryReportModalDir,
    directoryReviews,
    closeDirectoryReportModal,
    openDirectoryReviewModal,
    reexportDirectoryReview,
    locateInAssetBrowser,
    showToast,
  } = useVaultStore();

  const [historyList, setHistoryList] = useState<DirectoryAgentReviewRecord[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draftIssues, setDraftIssues] = useState<DirectoryReviewIssue[]>([]);
  const [dirty, setDirty] = useState(false);
  const [reexporting, setReexporting] = useState(false);
  const [exportNonce, setExportNonce] = useState<number>(0);
  const [sevFilter, setSevFilter] = useState<"all" | "p0" | "p1" | "excluded">("all");
  const [lightboxImg, setLightboxImg] = useState<{ url: string; caption: string } | null>(null);

  const [logOpen, setLogOpen] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logData, setLogData] = useState<DirectoryReviewLog | null>(null);
  const [logTab, setLogTab] = useState<"raw" | "trace">("raw");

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
          setSelectedId((prev) =>
            prev && list.some((r) => r.id === prev) ? prev : list[0].id,
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, directoryReportModalDir, directoryReviews]);

  const activeRec = useMemo(
    () =>
      historyList.find((r) => r.id === selectedId) ??
      historyList[0] ??
      (directoryReportModalDir !== null ? directoryReviews[directoryReportModalDir] : null) ??
      null,
    [historyList, selectedId, directoryReportModalDir, directoryReviews],
  );

  useEffect(() => {
    setLogOpen(false);
    setLogData(null);
    setLogLoading(false);
    setLightboxImg(null);
    setSevFilter("all");
    setDraftIssues(activeRec?.issues ? activeRec.issues.map((i) => ({ ...i })) : []);
    setDirty(false);
  }, [activeRec?.id, activeRec?.export_dir, directoryReportModalDir]);

  useEffect(() => {
    if (directoryReportModalDir === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (lightboxImg) {
          setLightboxImg(null);
        } else {
          closeDirectoryReportModal();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [directoryReportModalDir, lightboxImg, closeDirectoryReportModal]);

  const issueStats = useMemo(() => {
    const active = draftIssues.filter((i) => i.included);
    const p0 = active.filter((i) => i.severity === "p0").length;
    const p1 = active.filter((i) => i.severity === "p1").length;
    const excluded = draftIssues.length - active.length;
    return { total: draftIssues.length, active: active.length, p0, p1, excluded };
  }, [draftIssues]);

  const visibleIssues = useMemo(() => {
    return draftIssues.filter((iss) => {
      if (sevFilter === "excluded") return !iss.included;
      if (sevFilter === "p0") return iss.included && iss.severity === "p0";
      if (sevFilter === "p1") return iss.included && iss.severity === "p1";
      return true;
    });
  }, [draftIssues, sevFilter]);

  if (directoryReportModalDir === null || !activeRec) return null;

  const hasStructuredIssues = draftIssues.length > 0;
  const feedbackText = hasStructuredIssues
    ? buildArtistFeedbackFromDraftIssues(activeRec.dir_path, draftIssues) ||
      "当前勾选的待修改项为空（切图已通过）。"
    : buildArtistFeedbackText(activeRec);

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

  const handleToggleInclude = (idx: number) => {
    setDraftIssues((prev) =>
      prev.map((it, i) => (i === idx ? { ...it, included: !it.included } : it)),
    );
    setDirty(true);
  };

  const handleToggleSeverity = (idx: number) => {
    setDraftIssues((prev) =>
      prev.map((it, i) => {
        if (i !== idx) return it;
        const nextSev: ReviewIssueSeverity = it.severity === "p0" ? "p1" : "p0";
        return { ...it, severity: nextSev };
      }),
    );
    setDirty(true);
  };

  const handleReexport = async () => {
    setReexporting(true);
    try {
      const updated = await reexportDirectoryReview({
        review_id: activeRec.id,
        issues: draftIssues,
      });
      if (updated) {
        setHistoryList((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        setDraftIssues(updated.issues ? updated.issues.map((i) => ({ ...i })) : []);
        setDirty(false);
        setExportNonce(Date.now());
      }
    } finally {
      setReexporting(false);
    }
  };

  const handleOpenHtml = () => {
    if (!activeRec.export_dir) return;
    const htmlPath = joinFsPath(activeRec.export_dir, "report.html");
    api.openPathDefault(htmlPath).catch((err) => showToast("error", `打开 HTML 报告失败: ${String(err)}`));
  };

  const handleOpenExportFolder = () => {
    if (!activeRec.export_dir) return;
    api.revealInExplorer(activeRec.export_dir, false).catch((err) => showToast("error", String(err)));
  };

  const handleToggleLog = async () => {
    if (logOpen) {
      setLogOpen(false);
      return;
    }
    setLogOpen(true);
    if (logData) return;
    setLogLoading(true);
    try {
      const res = await api.getDirectoryAgentReviewLog(activeRec.id);
      setLogData(res);
      if (!res.raw_output.trim() && res.execution_log.trim()) {
        setLogTab("trace");
      } else {
        setLogTab("raw");
      }
    } catch (e) {
      setLogData({ raw_output: `读取审核日志失败: ${String(e)}`, execution_log: "" });
    } finally {
      setLogLoading(false);
    }
  };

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
        className="w-full max-w-4xl max-h-[90vh] rounded-2xl bg-bg-surface border border-border-subtle shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <Bot className="w-4 h-4 text-violet-400 shrink-0" />
              <h3 className="text-sm font-semibold text-text-primary">目录 AI 切图验收报告</h3>
              <span className={`px-2 py-0.5 rounded-full border text-[10.5px] font-medium ${verdictBadge.cls}`}>
                {verdictBadge.text}
              </span>
              {hasStructuredIssues ? (
                <>
                  <span className="px-2 py-0.5 rounded-full border text-[10.5px] font-mono bg-rose-500/18 border-rose-500/40 text-rose-300">
                    P0 阻断: {issueStats.p0}
                  </span>
                  <span className="px-2 py-0.5 rounded-full border text-[10.5px] font-mono bg-amber-500/18 border-amber-500/40 text-amber-300">
                    P1 建议: {issueStats.p1}
                  </span>
                </>
              ) : (
                <span className={`px-1.5 py-0.5 rounded-full border text-[10px] font-mono ${riskBadge}`}>
                  risk: {activeRec.overall_risk}
                </span>
              )}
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

        {/* Metrics + History + Standardized Export Actions Bar */}
        <div className="px-5 py-2 border-b border-border-subtle bg-bg-base/60 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
          <div className="flex items-center gap-3 font-mono text-text-secondary flex-wrap">
            <span>目录切图：{activeRec.item_count}</span>
            <span className="text-emerald-400">本次审核：{activeRec.reviewed_count}</span>
            {activeRec.skipped_count > 0 && (
              <span className="text-text-muted">跳过已审：{activeRec.skipped_count}</span>
            )}
            {activeRec.failed_count > 0 && (
              <span className="text-rose-400">失败：{activeRec.failed_count}</span>
            )}
            <span>耗时：{(activeRec.duration_ms / 1000).toFixed(1)}s</span>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {activeRec.export_dir && (
              <>
                <button
                  onClick={handleOpenHtml}
                  title={`在默认浏览器打开 ${joinFsPath(activeRec.export_dir, "report.html")}`}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-200 text-[11px] font-medium cursor-pointer"
                >
                  <ExternalLink className="w-3 h-3" />
                  打开 HTML 报告
                </button>
                <button
                  onClick={handleOpenExportFolder}
                  title={`在资源管理器中打开 ${activeRec.export_dir}`}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-bg-surface hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary text-[11px] cursor-pointer"
                >
                  <FolderOpen className="w-3 h-3 text-amber-400" />
                  打开审核目录
                </button>
              </>
            )}

            {historyList.length > 1 && (
              <div className="inline-flex items-center gap-1 ml-1">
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
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Overall Summary */}
          <div className="p-3.5 rounded-xl bg-indigo-500/8 border border-indigo-500/25 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-indigo-300 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                整目录验收总评
              </div>
              {activeRec.export_dir && (
                <span
                  className="text-[10px] font-mono text-text-muted truncate max-w-[420px]"
                  title={activeRec.export_dir}
                >
                  输出目录：{activeRec.export_dir}
                </span>
              )}
            </div>
            <p className="text-text-primary leading-relaxed">{activeRec.summary}</p>
            {activeRec.extra_instruction && (
              <div className="pt-1 text-[10.5px] text-text-muted">
                本次附加要求：{activeRec.extra_instruction}
              </div>
            )}
          </div>

          {/* Structured P0/P1 Triage & Annotated Preview Panel */}
          {hasStructuredIssues ? (
            <div className="space-y-3">
              {/* Filter + Re-export toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      ["all", `全部 (${issueStats.total})`],
                      ["p0", `P0 阻断 (${issueStats.p0})`],
                      ["p1", `P1 建议 (${issueStats.p1})`],
                      ["excluded", `已剔除 (${issueStats.excluded})`],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      onClick={() => setSevFilter(id)}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer transition ${
                        sevFilter === id
                          ? id === "p0"
                            ? "bg-rose-500/20 border-rose-500/50 text-rose-200"
                            : id === "p1"
                              ? "bg-amber-500/20 border-amber-500/50 text-amber-200"
                              : "bg-indigo-600/25 border-indigo-500/50 text-indigo-200"
                          : "bg-bg-base/70 border-border-subtle text-text-muted hover:text-text-primary"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                  <span className="text-[10.5px] text-text-muted ml-1">
                    取消勾选可剔除误报，点击 P0/P1 徽标可改级，改完后点右侧重导更新目录与 HTML
                  </span>
                </div>

                <button
                  onClick={handleReexport}
                  disabled={reexporting}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer transition disabled:opacity-50 ${
                    dirty || !activeRec.export_dir
                      ? "bg-indigo-600 hover:bg-indigo-500 border-indigo-400/50 text-white shadow-sm"
                      : "bg-bg-elevated hover:bg-bg-hover border-border-subtle text-text-secondary hover:text-text-primary"
                  }`}
                >
                  {reexporting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Save className="w-3.5 h-3.5" />
                  )}
                  {reexporting
                    ? "正在重新生成标注图与报告..."
                    : dirty
                      ? `按勾选重新导出 (${issueStats.active} 项)`
                      : activeRec.export_dir
                        ? "重新生成审核目录"
                        : "立即导出标准化审核目录"}
                </button>
              </div>

              {/* Issue Cards */}
              {visibleIssues.length === 0 ? (
                <div className="p-6 rounded-xl bg-bg-base/60 border border-border-subtle text-center text-text-muted text-[11.5px]">
                  当前筛选分类下暂无问题条目。
                </div>
              ) : (
                <div className="space-y-2.5">
                  {draftIssues.map((iss, origIdx) => {
                    const show =
                      sevFilter === "all" ||
                      (sevFilter === "excluded" && !iss.included) ||
                      (sevFilter === "p0" && iss.included && iss.severity === "p0") ||
                      (sevFilter === "p1" && iss.included && iss.severity === "p1");
                    if (!show) return null;

                    const isP0 = iss.severity === "p0";
                    const sliceImgUrl = iss.annotated_slice_rel
                      ? reviewExportAssetUrl(activeRec.id, iss.annotated_slice_rel, exportNonce)
                      : null;
                    const refImgUrl = iss.annotated_ref_rel
                      ? reviewExportAssetUrl(activeRec.id, iss.annotated_ref_rel, exportNonce)
                      : null;

                    return (
                      <div
                        key={`${iss.id}-${origIdx}`}
                        className={`rounded-xl border p-3.5 transition ${
                          !iss.included
                            ? "bg-bg-base/35 border-border-subtle/60 opacity-55"
                            : isP0
                              ? "bg-rose-500/6 border-rose-500/35"
                              : "bg-amber-500/6 border-amber-500/30"
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <input
                            type="checkbox"
                            checked={iss.included}
                            onChange={() => handleToggleInclude(origIdx)}
                            title={iss.included ? "取消勾选以从给美术的报告中剔除" : "重新勾选纳入报告"}
                            className="mt-1 w-4 h-4 accent-indigo-500 cursor-pointer shrink-0"
                          />
                          <div className="flex-1 min-w-0 space-y-2">
                            {/* Issue Header */}
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <button
                                type="button"
                                onClick={() => handleToggleSeverity(origIdx)}
                                title="点击在 P0 阻断 / P1 建议 之间切换"
                                className={`px-2 py-0.5 rounded-md border text-[10.5px] font-bold cursor-pointer transition ${
                                  isP0
                                    ? "bg-rose-500/22 border-rose-500/50 text-rose-200 hover:bg-rose-500/35"
                                    : "bg-amber-500/22 border-amber-500/50 text-amber-200 hover:bg-amber-500/35"
                                }`}
                              >
                                {isP0 ? "P0 阻断" : "P1 建议"}
                              </button>
                              <span className="font-mono font-semibold text-text-secondary text-[11px]">
                                {iss.id}
                              </span>
                              <span className="px-1.5 py-0.5 rounded bg-bg-surface border border-border-subtle text-[10.5px] text-text-secondary">
                                {issueCategoryLabelZh(iss.category)}
                              </span>
                              <span className="ml-auto text-[10px] text-text-muted">
                                {sourceLabelZh(iss.source)}
                              </span>
                            </div>

                            <div
                              className={`text-[13px] font-semibold text-text-primary ${
                                !iss.included ? "line-through text-text-muted" : ""
                              }`}
                            >
                              {iss.title}
                            </div>

                            {/* File paths */}
                            {(iss.target_path || iss.reference_path) && (
                              <div className="space-y-1 text-[11px] font-mono">
                                {iss.target_path && (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-sans text-text-muted">问题切图：</span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        closeDirectoryReportModal();
                                        locateInAssetBrowser(iss.target_path);
                                      }}
                                      title="点击在资源浏览器中定位此切图"
                                      className="px-1.5 py-0.5 rounded bg-bg-surface hover:bg-indigo-600/20 border border-border-subtle text-sky-300 hover:text-sky-200 truncate max-w-full cursor-pointer text-left"
                                    >
                                      {iss.target_path}
                                    </button>
                                  </div>
                                )}
                                {iss.reference_path && (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-sans text-text-muted">对照基准：</span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        closeDirectoryReportModal();
                                        locateInAssetBrowser(iss.reference_path);
                                      }}
                                      title="点击在资源浏览器中定位此基准图"
                                      className="px-1.5 py-0.5 rounded bg-bg-surface hover:bg-indigo-600/20 border border-border-subtle text-indigo-300 hover:text-indigo-200 truncate max-w-full cursor-pointer text-left"
                                    >
                                      {iss.reference_path}
                                    </button>
                                  </div>
                                )}
                              </div>
                            )}

                            {iss.detail.trim() && (
                              <p className="text-[11.5px] text-text-secondary leading-relaxed">
                                {iss.detail}
                              </p>
                            )}

                            {iss.fix_action.trim() && (
                              <div className="px-2.5 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-emerald-200 text-[11px]">
                                <strong>修改建议：</strong>
                                {iss.fix_action}
                              </div>
                            )}

                            {/* Annotated PNG Thumbnails */}
                            {(sliceImgUrl || refImgUrl) && (
                              <div className="flex flex-wrap gap-2.5 pt-1">
                                {sliceImgUrl && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setLightboxImg({
                                        url: sliceImgUrl,
                                        caption: `[${iss.id}] ${iss.title} — 标注切图`,
                                      })
                                    }
                                    className="group rounded-lg overflow-hidden border border-border-subtle hover:border-indigo-400 bg-[#141820] text-left cursor-zoom-in transition"
                                  >
                                    <img
                                      src={sliceImgUrl}
                                      alt={iss.id}
                                      className="h-32 max-w-[260px] object-contain block"
                                    />
                                    <div className="px-2 py-1 text-[10px] text-text-muted group-hover:text-indigo-300 flex items-center gap-1 border-t border-border-subtle/70">
                                      <ImageIcon className="w-3 h-3" />
                                      标注切图（点击放大）
                                    </div>
                                  </button>
                                )}
                                {refImgUrl && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setLightboxImg({
                                        url: refImgUrl,
                                        caption: `[${iss.id}] ${iss.title} — 基准图定位`,
                                      })
                                    }
                                    className="group rounded-lg overflow-hidden border border-border-subtle hover:border-indigo-400 bg-[#141820] text-left cursor-zoom-in transition"
                                  >
                                    <img
                                      src={refImgUrl}
                                      alt={`${iss.id} ref`}
                                      className="h-32 max-w-[260px] object-contain block"
                                    />
                                    <div className="px-2 py-1 text-[10px] text-text-muted group-hover:text-indigo-300 flex items-center gap-1 border-t border-border-subtle/70">
                                      <ImageIcon className="w-3 h-3" />
                                      基准图定位（点击放大）
                                    </div>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            /* Legacy Fallback Sections when older report has no structured issues */
            <>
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
            </>
          )}

          {/* Artist Feedback Ready-to-Copy Block */}
          <div className="p-3.5 rounded-xl bg-bg-base border border-border-subtle space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-text-primary text-[11.5px]">
                发给美术的整改反馈单{hasStructuredIssues ? `（实时同步上方勾选的 ${issueStats.active} 项）` : ""}
              </span>
              <button
                onClick={handleCopyFeedback}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 text-[11px] font-medium cursor-pointer"
              >
                <ClipboardCopy className="w-3 h-3" />
                一键复制发给美术
              </button>
            </div>
            <pre className="text-[11px] font-mono text-text-secondary whitespace-pre-wrap break-words bg-bg-surface/80 rounded-lg p-2.5 border border-border-subtle/70 select-text leading-relaxed max-h-48 overflow-y-auto">
              {feedbackText}
            </pre>
          </div>

          {/* Expandable Full Raw Output & Execution Stream Log */}
          <div className="rounded-xl bg-bg-base/70 border border-border-subtle overflow-hidden">
            <button
              onClick={handleToggleLog}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-[11.5px] font-medium text-text-secondary hover:text-text-primary hover:bg-bg-hover/40 cursor-pointer transition"
            >
              <span className="inline-flex items-center gap-1.5">
                {logOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-text-muted" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-text-muted" />
                )}
                <Terminal className="w-3.5 h-3.5 text-indigo-400" />
                <span>查看完整原始模型输出与执行日志（诊断排障 / 归档回看）</span>
              </span>
              <span className="text-[10.5px] text-indigo-400">
                {logOpen ? "收起" : "展开查看"}
              </span>
            </button>

            {logOpen && (
              <div className="px-3.5 pb-3 pt-1 border-t border-border-subtle/70 space-y-2">
                {logLoading ? (
                  <div className="py-4 flex items-center justify-center gap-2 text-[11px] text-text-muted">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                    正在从本地仓库加载完整原始日志...
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex rounded-md bg-bg-surface border border-border-subtle p-0.5 text-[10.5px]">
                        <button
                          onClick={() => setLogTab("raw")}
                          className={`px-2 py-0.5 rounded cursor-pointer ${
                            logTab === "raw"
                              ? "bg-indigo-600 text-white font-medium"
                              : "text-text-muted hover:text-text-primary"
                          }`}
                        >
                          原始模型输出 ({logData?.raw_output.length ?? 0} 字符)
                        </button>
                        <button
                          onClick={() => setLogTab("trace")}
                          className={`px-2 py-0.5 rounded cursor-pointer ${
                            logTab === "trace"
                              ? "bg-indigo-600 text-white font-medium"
                              : "text-text-muted hover:text-text-primary"
                          }`}
                        >
                          工具与流式轨迹
                        </button>
                      </div>
                      <button
                        onClick={() => {
                          const content =
                            logTab === "raw"
                              ? logData?.raw_output || ""
                              : logData?.execution_log || "";
                          if (!content) return;
                          navigator.clipboard.writeText(content);
                          showToast("success", "已复制审核日志到剪贴板");
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[10.5px] text-text-secondary cursor-pointer"
                      >
                        <ClipboardCopy className="w-3 h-3" />
                        复制当前日志
                      </button>
                    </div>
                    <pre className="max-h-72 overflow-auto rounded-lg bg-bg-surface/90 border border-border-subtle/80 p-2.5 text-[10.5px] font-mono text-text-secondary whitespace-pre-wrap break-words select-text leading-relaxed">
                      {logTab === "raw"
                        ? logData?.raw_output || "(该条记录暂无原始模型输出)"
                        : logData?.execution_log ||
                          "(该条历史记录产生于流式轨迹日志上线之前，请切换到「原始模型输出」查看完整输出)"}
                    </pre>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border-subtle bg-bg-base/40 flex items-center justify-between gap-2 shrink-0">
          <button
            onClick={() => {
              const targetDir = activeRec.dir_path;
              const inc = activeRec.include_subdirs;
              closeDirectoryReportModal();
              openDirectoryReviewModal(targetDir, inc, true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600/20 hover:bg-violet-600/35 border border-violet-500/40 text-violet-300 text-xs font-medium cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重新审核此目录
          </button>

          <div className="flex items-center gap-2">
            {activeRec.export_dir && (
              <button
                onClick={handleOpenHtml}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-200 text-xs font-medium cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                打开 HTML 报告
              </button>
            )}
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

      {/* Annotated Image Zoom Lightbox */}
      {lightboxImg && (
        <div
          onClick={() => setLightboxImg(null)}
          className="fixed inset-0 z-[60] bg-black/90 flex flex-col items-center justify-center p-6 cursor-zoom-out"
        >
          <img
            src={lightboxImg.url}
            alt={lightboxImg.caption}
            className="max-w-[92vw] max-h-[84vh] object-contain rounded-lg border border-border-strong shadow-2xl"
          />
          <div className="mt-3 text-xs text-slate-200 font-medium">{lightboxImg.caption}</div>
        </div>
      )}
    </div>
  );
};
