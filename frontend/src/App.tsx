import React, { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { FolderPlus, Loader2 } from "lucide-react";
import { formatRevSeq } from "./api/tauri";
import { AssetBrowserPane } from "./components/AssetBrowserPane";
import { AuditLogPane } from "./components/AuditLogPane";
import { ChangeListPane } from "./components/ChangeListPane";
import { ContextMenuHost, useContextMenuStore } from "./components/ContextMenu";
import { DirectoryReportModal } from "./components/DirectoryReportModal";
import { DirectoryReviewModal } from "./components/DirectoryReviewModal";
import { HeaderBar } from "./components/HeaderBar";
import { InspectorPane } from "./components/InspectorPane";
import { LintCenterPane } from "./components/LintCenterPane";
import { OnboardingModal } from "./components/OnboardingModal";
import { ProjectModal } from "./components/ProjectModal";
import { ReportModal } from "./components/ReportModal";
import { ScanPreviewModal } from "./components/ScanPreviewModal";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { useVaultStore } from "./store/useVaultStore";
import type { AgentBatchProgressEvent, AutoIngestNotice, NasChangeNotice } from "./types";

export default function App() {
  const {
    loading,
    needsOnboarding,
    projects,
    activeProjectId,
    activeTab,
    diffResult,
    selectedDiffPath,
    toast,
    bootstrap,
    refreshActiveProject,
    setSelectedDiffPath,
    updateItemReview,
    setProjectModalMode,
    setNasNotice,
    handleAgentBatchProgress,
    showToast,
    clearToast,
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
        const u5 = await listen<{ changed_projects: number; message: string }>(
          "vault:poll-all-finished",
          (ev) => {
            if (!alive) return;
            if (ev.payload.changed_projects === 0 && ev.payload.message) {
              showToast("info", `托盘巡检：${ev.payload.message}`);
            }
          },
        );
        unsubs.push(u1, u2, u3, u4, u5);
      } catch {
        // Not running inside Tauri webview (e.g. plain browser preview)
      }
    })();

    return () => {
      alive = false;
      unsubs.forEach((fn) => fn());
    };
  }, [refreshActiveProject, setNasNotice, handleAgentBatchProgress, showToast]);

  // Fast keyboard review workflow in Diff tab (J/K or ArrowUp/Down navigate, A approve, S sync, I ignore)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeTab !== "diff" || !diffResult || diffResult.items.length === 0) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const items = diffResult.items;
      const curIdx = items.findIndex((i) => i.rel_path === selectedDiffPath);
      const curItem = curIdx >= 0 ? items[curIdx] : null;

      if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") {
        e.preventDefault();
        const next = items[Math.min(items.length - 1, Math.max(0, curIdx + 1))];
        if (next) setSelectedDiffPath(next.rel_path);
      } else if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") {
        e.preventDefault();
        const prev = items[Math.max(0, curIdx - 1)];
        if (prev) setSelectedDiffPath(prev.rel_path);
      } else if (curItem && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        updateItemReview(curItem, { status: "approved" });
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
  }, [activeTab, diffResult, selectedDiffPath, setSelectedDiffPath, updateItemReview]);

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
          {activeProjectId && <Sidebar />}
          {activeTab === "diff" && (
            <>
              <ChangeListPane />
              <InspectorPane />
            </>
          )}
          {activeTab === "browser" && <AssetBrowserPane />}
          {activeTab === "lint" && <LintCenterPane />}
          {activeTab === "audit" && <AuditLogPane />}
        </main>
      )}

      {/* Modals & Unified Context Menu */}
      <OnboardingModal />
      <ScanPreviewModal />
      <ProjectModal />
      <SettingsModal />
      <ReportModal />
      <DirectoryReviewModal />
      <DirectoryReportModal />
      <ContextMenuHost />

      {/* Floating Toast */}
      {toast && (
        <div
          onClick={clearToast}
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-xl border shadow-xl text-xs font-medium cursor-pointer max-w-md ${
            toast.kind === "success"
              ? "bg-emerald-950/95 border-emerald-500/40 text-emerald-200"
              : toast.kind === "error"
                ? "bg-rose-950/95 border-rose-500/40 text-rose-200"
                : "bg-bg-elevated border-indigo-500/40 text-text-primary"
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}
