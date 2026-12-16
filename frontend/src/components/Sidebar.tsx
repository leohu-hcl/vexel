import React, { useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Bot,
  Check,
  Clock,
  Copy,
  Cpu,
  Download,
  Edit3,
  FileBarChart2,
  FolderTree,
  GitCompareArrows,
  History,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  ShieldAlert,
  Terminal,
  Trash2,
  User,
  X,
} from "lucide-react";
import { api, formatRevSeq, formatShortTime, pickDirectory } from "../api/tauri";
import { useVaultStore, type ActiveTab } from "../store/useVaultStore";
import type { Revision } from "../types";
import { openContextMenu } from "./ContextMenu";

export const Sidebar: React.FC = () => {
  const {
    activeProjectId,
    activeTab,
    setActiveTab,
    revisions,
    diffResult,
    revisionEntries,
    fromSelector,
    toSelector,
    setCompareRange,
    setBaseline,
    setReportModalOpen,
    refreshActiveProject,
    askConfirm,
    showToast,
  } = useVaultStore();

  const [editingRevId, setEditingRevId] = useState<string | null>(null);
  const [editNote, setEditNote] = useState("");
  const [editTags, setEditTags] = useState("");
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("artvault_sidebar_collapsed") === "1";
    } catch {
      return false;
    }
  });

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("artvault_sidebar_collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  const lintCount = revisionEntries.filter((e) => e.lint_warnings.length > 0).length;
  const pendingDiffCount = diffResult?.stats.review_progress.pending ?? 0;

  const navItems: { id: ActiveTab; label: string; icon: React.ReactNode; badge?: number }[] = [
    {
      id: "diff",
      label: "变更核对",
      icon: <GitCompareArrows className="w-3.5 h-3.5" />,
      badge: pendingDiffCount > 0 ? pendingDiffCount : undefined,
    },
    {
      id: "browser",
      label: "全量资产",
      icon: <FolderTree className="w-3.5 h-3.5" />,
    },
    {
      id: "lint",
      label: "规范体检",
      icon: <ShieldAlert className="w-3.5 h-3.5" />,
      badge: lintCount > 0 ? lintCount : undefined,
    },
    {
      id: "governance",
      label: "资产治理",
      icon: <Cpu className="w-3.5 h-3.5" />,
    },
    {
      id: "audit",
      label: "同步日志",
      icon: <History className="w-3.5 h-3.5" />,
    },
  ];

  const startEdit = (rev: Revision, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setEditingRevId(rev.id);
    setEditNote(rev.note);
    setEditTags(rev.tags.join(", "));
  };

  const handleRevisionContextMenu = (e: React.MouseEvent, rev: Revision, isLatest: boolean) => {
    const revLabel = formatRevSeq(rev.seq_no);
    openContextMenu(e, [
      {
        type: "header",
        label: `${revLabel}${rev.is_baseline ? " · 📌 当前基线" : ""}${isLatest ? " · 最新" : ""}`,
      },
      {
        label: `查看本版单次变更（上一版 → ${revLabel}）`,
        icon: <GitCompareArrows className="w-3.5 h-3.5" />,
        onClick: () => {
          setActiveTab("diff");
          setCompareRange(rev.seq_no === 1 ? "empty" : "prev", rev.id);
        },
      },
      {
        label: "设为对比起点（From）",
        icon: <ArrowRightLeft className="w-3.5 h-3.5" />,
        onClick: () => {
          setActiveTab("diff");
          setCompareRange(rev.id, toSelector);
        },
      },
      {
        label: "设为对比终点（To）",
        icon: <ArrowRightLeft className="w-3.5 h-3.5" />,
        onClick: () => {
          setActiveTab("diff");
          setCompareRange(fromSelector, rev.id);
        },
      },
      {
        label: `对比至最新版本（${revLabel} → 最新）`,
        icon: <GitCompareArrows className="w-3.5 h-3.5" />,
        disabled: isLatest,
        onClick: () => {
          setActiveTab("diff");
          setCompareRange(rev.id, "latest");
        },
      },
      { type: "separator" },
      {
        label: "设为当前 UI 基线",
        icon: <Pin className="w-3.5 h-3.5 text-emerald-400" />,
        disabled: rev.is_baseline,
        onClick: () => setBaseline(rev.id),
      },
      {
        label: "编辑备注与标签",
        icon: <Edit3 className="w-3.5 h-3.5" />,
        onClick: () => startEdit(rev),
      },
      { type: "separator" },
      {
        label: `导出 ${revLabel} 全量文件...`,
        icon: <Download className="w-3.5 h-3.5" />,
        onClick: async () => {
          if (!activeProjectId) return;
          const outDir = await pickDirectory(`选择导出 ${revLabel} 全量文件的目录`);
          if (!outDir) return;
          try {
            const res = await api.exportFiles(activeProjectId, rev.id, null, outDir, false);
            showToast("success", `已导出 ${res.exported.length} 个文件至 ${res.output_dir}`);
          } catch (err) {
            showToast("error", `导出失败: ${String(err)}`);
          }
        },
      },
      {
        label: "导出此版本变更报告...",
        icon: <FileBarChart2 className="w-3.5 h-3.5" />,
        onClick: async () => {
          setActiveTab("diff");
          await setCompareRange(rev.seq_no === 1 ? "empty" : "prev", rev.id);
          setReportModalOpen(true);
        },
      },
      { type: "separator" },
      {
        label: "复制信息",
        icon: <Copy className="w-3.5 h-3.5" />,
        children: [
          {
            label: `复制版本号 (${revLabel})`,
            onClick: () => {
              navigator.clipboard.writeText(revLabel);
              showToast("info", `已复制 ${revLabel}`);
            },
          },
          {
            label: "复制快照备注",
            disabled: !rev.note,
            onClick: () => {
              navigator.clipboard.writeText(rev.note);
              showToast("info", "已复制快照备注");
            },
          },
        ],
      },
      { type: "separator" },
      {
        label: rev.is_baseline ? "删除此快照（基线版本不可删除）" : `删除快照 ${revLabel}...`,
        icon: <Trash2 className="w-3.5 h-3.5" />,
        danger: true,
        disabled: rev.is_baseline,
        onClick: async () => {
          if (!activeProjectId) return;
          const ok = await askConfirm({
            title: `删除快照 ${revLabel}`,
            message: `确定删除快照 ${revLabel}？删除后可在「全局设置 → 存储与外观」执行 GC 回收孤立磁盘文件。此操作不可恢复。`,
            confirmText: "确认删除",
            danger: true,
          });
          if (!ok) return;
          try {
            await api.deleteRevision(activeProjectId, rev.id);
            showToast("success", `已删除快照 ${revLabel}`);
            await refreshActiveProject();
          } catch (err) {
            showToast("error", `删除快照失败: ${String(err)}`);
          }
        },
      },
    ]);
  };

  const saveEdit = async (revId: string) => {
    try {
      const tags = editTags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      await api.updateRevisionMeta(revId, editNote.trim(), tags);
      setEditingRevId(null);
      await refreshActiveProject();
      showToast("success", "快照备注已更新");
    } catch (e) {
      showToast("error", `保存备注失败: ${String(e)}`);
    }
  };

  const triggerIcon = (mode: string) => {
    if (mode === "auto_ingest") {
      return (
        <span title="自动巡检入库" className="inline-flex">
          <Bot className="w-3 h-3 text-sky-400" />
        </span>
      );
    }
    if (mode === "cli") {
      return (
        <span title="CLI 入库" className="inline-flex">
          <Terminal className="w-3 h-3 text-violet-400" />
        </span>
      );
    }
    return (
      <span title="手动入库" className="inline-flex">
        <User className="w-3 h-3 text-text-muted" />
      </span>
    );
  };

  if (collapsed) {
    const latestRev = revisions[0] ?? null;
    return (
      <aside className="w-[52px] shrink-0 bg-bg-surface border-r border-border-subtle flex flex-col items-center py-2 gap-1.5 select-none">
        <button
          onClick={toggleCollapsed}
          title="展开侧边栏与版本时间轴"
          className="w-9 h-8 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-bg-hover transition cursor-pointer mb-1"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>

        <div className="w-7 h-px bg-border-subtle mb-1" />

        {navItems.map((item) => {
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => setActiveTab(item.id)}
              title={
                item.badge !== undefined ? `${item.label} (${item.badge})` : item.label
              }
              className={`relative w-9 h-9 rounded-xl flex items-center justify-center transition cursor-pointer ${
                active
                  ? "bg-indigo-600/18 text-indigo-400 border border-indigo-500/35 shadow-sm"
                  : "text-text-secondary hover:bg-bg-hover hover:text-text-primary border border-transparent"
              }`}
            >
              {item.icon}
              {item.badge !== undefined && (
                <span
                  className={`absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full text-[9px] font-bold flex items-center justify-center ${
                    item.id === "lint"
                      ? "bg-amber-500 text-slate-950"
                      : "bg-indigo-600 text-white"
                  }`}
                >
                  {item.badge > 99 ? "99+" : item.badge}
                </span>
              )}
            </button>
          );
        })}

        <div className="mt-auto flex flex-col items-center gap-1.5 pb-1">
          {latestRev && (
            <button
              onClick={toggleCollapsed}
              title={`展开版本时间轴（共 ${revisions.length} 个快照，最新 ${formatRevSeq(latestRev.seq_no)}）`}
              className="w-9 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle flex flex-col items-center gap-0.5 text-[9.5px] font-mono text-text-secondary hover:text-text-primary transition cursor-pointer"
            >
              <Clock className="w-3 h-3 text-indigo-400" />
              <span>{formatRevSeq(latestRev.seq_no)}</span>
            </button>
          )}
        </div>
      </aside>
    );
  }

  return (
    <aside className="w-64 shrink-0 bg-bg-surface border-r border-border-subtle flex flex-col select-none">
      {/* Mode Navigation Tabs */}
      <div className="p-2 grid grid-cols-2 gap-1 border-b border-border-subtle">
        {navItems.map((item) => {
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => setActiveTab(item.id)}
              className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                active
                  ? "bg-indigo-600/15 text-indigo-400 border border-indigo-500/30"
                  : "text-text-secondary hover:bg-bg-hover hover:text-text-primary border border-transparent"
              }`}
            >
              <span className="flex items-center gap-1.5">
                {item.icon}
                {item.label}
              </span>
              {item.badge !== undefined && (
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] font-semibold ${
                    item.id === "lint"
                      ? "bg-amber-500/20 text-amber-400"
                      : "bg-indigo-500/20 text-indigo-300"
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Revision Timeline Header */}
      <div className="px-3 py-2 flex items-center justify-between text-[11px] font-medium text-text-muted border-b border-border-subtle/70">
        <span className="flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5" />
          版本时间轴 ({revisions.length})
        </span>
        <div className="flex items-center gap-1">
          <span className="text-[10px]">单版变动</span>
          <button
            onClick={toggleCollapsed}
            title="折叠侧边栏以释放更多检视画布空间"
            className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary transition cursor-pointer"
          >
            <PanelLeftClose className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Revision List */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {revisions.length === 0 ? (
          <div className="text-center py-10 px-4 text-xs text-text-muted">
            暂无快照记录。点击右上角「扫描 NAS 变更」完成首次入库。
          </div>
        ) : (
          revisions.map((rev, idx) => {
            const isActiveTarget =
              toSelector === rev.id || (toSelector === "latest" && idx === 0);
            const rp = rev.review_progress;
            const rejectedCnt = rp.rejected ?? 0;
            const syncedPct = rp.total > 0 ? (rp.synced / rp.total) * 100 : 0;
            const approvedPct = rp.total > 0 ? (rp.approved / rp.total) * 100 : 0;
            const rejectedPct = rp.total > 0 ? (rejectedCnt / rp.total) * 100 : 0;
            const ignoredPct = rp.total > 0 ? (rp.ignored / rp.total) * 100 : 0;

            return (
              <div
                key={rev.id}
                onClick={() => {
                  setActiveTab("diff");
                  setCompareRange(rev.seq_no === 1 ? "empty" : "prev", rev.id);
                }}
                onContextMenu={(e) => handleRevisionContextMenu(e, rev, idx === 0)}
                className={`group rounded-xl p-2.5 border transition cursor-pointer ${
                  isActiveTarget
                    ? "bg-bg-elevated border-indigo-500/50 shadow-sm"
                    : "bg-bg-base/40 border-border-subtle/80 hover:border-border-strong hover:bg-bg-elevated/60"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono text-xs font-bold text-text-primary">
                      {formatRevSeq(rev.seq_no)}
                    </span>
                    {triggerIcon(rev.trigger_mode)}
                    {rev.is_baseline && (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                        <Pin className="w-2.5 h-2.5" />
                        基线
                      </span>
                    )}
                    {idx === 0 && (
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-indigo-500/15 text-indigo-300">
                        最新
                      </span>
                    )}
                  </div>

                  {/* Quick Hover Actions */}
                  <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition">
                    {!rev.is_baseline && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setBaseline(rev.id);
                        }}
                        title="设为当前 UI 基线 📌"
                        className="p-1 rounded hover:bg-emerald-500/20 text-text-muted hover:text-emerald-400"
                      >
                        <Pin className="w-3 h-3" />
                      </button>
                    )}
                    <button
                      onClick={(e) => startEdit(rev, e)}
                      title="编辑备注与标签"
                      className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary"
                    >
                      <Edit3 className="w-3 h-3" />
                    </button>
                  </div>
                </div>

                <div className="text-[11px] text-text-muted mt-0.5">
                  {formatShortTime(rev.created_at)} · {rev.stats.total_files} 个文件
                </div>

                {/* Inline Note Editor or Display */}
                {editingRevId === rev.id ? (
                  <div
                    className="mt-2 space-y-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      value={editNote}
                      onChange={(e) => setEditNote(e.target.value)}
                      placeholder="输入版本备注..."
                      className="w-full bg-bg-base border border-border-strong rounded px-2 py-1 text-xs text-text-primary focus:outline-none focus:border-indigo-500"
                      autoFocus
                    />
                    <input
                      value={editTags}
                      onChange={(e) => setEditTags(e.target.value)}
                      placeholder="标签（逗号分隔）"
                      className="w-full bg-bg-base border border-border-strong rounded px-2 py-1 text-[11px] text-text-secondary focus:outline-none focus:border-indigo-500"
                    />
                    <div className="flex justify-end gap-1">
                      <button
                        onClick={() => setEditingRevId(null)}
                        className="p-1 rounded bg-bg-hover text-text-muted hover:text-text-primary"
                      >
                        <X className="w-3 h-3" />
                      </button>
                      <button
                        onClick={() => saveEdit(rev.id)}
                        className="p-1 rounded bg-indigo-600 text-white hover:bg-indigo-500"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {rev.note && (
                      <p className="mt-1 text-xs text-text-secondary line-clamp-2 leading-snug">
                        {rev.note}
                      </p>
                    )}
                    {rev.tags.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {rev.tags.map((t) => (
                          <span
                            key={t}
                            className="px-1.5 py-0.2 rounded bg-bg-hover text-[10px] text-text-secondary"
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}
                  </>
                )}

                {/* Change Counters */}
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
                  {rev.stats.added > 0 && (
                    <span className="text-emerald-400">+{rev.stats.added}</span>
                  )}
                  {rev.stats.modified > 0 && (
                    <span className="text-amber-400">~{rev.stats.modified}</span>
                  )}
                  {rev.stats.renamed > 0 && (
                    <span className="text-indigo-400">⇄{rev.stats.renamed}</span>
                  )}
                  {rev.stats.deleted > 0 && (
                    <span className="text-rose-400">-{rev.stats.deleted}</span>
                  )}
                  {rev.stats.dimension_changed > 0 && (
                    <span
                      title="有图片尺寸变化"
                      className="ml-auto inline-flex items-center gap-0.5 text-rose-400 font-sans font-semibold"
                    >
                      <AlertTriangle className="w-2.5 h-2.5" />
                      尺寸×{rev.stats.dimension_changed}
                    </span>
                  )}
                </div>

                {/* Review Progress Bar */}
                {rp.total > 0 && (
                  <div className="mt-2">
                    <div className="h-1.5 w-full rounded-full bg-bg-base overflow-hidden flex">
                      <div
                        style={{ width: `${syncedPct}%` }}
                        className="bg-emerald-500 h-full"
                        title={`已同步 ${rp.synced}`}
                      />
                      <div
                        style={{ width: `${approvedPct}%` }}
                        className="bg-sky-500 h-full"
                        title={`已放行 ${rp.approved}`}
                      />
                      <div
                        style={{ width: `${rejectedPct}%` }}
                        className="bg-rose-500 h-full"
                        title={`已打回返修 ${rejectedCnt}`}
                      />
                      <div
                        style={{ width: `${ignoredPct}%` }}
                        className="bg-zinc-500 h-full"
                        title={`已忽略 ${rp.ignored}`}
                      />
                    </div>
                    <div className="mt-1 flex justify-between text-[10px] text-text-muted">
                      <span>
                        待审 {rp.pending}
                        {rejectedCnt > 0 ? ` · 打回 ${rejectedCnt}` : ""}
                      </span>
                      <span>
                        放行 {rp.approved} · 同步 {rp.synced}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
