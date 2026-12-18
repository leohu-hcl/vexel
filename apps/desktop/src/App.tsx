import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Blocks, HardDrive, Search } from "lucide-react";
import { Button, IconRailButton, Kbd } from "@vexel/ui-kit";
import type { CommandRegistration } from "@vexel/sdk";
import { BUILTIN_PLUGINS } from "./builtins/m1Plugins";
import { isTauriEnv } from "./runtime/hostApi";
import { PluginErrorBoundary } from "./runtime/PluginErrorBoundary";
import { useContributionRegistry } from "./runtime/contributionRegistry";
import { usePluginManager } from "./runtime/pluginLoader";
import { useWorkspaceStore } from "./runtime/workspaceStore";
import { CommandPalette } from "./shell/CommandPalette";
import { ContextMenuHost } from "./shell/ContextMenuHost";
import { useContextMenuStore } from "./shell/contextMenuStore";
import { PluginManagerModal } from "./shell/PluginManagerModal";
import { StorageSettingsModal } from "./shell/StorageSettingsModal";
import { ToastHost } from "./shell/ToastHost";
import { useToastStore } from "./shell/toastStore";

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
    <aside className="w-[260px] shrink-0 bg-vx-rail border-l border-vx-line-strong flex flex-col overflow-y-auto">
      <div className="h-8 px-3 border-b border-vx-line flex items-center justify-between shrink-0">
        <span className="text-[11px] font-semibold text-vx-ink">Inspector</span>
        <span className="vx-mono text-[10px] text-vx-ink-muted">
          {visibleInspectorPanels.length} panels
        </span>
      </div>
      {visibleInspectorPanels.length === 0 ? (
        <div className="p-4 text-[11.5px] text-vx-ink-muted">
          暂无已激活的检视器插件面板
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
  const togglePlugin = usePluginManager((s) => s.togglePlugin);
  const pluginCount = usePluginManager((s) => s.records.length);
  const activeCount = usePluginManager(
    (s) => Object.values(s.statuses).filter((st) => st === "active").length,
  );
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const pluginCommands = useContributionRegistry((s) => s.commands);
  const pushToast = useToastStore((s) => s.push);
  const showContextMenu = useContextMenuStore((s) => s.show);

  const activeViewId = useWorkspaceStore((s) => s.activeViewId);
  const setActiveViewId = useWorkspaceStore((s) => s.focusView);
  const activeWorkspace = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null,
  );
  const [mountedViewIds, setMountedViewIds] = useState<string[]>(() => [activeViewId]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const storageModalOpen = useWorkspaceStore((s) => s.storageModalOpen);
  const setStorageModalOpen = useWorkspaceStore((s) => s.setStorageModalOpen);
  const [droppedVpkgPath, setDroppedVpkgPath] = useState<string | null>(null);
  const handleDisablePlugin = useCallback(
    (pid: string) => {
      void togglePlugin(pid, false);
    },
    [togglePlugin],
  );

  useEffect(() => {
    void bootstrap(BUILTIN_PLUGINS, pushToast);
  }, [bootstrap, pushToast]);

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

  // Keep active view valid if its owning plugin is disabled at runtime
  useEffect(() => {
    if (activityRail.length === 0) return;
    if (!activityRail.some((r) => r.item.id === activeViewId)) {
      setActiveViewId(activityRail[0].item.id);
    }
  }, [activityRail, activeViewId]);

  const activeEntry = activityRail.find((r) => r.item.id === activeViewId) ?? activityRail[0];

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

  // Global Ctrl+K Command Palette & registered command shortcuts (e.g. Ctrl+O)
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
      if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
      if (paletteOpen || managerOpen || storageModalOpen) return;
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
  }, [pluginCommands, paletteOpen, managerOpen, storageModalOpen]);

  const hostCommands = useMemo<CommandRegistration[]>(
    () => [
      {
        id: "host.openStorageSettings",
        title: "本地存储仓设置（更改快照目录 / 迁移 / CAS 校验与 GC）",
        category: "Host",
        run: () => setStorageModalOpen(true),
      },
      {
        id: "host.openPluginManager",
        title: "打开 L3 插件管理器（安装 / 启停插件）",
        category: "Host",
        run: () => setManagerOpen(true),
      },
      ...activityRail.map((r) => ({
        id: `host.focus.${r.item.id}`,
        title: `切换视图：${r.item.title}`,
        category: "View",
        run: () => setActiveViewId(r.item.id),
      })),
    ],
    [activityRail, setStorageModalOpen],
  );

  return (
    <div
      className="h-screen w-screen flex flex-col bg-vx-ground text-vx-ink overflow-hidden select-none"
      onContextMenu={(e) => {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
          { type: "header", label: "Vexel Host Shell" },
          {
            label: "打开命令面板",
            shortcut: "Ctrl K",
            onClick: () => setPaletteOpen(true),
          },
          {
            label: "本地存储仓与 CAS 治理",
            onClick: () => setStorageModalOpen(true),
          },
          {
            label: "打开 L3 插件管理器",
            onClick: () => setManagerOpen(true),
          },
        ]);
      }}
    >
      {/* Top Figma×Linear Workspace Tab Bar */}
      <header className="h-[38px] shrink-0 bg-vx-rail border-b border-vx-line-strong flex items-stretch justify-between pr-3 overflow-hidden">
        <div className="flex items-stretch flex-1 min-w-0 overflow-x-auto">
          <div className="w-[44px] shrink-0 border-r border-vx-line-strong flex items-center justify-center vx-mono font-bold text-[12px] tracking-[0.04em] text-vx-studio">
            VX
          </div>
          {activityRail.map((entry) => {
            const active = entry.item.id === activeEntry?.item.id;
            return (
              <button
                key={`${entry.pluginId}:${entry.item.id}`}
                type="button"
                onClick={() => setActiveViewId(entry.item.id)}
                className={`px-3 shrink-0 whitespace-nowrap text-[11.5px] border-r border-vx-line flex items-center gap-1.5 cursor-pointer transition-colors ${
                  active
                    ? "bg-vx-ground text-vx-ink shadow-[inset_0_2px_0_var(--vx-studio)] font-medium"
                    : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.03]"
                }`}
              >
                <span className={active ? "text-vx-studio" : "text-vx-ink-muted"}>
                  {entry.item.icon}
                </span>
                <span>{entry.item.title}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 shrink-0 pl-2">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="h-6 px-2.5 rounded-[6px] border border-vx-line bg-vx-surface text-[11px] text-vx-ink-muted hover:text-vx-ink-soft inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
          >
            <Search className="w-3 h-3" />
            <span>搜索…</span>
            <Kbd>Ctrl K</Kbd>
          </button>
          <Button
            variant="secondary"
            size="sm"
            title="本地快照仓库目录配置、迁移与 CAS 空间治理"
            icon={<HardDrive className="w-3.5 h-3.5 text-vx-studio" />}
            onClick={() => setStorageModalOpen(true)}
          >
            存储仓
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Blocks className="w-3.5 h-3.5 text-vx-studio" />}
            onClick={() => setManagerOpen(true)}
          >
            插件 {activeCount}/{pluginCount}
          </Button>
        </div>
      </header>

      {/* Main 3-Pane Studio Shell — 100% driven by ContributionRegistry */}
      <div className="flex-1 min-h-0 flex">
        <nav className="w-[44px] shrink-0 bg-vx-rail border-r border-vx-line-strong py-2.5 flex flex-col items-center gap-1.5">
          {activityRail.map((entry) => (
            <IconRailButton
              key={`${entry.pluginId}:${entry.item.id}`}
              active={entry.item.id === activeEntry?.item.id}
              title={entry.item.title}
              onClick={() => setActiveViewId(entry.item.id)}
            >
              {entry.item.icon}
            </IconRailButton>
          ))}
          <div className="mt-auto">
            <IconRailButton title="L3 插件管理器" onClick={() => setManagerOpen(true)}>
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
            <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-vx-ground/94 text-vx-ink-soft text-[12.5px]">
              <span>当前没有已启用的工作台视图插件</span>
              <Button variant="primary" size="sm" onClick={() => setManagerOpen(true)}>
                打开插件管理器启用模块
              </Button>
            </div>
          )}
        </main>

        <InspectorSidebar onDisablePlugin={handleDisablePlugin} />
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
      />
      <ContextMenuHost />
      <ToastHost />
    </div>
  );
}
