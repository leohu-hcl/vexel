import React, { useEffect, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { FileBarChart2, FileCode2, FileText, FolderOpen, Loader2, X } from "lucide-react";
import { api, formatRevSeq, pickSaveReportPath } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";

export const ReportModal: React.FC = () => {
  const {
    activeProjectId,
    diffResult,
    fromSelector,
    toSelector,
    reportModalOpen,
    setReportModalOpen,
    showToast,
  } = useVaultStore();

  const [format, setFormat] = useState<"html" | "md">("html");
  const [onlyRejected, setOnlyRejected] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastPath, setLastPath] = useState<string | null>(null);

  useEffect(() => {
    if (!reportModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !exporting) {
        setLastPath(null);
        setReportModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reportModalOpen, exporting, setReportModalOpen]);

  if (!reportModalOpen || !activeProjectId || !diffResult) return null;

  const fromLbl = diffResult.from_revision
    ? formatRevSeq(diffResult.from_revision.seq_no)
    : "init";
  const toLbl = formatRevSeq(diffResult.to_revision.seq_no);
  const rejectedCount = diffResult.stats.review_progress.rejected ?? 0;
  const defaultFileName = `ArtVault_${onlyRejected ? "Rework_" : ""}${diffResult.project_name}_${fromLbl}_to_${toLbl}.${format}`;

  const handleGenerate = async (choosePath: boolean) => {
    let customPath: string | null = null;
    if (choosePath) {
      customPath = await pickSaveReportPath(format, defaultFileName);
      if (!customPath) return;
    }
    setExporting(true);
    try {
      const fromArg = fromSelector === "empty" ? null : fromSelector;
      const saved = await api.generateReport(
        activeProjectId,
        fromArg,
        toSelector,
        format,
        customPath,
        onlyRejected,
      );
      setLastPath(saved);
      showToast("success", `报告已生成: ${saved}`);
    } catch (e) {
      showToast("error", `生成报告失败: ${String(e)}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-bg-surface border border-border-strong rounded-2xl shadow-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileBarChart2 className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-text-primary">导出变更报告</h3>
          </div>
          <button
            onClick={() => {
              setLastPath(null);
              setReportModalOpen(false);
            }}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <div className="px-3.5 py-2.5 rounded-xl bg-bg-base/70 border border-border-subtle text-text-secondary">
            当前对比区间：
            <strong className="font-mono text-text-primary ml-1">
              {fromLbl} → {toLbl}
            </strong>
            （共 {diffResult.stats.total} 项变更，其中 {diffResult.stats.dimension_changed} 项尺寸变化，
            {diffResult.stats.with_lint_warnings} 项规范告警，{rejectedCount} 项已打回返修）
          </div>

          <label
            className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border cursor-pointer transition ${
              onlyRejected
                ? "bg-rose-500/12 border-rose-500/45 text-rose-200"
                : "bg-bg-base/50 border-border-subtle text-text-secondary hover:border-border-strong"
            }`}
          >
            <span className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={onlyRejected}
                onChange={(e) => setOnlyRejected(e.target.checked)}
                className="accent-rose-500"
              />
              <span>
                <strong>仅导出「美术返修工单」</strong>（只包含已打回项 + 画布编号批注清单）
              </span>
            </span>
            <span className="font-mono text-[11px] shrink-0">
              {rejectedCount} 项
            </span>
          </label>

          <div className="grid grid-cols-2 gap-3">
            <button
              onClick={() => setFormat("html")}
              className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                format === "html"
                  ? "bg-indigo-600/15 border-indigo-500 text-text-primary"
                  : "bg-bg-base/50 border-border-subtle text-text-secondary hover:border-border-strong"
              }`}
            >
              <FileCode2 className="w-5 h-5 text-indigo-400 mb-2" />
              <div className="font-semibold">独立单文件 HTML</div>
              <p className="text-[11px] text-text-muted mt-1 leading-relaxed">
                内嵌 Base64 缩略图与前后对比卡片、支持筛选，发飞书/微信双击浏览器即看。
              </p>
            </button>

            <button
              onClick={() => setFormat("md")}
              className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                format === "md"
                  ? "bg-indigo-600/15 border-indigo-500 text-text-primary"
                  : "bg-bg-base/50 border-border-subtle text-text-secondary hover:border-border-strong"
              }`}
            >
              <FileText className="w-5 h-5 text-emerald-400 mb-2" />
              <div className="font-semibold">Markdown 变更单</div>
              <p className="text-[11px] text-text-muted mt-1 leading-relaxed">
                规范表格格式，适合直接贴入飞书文档、项目周报或喂给 AI 审阅。
              </p>
            </button>
          </div>

          {lastPath && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-2">
              <div className="text-emerald-300 font-medium">报告生成成功！</div>
              <div className="font-mono text-[11px] text-text-secondary break-all">{lastPath}</div>
              <div className="flex gap-2">
                <button
                  onClick={() => openPath(lastPath).catch(() => {})}
                  className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium cursor-pointer"
                >
                  直接打开查看
                </button>
                <button
                  onClick={() => api.revealInExplorer(lastPath, true)}
                  className="px-3 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary text-[11px] inline-flex items-center gap-1 cursor-pointer"
                >
                  <FolderOpen className="w-3 h-3" />
                  在文件夹中显示
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex justify-end gap-2">
          <button
            onClick={() => handleGenerate(false)}
            disabled={exporting}
            className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-primary cursor-pointer"
          >
            快速保存到默认目录
          </button>
          <button
            onClick={() => handleGenerate(true)}
            disabled={exporting}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
          >
            {exporting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            选择路径导出...
          </button>
        </div>
      </div>
    </div>
  );
};
