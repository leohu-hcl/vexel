import React, { useCallback, useEffect, useState } from "react";
import {
  Bell,
  Cpu,
  FolderPlus,
  FolderTree,
  GitCompareArrows,
  LayoutDashboard,
  Loader2,
  Radar,
  RefreshCw,
  Rocket,
  ShieldAlert,
} from "lucide-react";
import { api, formatBytes, formatRevSeq, formatShortTime } from "../api/tauri";
import { useVaultStore, type ActiveTab } from "../store/useVaultStore";
import type { ProjectOverviewItem } from "../types";

export const WorkspaceDashboard: React.FC = () => {
  const {
    nasNotices,
    selectProject,
    setActiveTab,
    setProjectModalMode,
    showToast,
  } = useVaultStore();

  const [items, setItems] = useState<ProjectOverviewItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [polling, setPolling] = useState(false);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getWorkspaceOverview();
      setItems(res);
    } catch (e) {
      showToast("error", `加载多项目总览失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const handlePollAll = async () => {
    setPolling(true);
    try {
      const res = await api.pollAllProjectsNow();
      showToast(res.changed_projects > 0 ? "success" : "info", res.message);
      await loadOverview();
    } catch (e) {
      showToast("error", `巡检失败: ${String(e)}`);
    } finally {
      setPolling(false);
    }
  };

  const jumpTo = async (projectId: string, tab: ActiveTab) => {
    await selectProject(projectId);
    setActiveTab(tab);
  };

  const totalPending = items.reduce((s, p) => s + p.review_progress.pending, 0);
  const totalRejected = items.reduce((s, p) => s + (p.review_progress.rejected ?? 0), 0);
  const totalApproved = items.reduce((s, p) => s + p.review_progress.approved, 0);
  const totalLint = items.reduce((s, p) => s + p.latest_lint_warnings, 0);

  return (
    <div className="flex-1 min-w-0 flex flex-col bg-bg-base/40 overflow-hidden">
      {/* Top Hero Bar */}
      <div className="px-6 py-4 border-b border-border-subtle bg-bg-surface flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center text-white shadow-sm">
            <LayoutDashboard className="w-4.5 h-4.5" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-text-primary">
              多项目工作台总览
            </h2>
            <p className="text-[11px] text-text-muted">
              一眼掌握全部 NAS 监听项目的待审积压、打回返修、待同步放行项与切图规范健康度
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <button
            onClick={handlePollAll}
            disabled={polling || items.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-45 text-white font-medium cursor-pointer"
          >
            {polling ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Radar className="w-3.5 h-3.5" />
            )}
            立即巡检全部项目
          </button>
          <button
            onClick={() => setProjectModalMode("create")}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            新建项目
          </button>
          <button
            onClick={loadOverview}
            disabled={loading}
            className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
            title="刷新总览数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Main Scroll Area */}
      <div className="flex-1 overflow-y-auto p-6 space-y-5">
        {/* Global KPI Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle">
            <div className="text-[11px] text-text-muted">监听项目总数</div>
            <div className="text-xl font-mono font-bold text-text-primary mt-0.5">
              {items.length}
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle">
            <div className="text-[11px] text-text-muted">全部待审项</div>
            <div className="text-xl font-mono font-bold text-amber-300 mt-0.5">
              {totalPending}
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle">
            <div className="text-[11px] text-text-muted">待美术返修</div>
            <div className="text-xl font-mono font-bold text-rose-300 mt-0.5">
              {totalRejected}
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle">
            <div className="text-[11px] text-text-muted">已放行待同步</div>
            <div className="text-xl font-mono font-bold text-sky-300 mt-0.5">
              {totalApproved}
            </div>
          </div>
          <div className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle">
            <div className="text-[11px] text-text-muted">全库体检告警</div>
            <div className="text-xl font-mono font-bold text-text-secondary mt-0.5">
              {totalLint}
            </div>
          </div>
        </div>

        {/* Project Cards Grid */}
        {loading && items.length === 0 ? (
          <div className="py-16 flex items-center justify-center gap-2 text-xs text-text-muted">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
            正在汇总各项目快照状态...
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-4">
            {items.map((p) => {
              const notice = nasNotices[p.project_id];
              const rp = p.review_progress;
              const rejectedCnt = rp.rejected ?? 0;
              const tot = Math.max(1, rp.total);
              const modeLabel =
                p.scan_trigger_mode === "auto_ingest"
                  ? "自动入库"
                  : p.scan_trigger_mode === "watch_notify"
                    ? "静默巡检"
                    : "手动";

              return (
                <div
                  key={p.project_id}
                  className="p-4 rounded-2xl bg-bg-surface border border-border-subtle hover:border-indigo-500/45 transition flex flex-col gap-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-semibold text-text-primary truncate">
                          {p.project_name}
                        </h3>
                        <span className="px-1.5 py-0.2 rounded bg-bg-elevated border border-border-subtle text-[10px] text-text-muted">
                          {modeLabel}
                        </span>
                        {p.has_sync_target && (
                          <span
                            title="已配置目标引擎同步目录映射"
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-emerald-500/15 text-emerald-300 text-[10px]"
                          >
                            <Rocket className="w-2.5 h-2.5" />
                            工程映射
                          </span>
                        )}
                        {p.webhook_enabled && (
                          <span
                            title="已启用群通知 Webhook"
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-sky-500/15 text-sky-300 text-[10px]"
                          >
                            <Bell className="w-2.5 h-2.5" />
                            群通知
                          </span>
                        )}
                      </div>
                      <div
                        className="text-[10.5px] font-mono text-text-muted truncate mt-0.5"
                        title={p.source_path}
                      >
                        {p.source_path}
                      </div>
                    </div>

                    {notice && notice.total > 0 && (
                      <span className="shrink-0 px-2 py-0.5 rounded-full bg-amber-400/20 border border-amber-400/50 text-amber-300 text-[10.5px] font-semibold animate-pulse">
                        NAS +{notice.total} 变动
                      </span>
                    )}
                  </div>

                  {/* Snapshot & Scale Metrics */}
                  <div className="grid grid-cols-3 gap-2 p-2.5 rounded-xl bg-bg-base/70 border border-border-subtle/70 text-[11px]">
                    <div>
                      <div className="text-[10px] text-text-muted">基线 → 最新</div>
                      <div className="font-mono font-semibold text-text-primary mt-0.5">
                        {p.baseline_seq ? formatRevSeq(p.baseline_seq) : "—"} →{" "}
                        {p.latest_seq ? formatRevSeq(p.latest_seq) : "无快照"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-text-muted">资产规模</div>
                      <div className="font-mono text-text-secondary mt-0.5">
                        {p.latest_total_files} 项 · {formatBytes(p.latest_total_bytes)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-text-muted">最近入库</div>
                      <div className="font-mono text-text-secondary mt-0.5 truncate">
                        {p.latest_created_at ? formatShortTime(p.latest_created_at) : "—"}
                      </div>
                    </div>
                  </div>

                  {/* Review Funnel Bar */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-text-secondary">
                        待审 <strong className="text-amber-300">{rp.pending}</strong> · 返修{" "}
                        <strong className="text-rose-300">{rejectedCnt}</strong> · 放行{" "}
                        <strong className="text-sky-300">{rp.approved}</strong> · 已同步{" "}
                        <strong className="text-emerald-300">{rp.synced}</strong>
                      </span>
                      {p.latest_lint_warnings > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-amber-300 font-mono text-[10.5px]">
                          <ShieldAlert className="w-3 h-3" />
                          {p.latest_lint_warnings}
                        </span>
                      )}
                    </div>
                    <div className="h-1.5 rounded-full bg-bg-base overflow-hidden flex">
                      {rp.total > 0 ? (
                        <>
                          <div
                            style={{ width: `${(rp.synced / tot) * 100}%` }}
                            className="bg-emerald-500"
                          />
                          <div
                            style={{ width: `${(rp.approved / tot) * 100}%` }}
                            className="bg-sky-500"
                          />
                          <div
                            style={{ width: `${(rejectedCnt / tot) * 100}%` }}
                            className="bg-rose-500"
                          />
                          <div
                            style={{ width: `${(rp.pending / tot) * 100}%` }}
                            className="bg-amber-500/80"
                          />
                          <div
                            style={{ width: `${(rp.ignored / tot) * 100}%` }}
                            className="bg-zinc-500/60"
                          />
                        </>
                      ) : (
                        <div className="w-full bg-emerald-500/35" />
                      )}
                    </div>
                  </div>

                  {/* Quick Jump Buttons */}
                  <div className="pt-1 flex items-center gap-1.5 text-[11px]">
                    <button
                      onClick={() => jumpTo(p.project_id, "diff")}
                      className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium cursor-pointer"
                    >
                      <GitCompareArrows className="w-3.5 h-3.5" />
                      变更核对
                    </button>
                    <button
                      onClick={() => jumpTo(p.project_id, "browser")}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
                    >
                      <FolderTree className="w-3.5 h-3.5" />
                      素材库
                    </button>
                    <button
                      onClick={() => jumpTo(p.project_id, "governance")}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      治理
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
