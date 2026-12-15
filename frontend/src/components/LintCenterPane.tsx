import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  Copy,
  FolderOpen,
  FolderTree,
  Search,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { api, formatBytes, thumbUrl } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { RevisionEntry } from "../types";
import { buildFullNasPath, openContextMenu } from "./ContextMenu";

export const LintCenterPane: React.FC = () => {
  const {
    projects,
    activeProjectId,
    revisionEntries,
    diffResult,
    setActiveTab,
    setSelectedDiffPath,
    setFilters,
    setProjectModalMode,
    locateInAssetBrowser,
    showToast,
  } = useVaultStore();
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const [ruleFilter, setRuleFilter] = useState<string>("all");

  const handleCardContextMenu = (e: React.MouseEvent, entry: RevisionEntry) => {
    if (!activeProject) return;
    const fullNas = buildFullNasPath(activeProject.source_path, entry.rel_path);
    const dimText = entry.meta.image
      ? `${entry.meta.image.width}×${entry.meta.image.height}, `
      : "";
    const feedbackMsg = `${entry.rel_path} (${dimText}${formatBytes(entry.size)})：${entry.lint_warnings
      .map((w) => w.message)
      .join("；")}`;

    openContextMenu(e, [
      { type: "header", label: entry.rel_path.split("/").pop() || entry.rel_path },
      {
        label: "复制整改话术（发给美术）",
        icon: <Copy className="w-3.5 h-3.5 text-amber-400" />,
        onClick: () => {
          navigator.clipboard.writeText(feedbackMsg);
          showToast("success", "已复制告警整改说明，可直接粘贴发给美术");
        },
      },
      {
        label: "复制相对路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => {
          navigator.clipboard.writeText(entry.rel_path);
          showToast("info", "已复制相对路径");
        },
      },
      {
        label: "复制完整 NAS 路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => {
          navigator.clipboard.writeText(fullNas);
          showToast("info", "已复制完整 NAS 路径");
        },
      },
      { type: "separator" },
      {
        label: "在「变更核对」中查看此文件",
        icon: <Search className="w-3.5 h-3.5" />,
        onClick: () => {
          setActiveTab("diff");
          if (diffResult?.items.some((i) => i.rel_path === entry.rel_path)) {
            setSelectedDiffPath(entry.rel_path);
          } else {
            setFilters({ searchQuery: entry.rel_path.split("/").pop() || entry.rel_path });
          }
        },
      },
      {
        label: "在「全量资产」所属目录中查看",
        icon: <FolderTree className="w-3.5 h-3.5 text-indigo-400" />,
        onClick: () => locateInAssetBrowser(entry.rel_path),
      },
      {
        label: "在资源管理器中定位 NAS 源文件",
        icon: <FolderOpen className="w-3.5 h-3.5" />,
        onClick: () =>
          api.revealInExplorer(fullNas, true).catch((err) => showToast("error", String(err))),
      },
      { type: "separator" },
      {
        label: "调整切图体检规则...",
        icon: <SlidersHorizontal className="w-3.5 h-3.5" />,
        onClick: () => setProjectModalMode("edit"),
      },
    ]);
  };

  const warnedEntries = useMemo(
    () => revisionEntries.filter((e) => e.lint_warnings.length > 0),
    [revisionEntries],
  );

  const ruleCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of warnedEntries) {
      for (const w of e.lint_warnings) {
        map.set(w.code, (map.get(w.code) ?? 0) + 1);
      }
    }
    return Array.from(map.entries());
  }, [warnedEntries]);

  const filtered = useMemo(() => {
    if (ruleFilter === "all") return warnedEntries;
    return warnedEntries.filter((e) => e.lint_warnings.some((w) => w.code === ruleFilter));
  }, [warnedEntries, ruleFilter]);

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-bg-base/40">
      <div className="p-4 border-b border-border-subtle bg-bg-surface flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-400" />
            切图规范体检中心（最新版本共 {warnedEntries.length} 个告警资源）
          </h2>
          <p className="text-xs text-text-muted mt-0.5">
            规则修改后会即时对全部快照重新评估，无需重新拉取 NAS。
          </p>
        </div>
        <button
          onClick={() => setProjectModalMode("edit")}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-primary cursor-pointer"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          调整体检规则与阈值
        </button>
      </div>

      {/* Rule Filter Pills */}
      {ruleCounts.length > 0 && (
        <div className="px-4 py-2.5 border-b border-border-subtle flex flex-wrap gap-1.5 text-xs">
          <button
            onClick={() => setRuleFilter("all")}
            className={`px-2.5 py-1 rounded-full border cursor-pointer ${
              ruleFilter === "all"
                ? "bg-amber-500/20 border-amber-500/50 text-amber-300"
                : "bg-bg-surface border-border-subtle text-text-secondary"
            }`}
          >
            全部规则 ({warnedEntries.length})
          </button>
          {ruleCounts.map(([code, cnt]) => (
            <button
              key={code}
              onClick={() => setRuleFilter(code)}
              className={`px-2.5 py-1 rounded-full border font-mono text-[11px] cursor-pointer ${
                ruleFilter === code
                  ? "bg-amber-500/20 border-amber-500/50 text-amber-300"
                  : "bg-bg-surface border-border-subtle text-text-secondary"
              }`}
            >
              {code} ({cnt})
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4">
        {filtered.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center text-text-muted">
            <CheckCircle2 className="w-10 h-10 text-emerald-400 mb-3" />
            <p className="text-sm font-medium text-text-primary">当前快照全部切图规范体检通过！</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {filtered.map((entry) => (
              <div
                key={entry.rel_path}
                onContextMenu={(e) => handleCardContextMenu(e, entry)}
                style={{ contentVisibility: "auto", containIntrinsicSize: "96px" }}
                className="bg-bg-surface border border-border-subtle hover:border-border-strong rounded-xl p-3 flex gap-3 transition"
              >
                <div className="w-16 h-16 rounded-lg checkerboard-bg border border-border-subtle shrink-0 flex items-center justify-center overflow-hidden">
                  {entry.thumb_key && (
                    <img
                      src={thumbUrl(entry.thumb_key)}
                      alt={entry.rel_path}
                      loading="lazy"
                      decoding="async"
                      className="max-w-full max-h-full object-contain"
                    />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-mono font-semibold text-text-primary truncate" title={entry.rel_path}>
                    {entry.rel_path}
                  </div>
                  <div className="text-[11px] text-text-muted font-mono mt-0.5">
                    {entry.meta.image
                      ? `${entry.meta.image.width}×${entry.meta.image.height}`
                      : "-"}{" "}
                    · {formatBytes(entry.size)}
                  </div>
                  <ul className="mt-2 space-y-1">
                    {entry.lint_warnings.map((w, i) => (
                      <li key={i} className="text-[11px] text-amber-300 flex items-start gap-1.5">
                        <span className="px-1 rounded bg-amber-500/20 font-mono text-[10px] shrink-0">
                          {w.code}
                        </span>
                        <span>{w.message}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
