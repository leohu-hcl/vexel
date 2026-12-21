import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ArrowDownToLine,
  Blocks,
  HardDrive,
  PanelRight,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { Button, IconRailButton, Kbd } from "@vexel/ui-kit";
import type { CommandRegistration } from "@vexel/sdk";
import { BUILTIN_PLUGINS } from "./builtins/m1Plugins";
import { isTauriEnv } from "./runtime/hostApi";
import { PluginErrorBoundary } from "./runtime/PluginErrorBoundary";
import { useContributionRegistry } from "./runtime/contributionRegistry";
import { usePluginManager } from "./runtime/pluginLoader";
import { useUpdateStore } from "./runtime/updateStore";
import { useWorkspaceStore } from "./runtime/workspaceStore";
import { CommandPalette } from "./shell/CommandPalette";
import { ContextMenuHost } from "./shell/ContextMenuHost";
import { useContextMenuStore } from "./shell/contextMenuStore";
import { PluginManagerModal } from "./shell/PluginManagerModal";
import { StorageSettingsModal } from "./shell/StorageSettingsModal";
import { ToastHost } from "./shell/ToastHost";
import { useToastStore } from "./shell/toastStore";
import { UpdateModal } from "./shell/UpdateModal";
import { WorkspaceSwitcher } from "./shell/WorkspaceSwitcher";

const INSPECTOR_STORAGE_KEY = "vexel.ui.inspectorOpen";

const InspectorSidebar = memo(function InspectorSidebar({
  onDisablePlugin,
}: {
  onDisablePlugin: (pluginId: string) => void;
}) {
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);
  const activeWorkspace = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null,
  );
  const selectedAsset = useWorkspaceStore((s) => s.selectedAsset);

  const visibleInspectorPanels = useMemo(
    () =>
      inspectorPanels.filter((entry) =>
        entry.item.when ? entry.item.when(selectedAsset, activeWorkspace) : true,
      ),
    [inspectorPanels, selectedAsset, activeWorkspace],
  );

  return (
    <aside className="w-[244px] shrink-0 bg-vx-rail border-l border-vx-line-strong flex flex-col overflow-y-auto">
      <div className="h-9 px-3 border-b border-vx-line-strong flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="vx-eyebrow text-vx-ink-soft">检视器</span>
          <span className="vx-mono text-[10px] px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-surface text-vx-ink-muted leading-none">
            {visibleInspectorPanels.length}
          </span>
        </div>
      </div>
      {visibleInspectorPanels.length === 0 ? (
        <div className="p-4 flex flex-col items-center justify-center text-center gap-2 text-[11.5px] text-vx-ink-muted">
          <SlidersHorizontal className="w-4 h-4 opacity-50" />
          <span>暂无已激活的检视器面板</span>
        </div>
      ) : (
        visibleInspectorPanels.map((entry) => (
          <PluginErrorBoundary
            key={`${entry.pluginId}:${entry.item.id}`}
            pluginId={entry.pluginId}
            slotName={`inspector:${entry.item.id}`}
            onDisablePlugin={onDisablePlugin}
          >
            <entry.item.Component workspace={activeWorkspace} asset={selectedAsset} />
          </PluginErrorBoundary>
        ))
      )}
    </aside>
  );
});

