import React from "react";
import { ArrowRight, Bot, Copy, History, Search, User } from "lucide-react";
import { formatDateTime } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { AuditLogEntry } from "../types";
import { openContextMenu } from "./ContextMenu";

const STATUS_ZH: Record<string, string> = {
  pending: "待审核",
  approved: "已放行",
  synced: "已同步",
  ignored: "已忽略",
};

export const AuditLogPane: React.FC = () => {
  const { auditLogs, diffResult, setActiveTab, setSelectedDiffPath, setFilters, showToast } =
    useVaultStore();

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
      <div className="p-4 border-b border-border-subtle bg-bg-surface">
        <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
          <History className="w-4 h-4 text-indigo-400" />
          人工审核与 Agent 同步审计流水（最近 {auditLogs.length} 条）
        </h2>
        <p className="text-xs text-text-muted mt-0.5">
          记录每次人工放行与未来 Agent Skill 通过 CLI 回写的同步状态及 Unity 落盘路径。
        </p>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {auditLogs.length === 0 ? (
          <div className="text-center py-16 text-xs text-text-muted">
            暂无审核或同步流转记录。
          </div>
        ) : (
          <div className="space-y-2 max-w-4xl">
            {auditLogs.map((log) => (
              <div
                key={log.id}
                onContextMenu={(e) => handleRowContextMenu(e, log)}
                className="bg-bg-surface border border-border-subtle hover:border-border-strong rounded-xl px-3.5 py-2.5 flex items-start gap-3 transition"
              >
                <div
                  className={`mt-0.5 w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                    log.actor === "agent"
                      ? "bg-emerald-500/15 text-emerald-400"
                      : "bg-indigo-500/15 text-indigo-400"
                  }`}
                >
                  {log.actor === "agent" ? (
                    <Bot className="w-4 h-4" />
                  ) : (
                    <User className="w-4 h-4" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-text-primary">
                      {log.actor === "agent" ? "Agent Skill" : "人工"}
                    </span>
                    <span className="font-mono text-indigo-300 truncate">{log.rel_path}</span>
                    <span className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
                      <span>{log.from_status ? STATUS_ZH[log.from_status] ?? log.from_status : "新建"}</span>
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
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
