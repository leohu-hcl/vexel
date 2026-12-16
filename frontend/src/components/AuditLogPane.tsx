import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, Bot, Copy, History, Loader2, Search, User } from "lucide-react";
import { api, formatDateTime } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { AuditLogEntry } from "../types";
import { openContextMenu } from "./ContextMenu";

const STATUS_ZH: Record<string, string> = {
  pending: "待审核",
  approved: "已放行",
  rejected: "已打回返修",
  synced: "已同步",
  ignored: "已忽略",
};

type ActorFilter = "all" | "human" | "cli_agent" | "ai_review";

export const AuditLogPane: React.FC = () => {
  const {
    activeProjectId,
    auditLogs,
    diffResult,
    setActiveTab,
    setSelectedDiffPath,
    setFilters,
    locateInAssetBrowser,
    showToast,
  } = useVaultStore();

  const [searchQuery, setSearchQuery] = useState("");
  const [actorFilter, setActorFilter] = useState<ActorFilter>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [loadedLimit, setLoadedLimit] = useState(200);
  const [expandedLogs, setExpandedLogs] = useState<AuditLogEntry[] | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  // Reset expanded snapshot when switching project or store logs refresh
  useEffect(() => {
    setExpandedLogs(null);
    setLoadedLimit(200);
  }, [activeProjectId, auditLogs]);

  const effectiveLogs = expandedLogs ?? auditLogs;

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return effectiveLogs.filter((log) => {
      const isAiReview = log.actor.startsWith("agent:");
      const isCliAgent = log.actor === "agent";
      if (actorFilter === "human" && (isAiReview || isCliAgent)) return false;
      if (actorFilter === "cli_agent" && !isCliAgent) return false;
      if (actorFilter === "ai_review" && !isAiReview) return false;
      if (statusFilter !== "all" && log.to_status !== statusFilter) return false;
      if (q) {
        const hit =
          log.rel_path.toLowerCase().includes(q) ||
          log.note.toLowerCase().includes(q) ||
          log.actor.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [effectiveLogs, searchQuery, actorFilter, statusFilter]);

  const handleLoadMore = async () => {
    if (!activeProjectId || loadingMore) return;
    const nextLimit = loadedLimit >= 1000 ? loadedLimit + 1000 : loadedLimit === 200 ? 500 : 1000;
    setLoadingMore(true);
    try {
      const rows = await api.listAuditLogs(activeProjectId, nextLimit);
      setExpandedLogs(rows);
      setLoadedLimit(nextLimit);
    } catch (e) {
      showToast("error", `加载更多审计日志失败: ${String(e)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleJump = (log: AuditLogEntry) => {
    if (diffResult?.items.some((i) => i.rel_path === log.rel_path)) {
      setActiveTab("diff");
      setSelectedDiffPath(log.rel_path);
    } else {
      locateInAssetBrowser(log.rel_path);
    }
  };

  const handleRowContextMenu = (e: React.MouseEvent, log: AuditLogEntry) => {
    openContextMenu(e, [
      { type: "header", label: log.rel_path.split("/").pop() || log.rel_path },
      ...(log.note
        ? [
            {
              label: "复制同步备注 / Unity 路径",
              icon: <Copy className="w-3.5 h-3.5 text-emerald-400" />,
              onClick: () => {
                navigator.clipboard.writeText(log.note);
                showToast("info", "已复制同步备注");
              },
            },
          ]
        : []),
      {
        label: "复制资源相对路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => {
          navigator.clipboard.writeText(log.rel_path);
          showToast("info", "已复制资源相对路径");
        },
      },
      { type: "separator" },
      {
        label: "跳转到该变更项",
        icon: <Search className="w-3.5 h-3.5" />,
        onClick: () => {
          setActiveTab("diff");
          if (diffResult?.items.some((i) => i.rel_path === log.rel_path)) {
            setSelectedDiffPath(log.rel_path);
          } else {
            setFilters({ searchQuery: log.rel_path.split("/").pop() || log.rel_path });
          }
        },
      },
    ]);
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-bg-base/40">
      <div className="p-4 border-b border-border-subtle bg-bg-surface space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-400" />
              人工审核与 Agent 同步审计流水（显示 {filteredLogs.length} / 已载入{" "}
              {effectiveLogs.length} 条）
            </h2>
            <p className="text-xs text-text-muted mt-0.5">
              记录每次人工放行、AI 审核落库与 Agent Skill 通过 CLI 回写的同步状态及 Unity 落盘路径。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索路径、备注、操作者..."
                className="w-56 bg-bg-base border border-border-subtle rounded-lg pl-8 pr-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs text-text-primary cursor-pointer"
            >
              <option value="all">全部目标状态</option>
              <option value="approved">已放行</option>
              <option value="rejected">已打回返修</option>
              <option value="synced">已同步</option>
              <option value="ignored">已忽略</option>
              <option value="pending">待审核</option>
            </select>
          </div>
        </div>

        {/* Actor Filter Chips */}
        <div className="flex items-center gap-1.5 text-[11px]">
          {(
            [
              ["all", "全部操作者"],
              ["human", "人工审核"],
              ["cli_agent", "Agent Skill (CLI)"],
              ["ai_review", "AI 自动审核"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              onClick={() => setActorFilter(val)}
              className={`px-2.5 py-1 rounded-full border transition cursor-pointer ${
                actorFilter === val
                  ? "bg-indigo-600/20 border-indigo-500/50 text-indigo-300 font-medium"
                  : "bg-bg-base border-border-subtle text-text-secondary hover:text-text-primary"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {filteredLogs.length === 0 ? (
          <div className="text-center py-16 text-xs text-text-muted">
            {effectiveLogs.length === 0
              ? "暂无审核或同步流转记录。"
              : "当前筛选条件下没有匹配的审计记录。"}
          </div>
        ) : (
          <div className="space-y-2 max-w-4xl">
            {filteredLogs.map((log) => {
              const isAiReview = log.actor.startsWith("agent:");
              const isCliAgent = log.actor === "agent";
              const actorLabel = isCliAgent
                ? "Agent Skill"
                : isAiReview
                  ? `AI 审核 (${log.actor.slice("agent:".length)})`
                  : "人工";
              return (
                <div
                  key={log.id}
                  onClick={() => handleJump(log)}
                  onContextMenu={(e) => handleRowContextMenu(e, log)}
                  title="点击直达查看该资源，右键复制路径或备注"
                  className="bg-bg-surface border border-border-subtle hover:border-indigo-500/45 rounded-xl px-3.5 py-2.5 flex items-start gap-3 transition cursor-pointer"
                >
                  <div
                    className={`mt-0.5 w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                      isCliAgent
                        ? "bg-emerald-500/15 text-emerald-400"
                        : isAiReview
                          ? "bg-violet-500/15 text-violet-400"
                          : "bg-indigo-500/15 text-indigo-400"
                    }`}
                  >
                    {isCliAgent || isAiReview ? (
                      <Bot className="w-4 h-4" />
                    ) : (
                      <User className="w-4 h-4" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-text-primary">{actorLabel}</span>
                      <span className="font-mono text-indigo-300 truncate">{log.rel_path}</span>
                      <span className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
                        <span>
                          {log.from_status ? STATUS_ZH[log.from_status] ?? log.from_status : "新建"}
                        </span>
                        <ArrowRight className="w-3 h-3 text-text-muted" />
                        <strong className="text-text-primary">
                          {STATUS_ZH[log.to_status] ?? log.to_status}
                        </strong>
                      </span>
                      <span className="ml-auto text-[11px] text-text-muted font-mono">
                        {formatDateTime(log.created_at)}
                      </span>
                    </div>
                    {log.note && (
                      <div className="mt-1 text-xs font-mono text-text-secondary bg-bg-elevated rounded-md px-2.5 py-1">
                        {log.note}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {effectiveLogs.length >= loadedLimit && (
              <div className="pt-3 flex justify-center">
                <button
                  onClick={handleLoadMore}
                  disabled={loadingMore}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-bg-surface hover:bg-bg-hover border border-border-subtle text-xs text-text-secondary hover:text-text-primary disabled:opacity-50 cursor-pointer"
                >
                  {loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  加载更多历史记录（当前上限 {loadedLimit} 条）
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