export default function App() {
  const bootstrap = usePluginManager((s) => s.bootstrap);
  const activateByEvent = usePluginManager((s) => s.activateByEvent);
  const togglePlugin = usePluginManager((s) => s.togglePlugin);
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);
  const pluginBootstrapped = usePluginManager((s) => s.bootstrapped);
  const pluginCount = pluginRecords.length;
  const activeCount = useMemo(
    () => Object.values(pluginStatuses).filter((st) => st === "active").length,
    [pluginStatuses],
  );
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const pluginCommands = useContributionRegistry((s) => s.commands);
  const pushToast = useToastStore((s) => s.push);
  const showContextMenu = useContextMenuStore((s) => s.show);

  const activeViewId = useWorkspaceStore((s) => s.activeViewId);
  const setActiveViewId = useWorkspaceStore((s) => s.focusView);
  const refreshWorkspaces = useWorkspaceStore((s) => s.refreshWorkspaces);
  const selectedAsset = useWorkspaceStore((s) => s.selectedAsset);
  const activeWorkspace = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null,
  );
  const [mountedViewIds, setMountedViewIds] = useState<string[]>(() =>
    activeViewId ? [activeViewId] : [],
  );
  const paletteOpen = useWorkspaceStore((s) => s.paletteOpen);
  const setPaletteOpen = useWorkspaceStore((s) => s.setPaletteOpen);
  const managerOpen = useWorkspaceStore((s) => s.managerOpen);
  const setManagerOpen = useWorkspaceStore((s) => s.setManagerOpen);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(INSPECTOR_STORAGE_KEY);
      if (saved === "0") return false;
      if (saved === "1") return true;
    } catch {
      // ignore storage errors
    }
    return typeof window === "undefined" ? true : window.innerWidth >= 1340;
  });
  const storageModalOpen = useWorkspaceStore((s) => s.storageModalOpen);
  const setStorageModalOpen = useWorkspaceStore((s) => s.setStorageModalOpen);
  const [droppedVpkgPath, setDroppedVpkgPath] = useState<string | null>(null);

  const appVersion = useUpdateStore((s) => s.currentVersion);
  const updateInfo = useUpdateStore((s) => s.updateInfo);
  const skippedUpdateVersion = useUpdateStore((s) => s.skippedVersion);
  const updateChecking = useUpdateStore((s) => s.checking);
  const updateModalOpen = useUpdateStore((s) => s.modalOpen);
  const initAppVersion = useUpdateStore((s) => s.initVersion);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const setUpdateModalOpen = useUpdateStore((s) => s.setModalOpen);
  const hasVisibleUpdate = Boolean(
    updateInfo?.hasUpdate && updateInfo.latestVersion !== skippedUpdateVersion,
  );

  const toggleInspector = useCallback(() => {
    setInspectorOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(INSPECTOR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleDisablePlugin = useCallback(
    (pid: string) => {
      void togglePlugin(pid, false);
    },
    [togglePlugin],
  );

  useEffect(() => {
    void refreshWorkspaces();
    void bootstrap(BUILTIN_PLUGINS, pushToast);
    void initAppVersion();
    if (!isTauriEnv()) return;
    const timer = window.setTimeout(() => {
      void checkForUpdates({ silent: true, openModal: false });
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [bootstrap, pushToast, refreshWorkspaces, initAppVersion, checkForUpdates]);

  // Global drag-and-drop .vpkg hot installation handler in Tauri desktop host
  useEffect(() => {
    if (!isTauriEnv()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active || event.payload.type !== "drop") return;
        const vpkg = event.payload.paths.find((p) => p.toLowerCase().endsWith(".vpkg"));
        if (vpkg) {
          setDroppedVpkgPath(vpkg);
          setManagerOpen(true);
        }
      })
      .then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // Keep active view valid after startup plugins finish registering (and if its owning plugin is disabled at runtime)
  useEffect(() => {
    if (!pluginBootstrapped || activityRail.length === 0) return;
    if (!activityRail.some((r) => r.item.id === activeViewId)) {
      const firstVisible = activityRail.find((r) => !r.item.hiddenInRail) ?? activityRail[0];
      setActiveViewId(firstVisible.item.id);
    }
  }, [pluginBootstrapped, activityRail, activeViewId, setActiveViewId]);

  // Trigger lazy plugin activation events on view switch, workspace source change, and asset selection
  useEffect(() => {
    if (!activeViewId) return;
    void activateByEvent(`onView:${activeViewId}`);
  }, [activeViewId, activateByEvent]);

  useEffect(() => {
    if (!activeWorkspace?.sourceKind) return;
    void activateByEvent(`onWorkspaceSource:${activeWorkspace.sourceKind}`);
  }, [activeWorkspace?.sourceKind, activateByEvent]);

  useEffect(() => {
    if (!selectedAsset) return;
    const base = (selectedAsset.assetRef.relPath.split("/").pop() ?? "").toLowerCase();
    const dotIdx = base.lastIndexOf(".");
    if (dotIdx >= 0 && dotIdx < base.length - 1) {
      const ext = base.slice(dotIdx + 1);
      void activateByEvent(`onFileExt:${ext}`);
      const prevDot = base.lastIndexOf(".", dotIdx - 1);
      if (prevDot >= 0 && prevDot < dotIdx - 1) {
        const compoundExt = base.slice(prevDot + 1);
        void activateByEvent(`onFileExt:${compoundExt}`);
      }
    }
    void activateByEvent(`onAssetKind:${selectedAsset.kind}`);
  }, [selectedAsset?.assetRef.relPath, selectedAsset?.kind, activateByEvent]);

  const activeEntry =
    activityRail.find((r) => r.item.id === activeViewId) ??
    activityRail.find((r) => !r.item.hiddenInRail) ??
    activityRail[0];

  const primaryRail = useMemo(
    () => activityRail.filter((r) => !r.item.hiddenInRail && (r.item.order ?? 100) < 80),
    [activityRail],
  );
  const utilityRail = useMemo(
    () => activityRail.filter((r) => !r.item.hiddenInRail && (r.item.order ?? 100) >= 80),
    [activityRail],
  );

  // Keep visited views mounted (preserve gallery scroll/tree/filters & review selection across tab switches)
  useEffect(() => {
    if (!activeEntry) return;
    setMountedViewIds((prev) =>
      prev.includes(activeEntry.item.id) ? prev : [...prev, activeEntry.item.id],
    );
  }, [activeEntry?.item.id]);

  const mountedEntries = useMemo(() => {
    const wanted = new Set(mountedViewIds);
    if (activeEntry) wanted.add(activeEntry.item.id);
    return activityRail.filter((r) => wanted.has(r.item.id));
  }, [activityRail, mountedViewIds, activeEntry]);

  // Global Ctrl+K Command Palette, Ctrl+\ Inspector Toggle, & registered command shortcuts
  useEffect(() => {
    const matchesShortcut = (e: KeyboardEvent, shortcut: string): boolean => {
      const tokens = shortcut
        .trim()
        .toLowerCase()
        .split(/[\s+]+/)
        .filter(Boolean);
      if (tokens.length === 0) return false;
      const needCtrl = tokens.includes("ctrl") || tokens.includes("cmd") || tokens.includes("meta");
      const needShift = tokens.includes("shift");
      const needAlt = tokens.includes("alt");
      const keyToken = tokens.find(
        (t) => t !== "ctrl" && t !== "cmd" && t !== "meta" && t !== "shift" && t !== "alt",
      );
      if (!keyToken) return false;
      return (
        (e.ctrlKey || e.metaKey) === needCtrl &&
        e.shiftKey === needShift &&
        e.altKey === needAlt &&
        e.key.toLowerCase() === keyToken
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === "\\") {
        e.preventDefault();
        toggleInspector();
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
      if (paletteOpen || managerOpen || storageModalOpen || updateModalOpen) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      for (const reg of pluginCommands) {
        if (reg.item.shortcut && matchesShortcut(e, reg.item.shortcut)) {
          e.preventDefault();
          void reg.item.run();
          return;
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pluginCommands, paletteOpen, managerOpen, storageModalOpen, updateModalOpen, toggleInspector]);

  const hostCommands = useMemo<CommandRegistration[]>(
    () => [
      {
        id: "host.toggleInspector",
        title: inspectorOpen ? "收起右侧检视器面板（扩大画布空间）" : "展开右侧检视器面板",
        category: "View",
        shortcut: "Ctrl \\",
        run: toggleInspector,
      },
      {
        id: "host.openStorageSettings",
        title: "存储与缓存设置（更改本地数据目录 / 迁移 / 清理缓存）",
        category: "Host",
        run: () => setStorageModalOpen(true),
      },
      {
        id: "host.openPluginManager",
        title: "打开 L3 插件管理器（安装 / 启停插件）",
        category: "Host",
        run: () => setManagerOpen(true),
      },
      {
        id: "host.checkAppUpdate",
        title: appVersion
          ? `检查应用更新（当前 v${appVersion}）`
          : "检查应用更新（GitHub Releases）",
        category: "Host",
        run: () => {
          void checkForUpdates({ silent: false, openModal: true });
        },
      },
      ...activityRail.map((r) => ({
        id: `host.focus.${r.item.id}`,
        title: `切换视图：${r.item.title}`,
        category: "View",
        run: () => setActiveViewId(r.item.id),
      })),
      ...pluginRecords
        .filter((rec) => rec.enabled && pluginStatuses[rec.manifest.id] !== "active")
        .flatMap((rec) =>
          (rec.manifest.contributes?.activityRail ?? [])
            .filter((decl) => !activityRail.some((r) => r.item.id === decl.id))
            .map((decl) => ({
              id: `host.focus.${decl.id}`,
              title: `切换视图：${decl.title}`,
              category: "View",
              run: async () => {
                await activateByEvent(`onView:${decl.id}`);
                setActiveViewId(decl.id);
              },
            })),
        ),
    ],
    [
      activityRail,
      pluginRecords,
      pluginStatuses,
      activateByEvent,
      inspectorOpen,
      toggleInspector,
      setStorageModalOpen,
      setActiveViewId,
      appVersion,
      checkForUpdates,
    ],
  );

  return (
    <div
      className="h-screen w-screen flex flex-col bg-vx-ground text-vx-ink overflow-hidden select-none"
      onContextMenu={(e) => {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
          { type: "header", label: "Vexel Studio Shell" },
          {
            label: "打开命令面板",
            shortcut: "Ctrl K",
            onClick: () => setPaletteOpen(true),
          },
          {
            label: inspectorOpen ? "收起右侧检视器" : "展开右侧检视器",
            shortcut: "Ctrl \\",
            onClick: toggleInspector,
          },
          { type: "separator" },
          {
            label: "存储与缓存设置",
            onClick: () => setStorageModalOpen(true),
          },
          {
            label: "打开 L3 插件管理器",
            onClick: () => setManagerOpen(true),
          },
          {
            label: appVersion ? `检查应用更新 (v${appVersion})` : "检查应用更新",
            onClick: () => {
              void checkForUpdates({ silent: false, openModal: true });
            },
          },
        ]);
      }}
    >
      {/* Top Global Studio Context Bar (38px — Single Workspace Context + Command Palette + Inspector Toggle) */}
      <header className="h-[38px] shrink-0 bg-vx-rail border-b border-vx-line-strong flex items-center justify-between pr-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-[56px] h-[38px] shrink-0 border-r border-vx-line-strong flex items-center justify-center vx-mono font-bold text-[12px] tracking-[0.06em] text-vx-studio">
            VX
          </div>

          <WorkspaceSwitcher />

          {activeEntry && (
            <>
              <span className="text-vx-line-strong select-none hidden sm:inline">/</span>
              <span className="text-[12px] font-medium text-vx-ink-soft truncate hidden sm:inline">
                {activeEntry.item.title}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 pl-2">
          {hasVisibleUpdate && updateInfo ? (
            <button
              type="button"
              onClick={() => setUpdateModalOpen(true)}
              title={`发现新版本 v${updateInfo.latestVersion}，点击查看更新详情`}
              className="h-[26px] px-2.5 rounded-[6px] border border-vx-studio/45 bg-vx-studio/16 text-[11px] font-medium text-[#7dd3fc] hover:bg-vx-studio/24 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors duration-120"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              <ArrowDownToLine className="w-3 h-3" />
              <span>新版本 v{updateInfo.latestVersion}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void checkForUpdates({ silent: false, openModal: true })}
              title={
                updateChecking
                  ? "正在检查更新…"
                  : appVersion
                    ? `检查应用更新（当前 v${appVersion}）`
                    : "检查应用更新"
              }
              aria-label="检查应用更新"
              className="w-[26px] h-[26px] rounded-[6px] border border-transparent text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] inline-flex items-center justify-center cursor-pointer transition-colors duration-120"
            >
              <ArrowDownToLine className={`w-3.5 h-3.5 ${updateChecking ? "animate-pulse text-[#67c2ff]" : ""}`} />
            </button>
          )}

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="h-[26px] px-2.5 rounded-[6px] border border-vx-line bg-vx-surface text-[11px] text-vx-ink-muted hover:text-vx-ink-soft hover:border-white/[0.14] inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)]"
          >
            <Search className="w-3 h-3" />
            <span>搜索命令…</span>
            <Kbd>Ctrl K</Kbd>
          </button>

          <button
            type="button"
            onClick={toggleInspector}
            title={inspectorOpen ? "收起右侧检视器 (Ctrl+\\)" : "展开右侧检视器 (Ctrl+\\)"}
            aria-label={inspectorOpen ? "收起右侧检视器" : "展开右侧检视器"}
            className={`w-[26px] h-[26px] rounded-[6px] border inline-flex items-center justify-center cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] ${
              inspectorOpen
                ? "border-vx-studio/40 bg-vx-studio/16 text-[#67c2ff]"
                : "border-transparent text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06]"
            }`}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Main 3-Pane Studio Shell — Single Left Navigation Rail (56px, Icon + Label) */}
      <div className="flex-1 min-h-0 flex">
        <nav className="w-[56px] shrink-0 bg-vx-rail border-r border-vx-line-strong py-2 flex flex-col items-center gap-1">
          {primaryRail.map((entry) => (
            <IconRailButton
              key={`${entry.pluginId}:${entry.item.id}`}
              active={entry.item.id === activeEntry?.item.id}
              title={entry.item.title}
              label={entry.item.shortLabel ?? entry.item.title.slice(0, 2)}
              onClick={() => setActiveViewId(entry.item.id)}
            >
              {entry.item.icon}
            </IconRailButton>
          ))}

          <div className="mt-auto flex flex-col items-center gap-1 pt-2 border-t border-vx-line w-10">
            {utilityRail.map((entry) => (
              <IconRailButton
                key={`${entry.pluginId}:${entry.item.id}`}
                active={entry.item.id === activeEntry?.item.id}
                title={entry.item.title}
                label={entry.item.shortLabel ?? entry.item.title.slice(0, 3)}
                onClick={() => setActiveViewId(entry.item.id)}
              >
                {entry.item.icon}
              </IconRailButton>
            ))}
            <IconRailButton
              title="存储与缓存设置"
              label="存储"
              onClick={() => setStorageModalOpen(true)}
            >
              <HardDrive className="w-4 h-4" />
            </IconRailButton>
            <IconRailButton
              title={`L3 插件管理器 (${activeCount}/${pluginCount} 已启用)`}
              label="插件"
              badgeDot={activeCount > 0 ? "ok" : undefined}
              onClick={() => setManagerOpen(true)}
            >
              <Blocks className="w-4 h-4" />
            </IconRailButton>
          </div>
        </nav>

        <main className="flex-1 min-w-0 relative flex flex-col bg-vx-canvas vx-checkerboard overflow-auto">
          {activeEntry ? (
            mountedEntries.map((entry) => {
              const isCurrent = entry.item.id === activeEntry.item.id;
              return (
                <div
                  key={`${entry.pluginId}:${entry.item.id}`}
                  className={isCurrent ? "flex-1 min-h-0 flex flex-col" : "hidden"}
                >
                  <PluginErrorBoundary
                    pluginId={entry.pluginId}
                    slotName={`activityRail:${entry.item.id}`}
                    onDisablePlugin={handleDisablePlugin}
                  >
                    <entry.item.renderView workspace={activeWorkspace} />
                  </PluginErrorBoundary>
                </div>
              );
            })
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-vx-ground text-vx-ink-soft text-[12.5px]">
              <span>当前没有已启用的工作台视图插件</span>
              <Button variant="primary" size="sm" onClick={() => setManagerOpen(true)}>
                打开插件管理器启用模块
              </Button>
            </div>
          )}
        </main>

        {inspectorOpen && <InspectorSidebar onDisablePlugin={handleDisablePlugin} />}
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        hostCommands={hostCommands}
      />
      <PluginManagerModal
        open={managerOpen}
        onClose={() => setManagerOpen(false)}
        droppedVpkgPath={droppedVpkgPath}
        onConsumedDrop={() => setDroppedVpkgPath(null)}
      />
      <StorageSettingsModal
        open={storageModalOpen}
        onClose={() => setStorageModalOpen(false)}
        onDisablePlugin={handleDisablePlugin}
        onOpenPluginManager={() => {
          setStorageModalOpen(false);
          setManagerOpen(true);
        }}
      />
      <UpdateModal />
      <ContextMenuHost />
      <ToastHost />
    </div>
  );
}
