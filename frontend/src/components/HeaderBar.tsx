import React from "react";
import {
  ArrowRight,
  ChevronDown,
  FileBarChart2,
  FolderPlus,
  FolderTree,
  History,
  Layers,
  LayoutDashboard,
  Pin,
  Radar,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Wifi,
  WifiOff,
} from "lucide-react";
import { formatRevSeq } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import { AgentLiveHeaderPill } from "./AgentLiveMonitor";
import { AgentQuickSwitcher } from "./AgentQuickSwitcher";

export const HeaderBar: React.FC = () => {
  const {
    projects,
    activeProjectId,
    activeTab,
    sourceOnline,
    revisions,
    revisionEntries,
    auditLogs,
    browserRevSelector,
    fromSelector,
    toSelector,
    nasNotices,
    selectProject,
    setActiveTab,
    checkActiveSource,
    setCompareRange,
    selectBrowserRevision,
    setScanModalOpen,
    setProjectModalMode,
    setSettingsModalOpen,
    setReportModalOpen,
    setCommandPaletteOpen,
  } = useVaultStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const notice = activeProjectId ? nasNotices[activeProjectId] : undefined;
  const lintWarnCount = revisionEntries.filter((e) => e.lint_warnings.length > 0).length;

  const isBaselineToLatest =
    fromSelector === "baseline" && toSelector === "latest";

  return (
    <header className="h-13 shrink-0 bg-bg-surface border-b border-border-subtle px-3.5 flex items-center justify-between gap-3 select-none">
      {/* Left: Brand & Project Selector */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 pr-2 border-r border-border-subtle">
          <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center shadow-sm shadow-indigo-500/30">
            <Layers className="w-4 h-4 text-white" />
          </div>
          <span className="font-semibold text-sm tracking-tight text-text-primary">
            ArtVault
          </span>
        </div>

        {projects.length > 0 && (
          <button
            onClick={() => setActiveTab(activeTab === "dashboard" ? "diff" : "dashboard")}
            title="多项目总览首页（查看全部项目的待审/返修/放行状态并一键巡检）"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition cursor-pointer ${
              activeTab === "dashboard"
                ? "bg-indigo-600/20 border-indigo-500/50 text-indigo-300"
                : "bg-bg-elevated hover:bg-bg-hover border-border-subtle text-text-secondary hover:text-text-primary"
            }`}
          >
            <LayoutDashboard className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">项目总览</span>
          </button>
        )}

        {/* Project switcher */}
        <div className="relative flex items-center gap-1.5">
          <div className="relative">
            <select
              value={activeProjectId ?? ""}
              onChange={(e) => {
                if (e.target.value === "__create__") {
                  setProjectModalMode("create");
                } else if (e.target.value) {
                  selectProject(e.target.value);
                }
              }}
              className="appearance-none bg-bg-elevated hover:bg-bg-hover border border-border-subtle rounded-lg pl-3 pr-8 py-1.5 text-xs font-medium text-text-primary focus:outline-none focus:border-indigo-500 max-w-[210px] truncate cursor-pointer"
            >
              {projects.length === 0 && <option value="">暂无监听项目</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              <option value="__create__">+ 新建 NAS 监听项目...</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-text-muted absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>

          {activeProject && (
            <button
              onClick={() => setProjectModalMode("edit")}
              title="当前项目配置（NAS 源目录 / 扫描模式 / 忽略规则 / 大文件策略 / 切图体检）"
              className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary transition cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            onClick={() => setProjectModalMode("create")}
            title="新建 NAS 监听项目"
            className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary transition cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* NAS Connectivity badge */}
        {activeProject && (
          <button
            onClick={() => checkActiveSource()}
            title={`源目录: ${activeProject.source_path}\n点击重新检测 NAS 连通性`}
            className={`hidden xl:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
              sourceOnline === true
                ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-400"
                : sourceOnline === false
                  ? "bg-rose-500/10 border-rose-500/30 text-rose-400"
                  : "bg-bg-elevated border-border-subtle text-text-muted"
            }`}
          >
            {sourceOnline === true ? (
              <Wifi className="w-3 h-3" />
            ) : sourceOnline === false ? (
              <WifiOff className="w-3 h-3" />
            ) : (
              <RefreshCw className="w-3 h-3 animate-spin" />
            )}
            <span className="max-w-[180px] truncate">
              {sourceOnline === true
                ? "NAS 在线"
                : sourceOnline === false
                  ? "NAS 离线"
                  : "检测中"}
            </span>
          </button>
        )}
      </div>

      {/* Center: Contextual Controls per Active Tab */}
      {activeProject && revisions.length > 0 && activeTab === "diff" && (
        <div className="flex items-center gap-1.5 bg-bg-base/80 border border-border-subtle rounded-lg px-2 py-1">
          <span className="text-[11px] text-text-muted px-1">对比</span>
          <select
            value={fromSelector}
            onChange={(e) => setCompareRange(e.target.value, toSelector)}
            className="bg-bg-elevated border border-border-subtle rounded-md px-2 py-1 text-xs text-text-primary focus:outline-none focus:border-indigo-500 cursor-pointer"
          >
            {activeProject.baseline_seq && (
              <option value="baseline">
                📌 当前基线 ({formatRevSeq(activeProject.baseline_seq)})
              </option>
            )}
            <option value="prev">上一版本 (相邻)</option>
            <option value="empty">初始空库</option>
            {revisions.map((r) => (
              <option key={r.id} value={r.id}>
                {formatRevSeq(r.seq_no)}
                {r.is_baseline ? " 📌" : ""}
                {r.note ? ` · ${r.note.slice(0, 12)}` : ""}
              </option>
            ))}
          </select>

          <ArrowRight className="w-3.5 h-3.5 text-text-muted shrink-0" />

          <select
            value={toSelector}
            onChange={(e) => setCompareRange(fromSelector, e.target.value)}
            className="bg-bg-elevated border border-border-subtle rounded-md px-2 py-1 text-xs text-text-primary focus:outline-none focus:border-indigo-500 cursor-pointer"
          >
            <option value="latest">
              最新 ({formatRevSeq(revisions[0].seq_no)})
            </option>
            {revisions.map((r) => (
              <option key={r.id} value={r.id}>
                {formatRevSeq(r.seq_no)}
                {r.is_baseline ? " 📌" : ""}
                {r.note ? ` · ${r.note.slice(0, 12)}` : ""}
              </option>
            ))}
          </select>

          {activeProject.baseline_revision_id &&
            activeProject.baseline_revision_id !== activeProject.latest_revision_id && (
              <button
                onClick={() => setCompareRange("baseline", "latest")}
                title="一键合并对比当前 UI 基线至最新版本"
                className={`ml-1 flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition cursor-pointer ${
                  isBaselineToLatest
                    ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                    : "bg-bg-elevated hover:bg-bg-hover text-text-secondary border border-border-subtle"
                }`}
              >
                <Pin className="w-3 h-3" />
                基线→最新
              </button>
            )}
        </div>
      )}

      {activeProject &&
        revisions.length > 0 &&
        (activeTab === "browser" || activeTab === "lint" || activeTab === "governance") && (
          <div className="flex items-center gap-2 bg-bg-base/80 border border-border-subtle rounded-lg px-2.5 py-1 text-xs">
            <span className="inline-flex items-center gap-1 text-[11px] text-text-muted">
              {activeTab === "lint" ? (
                <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <FolderTree className="w-3.5 h-3.5 text-indigo-400" />
              )}
              {activeTab === "lint"
                ? "体检快照"
                : activeTab === "governance"
                  ? "治理快照"
                  : "浏览快照"}
            </span>
            <select
              value={browserRevSelector}
              onChange={(e) => selectBrowserRevision(e.target.value)}
              className="bg-bg-elevated border border-border-subtle rounded-md px-2 py-1 text-xs text-text-primary focus:outline-none focus:border-indigo-500 cursor-pointer"
            >
              <option value="latest">最新 ({formatRevSeq(revisions[0].seq_no)})</option>
              {revisions.map((r) => (
                <option key={r.id} value={r.id}>
                  {formatRevSeq(r.seq_no)}
                  {r.is_baseline ? " 📌" : ""}
                  {r.note ? ` · ${r.note.slice(0, 12)}` : ""}
                </option>
              ))}
            </select>
            <span className="text-[11px] text-text-muted font-mono">
              {activeTab === "lint"
                ? `${lintWarnCount} 项告警 / ${revisionEntries.length} 资源`
                : `${revisionEntries.length} 项资产`}
            </span>
          </div>
        )}

      {activeProject && activeTab === "audit" && (
        <div className="hidden md:flex items-center gap-1.5 bg-bg-base/80 border border-border-subtle rounded-lg px-3 py-1 text-[11px] text-text-secondary">
          <History className="w-3.5 h-3.5 text-indigo-400" />
          <span>审核与同步审计中心 · 已加载 {auditLogs.length} 条记录</span>
        </div>
      )}

      {/* Right: Primary Actions */}
      <div className="flex items-center gap-2 shrink-0">
        {activeProject && (
          <button
            onClick={() => setScanModalOpen(true)}
            className="relative flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shadow-sm shadow-indigo-600/30 transition cursor-pointer"
          >
            <Radar className="w-3.5 h-3.5" />
            <span>扫描 NAS 变更</span>
            {notice && notice.total > 0 && (
              <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-amber-400 text-slate-950 text-[10px] font-bold animate-pulse">
                {notice.total}
              </span>
            )}
          </button>
        )}

        {activeProject && revisions.length > 0 && (
          <button
            onClick={() => setReportModalOpen(true)}
            title="导出 HTML / Markdown 变更报告"
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs font-medium text-text-secondary hover:text-text-primary transition cursor-pointer"
          >
            <FileBarChart2 className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">导出报告</span>
          </button>
        )}

        <div className="h-5 w-px bg-border-subtle mx-0.5" />

        <AgentLiveHeaderPill />
        <AgentQuickSwitcher />

        <button
          onClick={() => setCommandPaletteOpen(true)}
          title="全局命令与资产快搜 (Ctrl+K)，按 ? 查看快捷键"
          className="hidden md:inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[11px] text-text-muted hover:text-text-primary transition cursor-pointer"
        >
          <Search className="w-3.5 h-3.5" />
          <kbd className="font-mono text-[10px]">Ctrl+K</kbd>
        </button>

        <button
          onClick={() => setSettingsModalOpen(true, "general")}
          title="全局设置（仓库存储、外观、Agent 审核规范与 CLI 接入）"
          className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary transition cursor-pointer"
        >
          <Settings className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
};
