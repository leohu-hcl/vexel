import React, { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { Copy, FolderPlus, Loader2, X } from "lucide-react";
import { formatRevSeq } from "./api/tauri";
import { AgentLiveMonitor } from "./components/AgentLiveMonitor";
import { AssetBrowserPane } from "./components/AssetBrowserPane";
import { AuditLogPane } from "./components/AuditLogPane";
import { ChangeListPane } from "./components/ChangeListPane";
import { CommandPalette } from "./components/CommandPalette";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { ContextMenuHost, useContextMenuStore } from "./components/ContextMenu";
import { filterDiffItems } from "./components/diffFilterUtils";
import { DirectoryReportModal } from "./components/DirectoryReportModal";
import { DirectoryReviewModal } from "./components/DirectoryReviewModal";
import { GovernancePane } from "./components/GovernancePane";
import { HeaderBar } from "./components/HeaderBar";
import { InspectorPane } from "./components/InspectorPane";
import { LintCenterPane } from "./components/LintCenterPane";
import { OnboardingModal } from "./components/OnboardingModal";
import { ProjectModal } from "./components/ProjectModal";
import { ReportModal } from "./components/ReportModal";
import { ScanPreviewModal } from "./components/ScanPreviewModal";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { SyncProjectModal } from "./components/SyncProjectModal";
import { WorkspaceDashboard } from "./components/WorkspaceDashboard";
import { useVaultStore } from "./store/useVaultStore";
import type {
  AgentBatchProgressEvent,
  AgentStreamEvent,
  AutoIngestNotice,
  NasChangeNotice,
} from "./types";

export default function App() {
  const {
    loading,
    needsOnboarding,
    projects,
    activeProjectId,
    activeTab,
    diffResult,
    selectedDiffPath,
    searchQuery,
    filterChangeType,
    filterReviewStatus,
    onlyDimChanged,
    onlyLint,
    onlyMetadataOnly,
    toasts,
    syncModalRequest,
    bootstrap,
    refreshActiveProject,
    setSelectedDiffPath,
    updateItemReview,
    undoLastReview,
    setProjectModalMode,
    closeSyncModal,
    setCommandPaletteOpen,
    setShortcutsModalOpen,
    setNasNotice,
    handleAgentBatchProgress,
    handleAgentStreamEvent,
    showToast,
    clearToast,
    pauseToast,
    resumeToast,
  } = useVaultStore();

  // Suppress default browser context menu globally except inside editable inputs or highlighted text
  useEffect(() => {
    const onGlobalContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest("pre")
        ) {
          return;
        }
      }
      const sel = window.getSelection()?.toString().trim();
      if (sel) return;
      e.preventDefault();
      useContextMenuStore.getState().close();
    };
    window.addEventListener("contextmenu", onGlobalContextMenu);
    return () => window.removeEventListener("contextmenu", onGlobalContextMenu);
  }, []);

  // Bootstrap on mount
  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // Listen for Rust backend events (external CLI updates, background NAS watcher alerts)
  useEffect(() => {
    const unsubs: (() => void)[] = [];
    let alive = true;

    (async () => {
      try {
        const u1 = await listen("vault:external-change", () => {
          if (alive) refreshActiveProject();
        });
        const u2 = await listen<NasChangeNotice>("vault:nas-changes-detected", (ev) => {
          if (!alive) return;
          setNasNotice(ev.payload);
          showToast(
            "info",
            `后台巡检：${ev.payload.project_name} 发现 ${ev.payload.total} 项 NAS 变更`,
          );
        });
        const u3 = await listen<AutoIngestNotice>("vault:auto-ingested", (ev) => {
          if (!alive) return;
          showToast(
            "success",
            `${ev.payload.project_name} 已自动入库 ${formatRevSeq(ev.payload.seq_no)}`,
          );
          refreshActiveProject();
        });
        const u4 = await listen<AgentBatchProgressEvent>("vault:agent-batch-progress", (ev) => {
          if (!alive) return;
          handleAgentBatchProgress(ev.payload);
        });
        const uStream = await listen<AgentStreamEvent>("vault:agent-stream", (ev) => {
          if (!alive) return;
          handleAgentStreamEvent(ev.payload);
        });
        const u5 = await listen<{ changed_projects: number; message: string }>(
          "vault:poll-all-finished",
          (ev) => {
            if (!alive) return;
            if (ev.payload.changed_projects === 0 && ev.payload.message) {
              showToast("info", `托盘巡检：${ev.payload.message}`);
            }
          },
        );
        unsubs.push(u1, u2, u3, u4, uStream, u5);
      } catch {
        // Not running inside Tauri webview (e.g. plain browser preview)
      }
    })();

    return () => {
      alive = false;
      unsubs.forEach((fn) => fn());
    };
  }, [refreshActiveProject, setNasNotice, handleAgentBatchProgress, handleAgentStreamEvent, showToast]);

  // Fast keyboard review workflow in Diff tab (J/K or ArrowUp/Down navigate VISIBLE filtered list,
  // A approve, S sync, I ignore, Ctrl+Z undo) + Global Ctrl+K Command Palette & ? Shortcuts Cheatsheet.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const st = useVaultStore.getState();
        setCommandPaletteOpen(!st.commandPaletteOpen);
        return;
      }

      if (useVaultStore.getState().hasAnyModalOpen()) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "?") {
        e.preventDefault();
        setShortcutsModalOpen(true);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "z") {
        if (useVaultStore.getState().reviewUndoStack.length > 0) {
          e.preventDefault();
          undoLastReview();
        }
        return;
      }

      if (activeTab !== "diff" || !diffResult || diffResult.items.length === 0) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const items = filterDiffItems(diffResult.items, {
        searchQuery,
        filterChangeType,
        filterReviewStatus,
        onlyDimChanged,
        onlyLint,
        onlyMetadataOnly,
      });
      if (items.length === 0) return;

      const curIdx = items.findIndex((i) => i.rel_path === selectedDiffPath);
      const curItem = curIdx >= 0 ? items[curIdx] : null;

      if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") {
        e.preventDefault();
        const next = items[Math.min(items.length - 1, Math.max(0, curIdx + 1))];
        if (next) setSelectedDiffPath(next.rel_path);
      } else if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") {
        e.preventDefault();
        const prev = items[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)];
        if (prev) setSelectedDiffPath(prev.rel_path);
      } else if (curItem && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        updateItemReview(curItem, { status: "approved" });
      } else if (curItem && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        updateItemReview(curItem, { status: "rejected" });
      } else if (curItem && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        updateItemReview(curItem, { status: "synced" });
      } else if (curItem && (e.key === "i" || e.key === "I")) {
        e.preventDefault();
        updateItemReview(curItem, { status: "ignored" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTab,
    diffResult,
    selectedDiffPath,
    searchQuery,
    filterChangeType,
    filterReviewStatus,
    onlyDimChanged,
    onlyLint,
    onlyMetadataOnly,
    setSelectedDiffPath,
    updateItemReview,
    undoLastReview,
    setCommandPaletteOpen,
    setShortcutsModalOpen,
  ]);

  if (loading) {
    return (
      <div className="h-screen w-screen bg-bg-base flex flex-col items-center justify-center gap-3 text-text-muted text-xs">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-400" />
        <span>正在启动 ArtVault...</span>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-bg-base text-text-primary overflow-hidden">
      <HeaderBar />

      {!needsOnboarding && projects.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <div className="w-14 h-14 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center mb-4">
            <FolderPlus className="w-7 h-7 text-indigo-400" />
          </div>
          <h2 className="text-base font-semibold text-text-primary">尚未绑定任何 NAS 美术目录</h2>
          <p className="text-xs text-text-muted mt-1.5 max-w-md">
            添加一个 NAS 监听项目（例如 <code className="font-mono">\\NAS\Public\MyGame\Art</code>），即可开始一键扫描入库与可视化差异核对。
          </p>
          <button
            onClick={() => setProjectModalMode("create")}
            className="mt-5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
          >
            + 新建首个 NAS 监听项目
          </button>
        </div>
      ) : (
        <main className="flex-1 flex min-h-0 overflow-hidden">
          {activeTab === "dashboard" ? (
            <WorkspaceDashboard />
          ) : (
            <>
              {activeProjectId && <Sidebar />}
              {activeTab === "diff" && (
                <>
                  <ChangeListPane />
                  <InspectorPane />
                </>
              )}
              {activeTab === "browser" && <AssetBrowserPane />}
              {activeTab === "lint" && <LintCenterPane />}
              {activeTab === "governance" && <GovernancePane />}
              {activeTab === "audit" && <AuditLogPane />}
            </>
          )}
        </main>
      )}

      {/* Modals & Unified Context Menu */}
      <OnboardingModal />
      <ScanPreviewModal />
      <ProjectModal />
      <SettingsModal />
      <ReportModal />
      <SyncProjectModal
        open={Boolean(syncModalRequest)}
        title={syncModalRequest?.title}
        project={projects.find((p) => p.id === activeProjectId) ?? null}
        fromSelector={syncModalRequest?.fromSelector ?? null}
        toSelector={syncModalRequest?.toSelector ?? "latest"}
        relPaths={syncModalRequest?.relPaths ?? null}
        statusFilter={syncModalRequest?.statusFilter ?? null}
        onClose={closeSyncModal}
        onSynced={() => {
          refreshActiveProject();
        }}
        onOpenMappings={() => {
          closeSyncModal();
          setProjectModalMode("edit");
        }}
        showToast={showToast}
      />
      <DirectoryReviewModal />
      <DirectoryReportModal />
      <ConfirmDialog />
      <CommandPalette />
      <ContextMenuHost />
      <AgentLiveMonitor />

      {/* Stacked Floating Toasts (hover pauses auto-dismiss, errors support copy) */}
      {toasts.length > 0 && (
        <div className="fixed bottom-5 right-5 z-[95] flex flex-col gap-2 max-w-md pointer-events-none">
          {toasts.map((t) => (
            <div
              key={t.id}
              onMouseEnter={() => pauseToast(t.id)}
              onMouseLeave={() => resumeToast(t.id)}
              className={`pointer-events-auto flex items-start gap-2 px-3.5 py-2.5 rounded-xl border shadow-xl text-xs font-medium backdrop-blur-sm ${
                t.kind === "success"
                  ? "bg-emerald-950/95 border-emerald-500/45 text-emerald-100"
                  : t.kind === "error"
                    ? "bg-rose-950/95 border-rose-500/45 text-rose-100"
                    : "bg-bg-elevated/95 border-indigo-500/45 text-text-primary"
              }`}
            >
              <span className="flex-1 break-words leading-relaxed select-text">{t.text}</span>
              <div className="flex items-center gap-1 shrink-0 pt-0.5">
                {t.kind === "error" && (
                  <button
                    onClick={() => navigator.clipboard.writeText(t.text).catch(() => {})}
                    title="复制错误详情"
                    className="p-0.5 rounded hover:bg-white/10 opacity-75 hover:opacity-100 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                  </button>
                )}
                <button
                  onClick={() => clearToast(t.id)}
                  title="关闭"
                  className="p-0.5 rounded hover:bg-white/10 opacity-75 hover:opacity-100 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
