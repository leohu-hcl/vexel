import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type IWatermarkPanelProps,
} from "dockview-react";
import {
  Columns2,
  ExternalLink,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
  MoreVertical,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Button } from "@vexel/ui-kit";
import type { ContextMenuEntry } from "@vexel/sdk";
import { useContributionRegistry } from "../../runtime/contributionRegistry";
import { useHostI18n } from "../../runtime/i18nStore";
import { PluginErrorBoundary } from "../../runtime/PluginErrorBoundary";
import { usePluginManager } from "../../runtime/pluginLoader";
import { useWorkspaceStore } from "../../runtime/workspaceStore";
import { useContextMenuStore } from "../contextMenuStore";
import { useDockLayoutStore } from "./dockLayoutStore";
import {
  collectDockModules,
  findDockModule,
  resolveRegisteredEntry,
} from "./dockRegistry";
import "./dockview-vexel.css";

const VEXEL_DOCK_THEME: DockviewTheme = {
  name: "vexel-dark",
  className: "dockview-theme-vexel",
  colorScheme: "dark",
  gap: 0,
  dndOverlayMounting: "absolute",
  dndPanelOverlay: "group",
  dndTabIndicator: "line",
  dndOverlayBorder: "2px solid var(--vx-studio)",
  tabAnimation: "default",
};

// dockview-core Tab drag hardcodes offsetX=30, offsetY=-10 for its PointerGhost.
const DOCKVIEW_TAB_GHOST_OFFSET_X = 30;
const DOCKVIEW_TAB_GHOST_OFFSET_Y = -10;

function buildAddTabSubmenu(
  referenceGroupId: string | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): ContextMenuEntry[] {
  const modules = collectDockModules();
  const openSet = new Set(useDockLayoutStore.getState().openPanelIds);
  const openOrFocus = useDockLayoutStore.getState().openOrFocusPanel;

  const workspaceMods = modules.filter((m) => m.category === "workspace");
  const inspectorMods = modules.filter((m) => m.category === "inspector");
  const toolMods = modules.filter((m) => m.category === "tool");

  const entries: ContextMenuEntry[] = [];
  const pushSection = (headerKey: string, items: typeof modules) => {
    if (items.length === 0) return;
    if (entries.length > 0) entries.push({ type: "separator" });
    entries.push({ type: "header", label: t(headerKey) });
    for (const mod of items) {
      const isOpen = openSet.has(mod.panelId);
      entries.push({
        label: mod.title,
        icon: mod.icon,
        checked: isOpen,
        onClick: () =>
          openOrFocus(mod.panelId, {
            referenceGroupId,
            activate: true,
          }),
      });
    }
  };

  pushSection("dock.categoryWorkspace", workspaceMods);
  pushSection("dock.categoryInspector", inspectorMods);
  pushSection("dock.categoryTool", toolMods);
  return entries;
}

const DockPanelContent = memo(function DockPanelContent({
  api,
}: IDockviewPanelProps) {
  const panelId = api.id;
  const { locale, t, resolveText } = useHostI18n();
  const activePanelId = useDockLayoutStore((s) => s.activePanelId);
  const togglePlugin = usePluginManager((s) => s.togglePlugin);

  // Subscribe to registries so panel updates live on plugin reload / locale switch
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);
  const dockPanels = useContributionRegistry((s) => s.dockPanels);
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);

  const activeWorkspace = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null,
  );
  const selectedAsset = useWorkspaceStore((s) => s.selectedAsset);

  const isFocused = activePanelId === panelId;

  const resolved = useMemo(() => {
    void activityRail;
    void inspectorPanels;
    void dockPanels;
    return resolveRegisteredEntry(panelId);
  }, [panelId, activityRail, inspectorPanels, dockPanels]);

  const modMeta = useMemo(() => {
    void activityRail;
    void inspectorPanels;
    void dockPanels;
    void pluginRecords;
    void pluginStatuses;
    void locale;
    return findDockModule(panelId);
  }, [panelId, activityRail, inspectorPanels, dockPanels, pluginRecords, pluginStatuses, locale]);

  // Keep dockview panel title synchronized with hot locale switches
  useEffect(() => {
    if (modMeta && api.title !== modMeta.title) {
      api.setTitle(modMeta.title);
    }
  }, [api, modMeta]);

  const handleDisablePlugin = useCallback(
    (pid: string) => {
      void togglePlugin(pid, false);
    },
    [togglePlugin],
  );

  if (!resolved) {
    if (modMeta?.isLazy) {
      return (
        <div className="flex-1 h-full flex flex-col items-center justify-center gap-2 bg-vx-ground text-vx-ink-muted text-[12px]">
          <Loader2 className="w-4 h-4 animate-spin text-vx-studio" />
          <span>{t("dock.activatingPanel", { title: modMeta.title })}</span>
        </div>
      );
    }
    return (
      <div className="flex-1 h-full flex flex-col items-center justify-center gap-2 bg-vx-ground text-vx-ink-muted text-[12px] p-4 text-center">
        <span>{t("dock.panelUnavailable")}</span>
      </div>
    );
  }

  if (resolved.kind === "activityRail") {
    const { pluginId, item } = resolved.entry;
    return (
      <div className="w-full h-full min-h-0 flex flex-col overflow-hidden bg-vx-ground">
        <PluginErrorBoundary
          pluginId={pluginId}
          slotName={`activityRail:${item.id}`}
          onDisablePlugin={handleDisablePlugin}
        >
          <item.renderView
            workspace={activeWorkspace}
            panelId={panelId}
            isFocused={isFocused}
          />
        </PluginErrorBoundary>
      </div>
    );
  }

  if (resolved.kind === "inspector") {
    const { pluginId, item } = resolved.entry;
    const applicable = item.when ? item.when(selectedAsset, activeWorkspace) : true;
    const hint = item.emptyHint
      ? resolveText(item.emptyHint)
      : !selectedAsset
        ? t("dock.inspectorSelectAssetHint")
        : t("dock.inspectorNotApplicableHint");

    return (
      <div className="w-full h-full min-h-0 flex flex-col overflow-y-auto bg-vx-rail">
        {!applicable ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 p-5 text-center text-[11.5px] text-vx-ink-muted">
            <SlidersHorizontal className="w-4 h-4 opacity-50" />
            <span className="font-medium text-vx-ink-soft">{resolveText(item.title)}</span>
            <span className="leading-relaxed max-w-[220px]">{hint}</span>
          </div>
        ) : (
          <PluginErrorBoundary
            pluginId={pluginId}
            slotName={`inspector:${item.id}`}
            onDisablePlugin={handleDisablePlugin}
          >
            <item.Component
              workspace={activeWorkspace}
              asset={selectedAsset}
              panelId={panelId}
              isFocused={isFocused}
            />
          </PluginErrorBoundary>
        )}
      </div>
    );
  }

  // Direct `registerDockPanel`
  const { pluginId, item } = resolved.entry;
  const applicable = item.when ? item.when(selectedAsset, activeWorkspace) : true;
  const hint = item.emptyHint
    ? resolveText(item.emptyHint)
    : t("dock.inspectorNotApplicableHint");

  return (
    <div
      className={`w-full h-full min-h-0 flex flex-col overflow-hidden ${
        item.category === "inspector" ? "bg-vx-rail overflow-y-auto" : "bg-vx-ground"
      }`}
    >
      {!applicable ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 p-5 text-center text-[11.5px] text-vx-ink-muted">
          <SlidersHorizontal className="w-4 h-4 opacity-50" />
          <span className="font-medium text-vx-ink-soft">{resolveText(item.title)}</span>
          <span className="leading-relaxed max-w-[220px]">{hint}</span>
        </div>
      ) : (
        <PluginErrorBoundary
          pluginId={pluginId}
          slotName={`dockPanel:${item.id}`}
          onDisablePlugin={handleDisablePlugin}
        >
          <item.render
            workspace={activeWorkspace}
            asset={selectedAsset}
            panelId={panelId}
            isFocused={isFocused}
          />
        </PluginErrorBoundary>
      )}
    </div>
  );
});

const DockTabHeader = memo(function DockTabHeader({
  api,
  containerApi,
}: IDockviewPanelHeaderProps) {
  const { locale, t } = useHostI18n();
  const locked = useDockLayoutStore((s) => s.locked);
  const showScoped = useContextMenuStore((s) => s.showScoped);

  // Subscribe to registry so tab icons & localized titles stay reactive
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);
  const dockPanels = useContributionRegistry((s) => s.dockPanels);
  const pluginRecords = usePluginManager((s) => s.records);

  const mod = useMemo(() => {
    void activityRail;
    void inspectorPanels;
    void dockPanels;
    void pluginRecords;
    void locale;
    return findDockModule(api.id);
  }, [api.id, activityRail, inspectorPanels, dockPanels, pluginRecords, locale]);

  const title = mod?.title || api.title || api.id;
  const isInspector = mod?.category === "inspector";

  const openTabContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const store = useDockLayoutStore.getState();
    const isFloating = api.location.type === "floating";
    const isMaximized = !isFloating && api.group.api.isMaximized();
    const canSplit = !locked && !isFloating && api.group.panels.length > 1;
    const hasOthers = api.group.panels.length > 1;

    const entries: ContextMenuEntry[] = [
      { type: "header", label: title },
      {
        label: isMaximized ? t("dock.ctx.restorePanel") : t("dock.ctx.maximizePanel"),
        icon: isMaximized ? (
          <Minimize2 className="w-3.5 h-3.5 text-vx-studio" />
        ) : (
          <Maximize2 className="w-3.5 h-3.5 text-vx-ink-soft" />
        ),
        shortcut: "Shift+Space",
        disabled: isFloating,
        onClick: () => store.toggleMaximizePanel(api.id),
      },
      {
        label: isFloating ? t("dock.ctx.dockPanel") : t("dock.ctx.floatPanel"),
        icon: <ExternalLink className="w-3.5 h-3.5 text-vx-ink-soft" />,
        disabled: locked,
        onClick: () =>
          isFloating ? store.dockFloatingPanel(api.id) : store.floatPanel(api.id),
      },
      { type: "separator" },
      {
        label: t("dock.ctx.splitSubmenu"),
        icon: <Columns2 className="w-3.5 h-3.5 text-vx-ink-soft" />,
        disabled: !canSplit,
        submenu: [
          {
            label: t("dock.ctx.splitRight"),
            icon: <PanelRight className="w-3.5 h-3.5 text-vx-ink-soft" />,
            disabled: !canSplit,
            onClick: () => store.splitPanel(api.id, "right"),
          },
          {
            label: t("dock.ctx.splitDown"),
            icon: <PanelBottom className="w-3.5 h-3.5 text-vx-ink-soft" />,
            disabled: !canSplit,
            onClick: () => store.splitPanel(api.id, "below"),
          },
          {
            label: t("dock.ctx.splitLeft"),
            icon: <PanelLeft className="w-3.5 h-3.5 text-vx-ink-soft" />,
            disabled: !canSplit,
            onClick: () => store.splitPanel(api.id, "left"),
          },
          {
            label: t("dock.ctx.splitUp"),
            icon: <PanelTop className="w-3.5 h-3.5 text-vx-ink-soft" />,
            disabled: !canSplit,
            onClick: () => store.splitPanel(api.id, "above"),
          },
        ],
      },
      {
        label: t("dock.ctx.addTabSubmenu"),
        icon: <Plus className="w-3.5 h-3.5 text-vx-studio" />,
        disabled: locked,
        submenu: buildAddTabSubmenu(api.group.id, t),
      },
      { type: "separator" },
      {
        label: t("dock.ctx.closeTab"),
        icon: <X className="w-3.5 h-3.5 text-vx-ink-soft" />,
        disabled: locked,
        onClick: () => store.closePanel(api.id),
      },
      {
        label: t("dock.ctx.closeOtherTabs"),
        disabled: locked || !hasOthers,
        onClick: () => store.closeOtherPanels(api.id),
      },
      {
        label: t("dock.ctx.closeGroup"),
        danger: true,
        disabled: locked || containerApi.groups.length === 0,
        onClick: () => store.closeGroup(api.group.id),
      },
    ];

    showScoped(
      "panel.tab",
      { panelId: api.id, groupId: api.group.id, title },
      e.clientX,
      e.clientY,
      entries,
    );
  };

  return (
    <div
      onDoubleClick={(e) => {
        e.stopPropagation();
        useDockLayoutStore.getState().toggleMaximizePanel(api.id);
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && !locked) {
          e.preventDefault();
          e.stopPropagation();
          useDockLayoutStore.getState().closePanel(api.id);
        }
      }}
      onContextMenu={openTabContextMenu}
      className={`group h-full px-2.5 flex items-center gap-1.5 select-none max-w-[200px] ${
        locked ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"
      }`}
    >
      <span className="inline-flex items-center justify-center shrink-0 opacity-80 [&>svg]:w-3.5 [&>svg]:h-3.5">
        {mod?.icon ??
          (isInspector ? (
            <SlidersHorizontal className="w-3 h-3 text-vx-ink-muted" />
          ) : (
            <LayoutGrid className="w-3 h-3 text-vx-ink-muted" />
          ))}
      </span>
      <span className="truncate text-[11.5px] font-medium leading-none">{title}</span>
      {!locked && (
        <button
          type="button"
          title={t("dock.ctx.closeTab")}
          aria-label={t("dock.ctx.closeTab")}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            useDockLayoutStore.getState().closePanel(api.id);
          }}
          className="ml-0.5 w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.1] opacity-55 group-hover:opacity-100 cursor-pointer shrink-0 transition-colors"
        >
          <X className="w-2.5 h-2.5" />
        </button>
      )}
    </div>
  );
});

const DockGroupActions = memo(function DockGroupActions({
  group,
  activePanel,
}: IDockviewHeaderActionsProps) {
  const { t } = useHostI18n();
  const locked = useDockLayoutStore((s) => s.locked);
  const maximizedGroupId = useDockLayoutStore((s) => s.maximizedGroupId);
  const showMenu = useContextMenuStore((s) => s.show);

  const isFloating = group.api.location.type === "floating";
  const isMaximized = maximizedGroupId === group.id;

  const openAddTabMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    showMenu(rect.left, rect.bottom + 4, buildAddTabSubmenu(group.id, t));
  };

  const openGroupMoreMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const store = useDockLayoutStore.getState();
    const panelId = activePanel?.id;
    const entries: ContextMenuEntry[] = [
      {
        label: t("dock.ctx.addTabSubmenu"),
        icon: <Plus className="w-3.5 h-3.5 text-vx-studio" />,
        disabled: locked,
        submenu: buildAddTabSubmenu(group.id, t),
      },
      { type: "separator" },
      ...(panelId
        ? [
            {
              label: isMaximized ? t("dock.ctx.restorePanel") : t("dock.ctx.maximizePanel"),
              icon: isMaximized ? (
                <Minimize2 className="w-3.5 h-3.5 text-vx-studio" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5 text-vx-ink-soft" />
              ),
              shortcut: "Shift+Space",
              disabled: isFloating,
              onClick: () => store.toggleMaximizePanel(panelId),
            },
            {
              label: isFloating ? t("dock.ctx.dockPanel") : t("dock.ctx.floatPanel"),
              icon: <ExternalLink className="w-3.5 h-3.5 text-vx-ink-soft" />,
              disabled: locked,
              onClick: () =>
                isFloating
                  ? store.dockFloatingPanel(panelId)
                  : store.floatPanel(panelId),
            },
          ]
        : []),
      { type: "separator" },
      {
        label: t("dock.ctx.closeGroup"),
        icon: <X className="w-3.5 h-3.5" />,
        danger: true,
        disabled: locked,
        onClick: () => store.closeGroup(group.id),
      },
    ];
    showMenu(rect.right - 208, rect.bottom + 4, entries);
  };

  return (
    <div className="h-full px-1 flex items-center gap-0.5 shrink-0">
      {!locked && (
        <button
          type="button"
          title={t("dock.header.addTab")}
          aria-label={t("dock.header.addTab")}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={openAddTabMenu}
          className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.07] cursor-pointer transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      )}
      {!isFloating && activePanel && (
        <button
          type="button"
          title={
            isMaximized
              ? t("dock.ctx.restorePanel")
              : `${t("dock.ctx.maximizePanel")} (Shift+Space)`
          }
          aria-label={
            isMaximized ? t("dock.ctx.restorePanel") : t("dock.ctx.maximizePanel")
          }
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            useDockLayoutStore.getState().toggleMaximizePanel(activePanel.id);
          }}
          className={`w-6 h-6 rounded-[4px] inline-flex items-center justify-center cursor-pointer transition-colors ${
            isMaximized
              ? "text-vx-studio bg-vx-studio/15 hover:bg-vx-studio/22"
              : "text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.07]"
          }`}
        >
          {isMaximized ? (
            <Minimize2 className="w-3 h-3" />
          ) : (
            <Maximize2 className="w-3 h-3" />
          )}
        </button>
      )}
      <button
        type="button"
        title={t("dock.header.groupOptions")}
        aria-label={t("dock.header.groupOptions")}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={openGroupMoreMenu}
        className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.07] cursor-pointer transition-colors"
      >
        <MoreVertical className="w-3.5 h-3.5" />
      </button>
    </div>
  );
});

const DockWatermark = memo(function DockWatermark(_props: IWatermarkPanelProps) {
  const { t } = useHostI18n();
  const showScoped = useContextMenuStore((s) => s.showScoped);
  const setManagerOpen = useWorkspaceStore((s) => s.setManagerOpen);
  const setPaletteOpen = useWorkspaceStore((s) => s.setPaletteOpen);
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const dockPanels = useContributionRegistry((s) => s.dockPanels);
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);

  const hasAnyModules =
    activityRail.length > 0 || dockPanels.length > 0 || inspectorPanels.length > 0;

  const openEmptyContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const store = useDockLayoutStore.getState();
    const entries: ContextMenuEntry[] = [
      { type: "header", label: t("dock.watermark.contextHeader") },
      {
        label: t("dock.ctx.addTabSubmenu"),
        icon: <Plus className="w-3.5 h-3.5 text-vx-studio" />,
        submenu: buildAddTabSubmenu(undefined, t),
      },
      {
        label: t("menu.layout.presetsSubmenu"),
        icon: <LayoutGrid className="w-3.5 h-3.5 text-vx-ink-soft" />,
        submenu: [
          {
            label: t("layout.preset.default"),
            onClick: () => store.applyBuiltinPreset("default"),
          },
          {
            label: t("layout.preset.dual"),
            onClick: () => store.applyBuiltinPreset("dual"),
          },
          {
            label: t("layout.preset.focus"),
            onClick: () => store.applyBuiltinPreset("focus"),
          },
        ],
      },
      { type: "separator" },
      {
        label: t("menu.layout.resetDefault"),
        icon: <RotateCcw className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => store.resetToDefault(),
      },
      {
        label: t("shell.openCommandPalette"),
        shortcut: "Ctrl K",
        onClick: () => setPaletteOpen(true),
      },
    ];
    showScoped("dock.empty", {}, e.clientX, e.clientY, entries);
  };

  return (
    <div
      onContextMenu={openEmptyContextMenu}
      className="w-full h-full flex flex-col items-center justify-center gap-3.5 bg-vx-ground text-vx-ink-soft p-6 text-center select-none"
    >
      <div className="w-10 h-10 rounded-[10px] border border-vx-line-strong bg-vx-rail flex items-center justify-center vx-mono font-bold text-[12px] text-vx-studio">
        VX
      </div>
      <div className="text-[13px] font-medium text-vx-ink">
        {hasAnyModules ? t("dock.watermark.emptyTitle") : t("shell.noActiveViews")}
      </div>
      <p className="text-[11.5px] text-vx-ink-muted max-w-[340px] leading-relaxed">
        {hasAnyModules ? t("dock.watermark.emptyDesc") : t("dock.watermark.noPluginsDesc")}
      </p>
      <div className="flex items-center gap-2 pt-1">
        {hasAnyModules ? (
          <>
            <Button
              variant="primary"
              size="sm"
              icon={<RotateCcw className="w-3.5 h-3.5" />}
              onClick={() => useDockLayoutStore.getState().resetToDefault()}
            >
              {t("menu.layout.resetDefault")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus className="w-3.5 h-3.5" />}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                useContextMenuStore
                  .getState()
                  .show(rect.left, rect.bottom + 6, buildAddTabSubmenu(undefined, t));
              }}
            >
              {t("dock.watermark.addPanel")}
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            size="sm"
            onClick={() => setManagerOpen(true)}
          >
            {t("shell.openPluginManagerEnable")}
          </Button>
        )}
      </div>
    </div>
  );
});

const DOCK_COMPONENTS = {
  vexelPanel: DockPanelContent,
};

export function DockWorkbench() {
  const apiRef = useRef<DockviewApi | null>(null);
  const grabOffsetRef = useRef<{ x: number; y: number } | null>(null);
  const [isDraggingDock, setIsDraggingDock] = useState(false);
  const dockApi = useDockLayoutStore((s) => s.api);
  const attachApi = useDockLayoutStore((s) => s.attachApi);
  const detachApi = useDockLayoutStore((s) => s.detachApi);
  const initializeLayout = useDockLayoutStore((s) => s.initializeLayout);
  const pruneUnavailablePanels = useDockLayoutStore((s) => s.pruneUnavailablePanels);
  const locked = useDockLayoutStore((s) => s.locked);

  const pluginBootstrapped = usePluginManager((s) => s.bootstrapped);
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);
  const dockPanels = useContributionRegistry((s) => s.dockPanels);

  const handleReady = useCallback(
    (event: DockviewReadyEvent) => {
      apiRef.current = event.api;
      attachApi(event.api);
      if (usePluginManager.getState().bootstrapped) {
        initializeLayout();
      }
    },
    [attachApi, initializeLayout],
  );

  // Re-attach preserved DockviewApi across React 19 StrictMode simulated remounts
  // (dockview-react v8 `useKeptInstance` reuses the live instance without re-firing `onReady`).
  useEffect(() => {
    if (apiRef.current && useDockLayoutStore.getState().api !== apiRef.current) {
      attachApi(apiRef.current);
    }
    return () => {
      detachApi();
    };
  }, [attachApi, detachApi]);

  // Initialize dock layout as soon as both DockviewApi and startup plugins are ready
  useEffect(() => {
    if (!pluginBootstrapped || !dockApi) return;
    initializeLayout();
  }, [
    pluginBootstrapped,
    dockApi,
    activityRail.length,
    inspectorPanels.length,
    dockPanels.length,
    initializeLayout,
  ]);

  // Remove panels belonging to disabled or uninstalled plugins immediately ("disable = disappear")
  useEffect(() => {
    if (!pluginBootstrapped || !dockApi) return;
    pruneUnavailablePanels();
  }, [
    pluginBootstrapped,
    dockApi,
    activityRail,
    inspectorPanels,
    dockPanels,
    pluginRecords,
    pluginStatuses,
    pruneUnavailablePanels,
  ]);

  // During pointer-based tab/group drags:
  // 1) Make `renderer: "always"` content overlays pointer-events transparent so 5-way drop zones hit reliably.
  // 2) Align dockview's PointerGhost (which hardcodes offsetX=30, offsetY=-10) back to the exact cursor grab point.
  useEffect(() => {
    if (!dockApi) return;
    let ghostObserver: MutationObserver | null = null;

    const stopGhostObserver = () => {
      if (ghostObserver) {
        ghostObserver.disconnect();
        ghostObserver = null;
      }
    };

    const alignTabGhost = (node: HTMLElement) => {
      const grab = grabOffsetRef.current;
      if (!grab) return;
      node.style.left = `${DOCKVIEW_TAB_GHOST_OFFSET_X - grab.x}px`;
      node.style.top = `${DOCKVIEW_TAB_GHOST_OFFSET_Y - grab.y}px`;
      node.style.opacity = "0.94";
      node.style.borderRadius = "5px";
      node.style.boxShadow =
        "0 10px 28px rgba(0, 0, 0, 0.58), 0 0 0 1px var(--vx-studio)";
    };

    const startPanelDrag = () => {
      setIsDraggingDock(true);
      stopGhostObserver();
      ghostObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const added of m.addedNodes) {
            if (
              added instanceof HTMLElement &&
              added.style.zIndex === "99999" &&
              added.classList.contains("dv-tab")
            ) {
              alignTabGhost(added);
              stopGhostObserver();
              return;
            }
          }
        }
      });
      ghostObserver.observe(document.body, { childList: true });
    };

    const startGroupDrag = () => {
      setIsDraggingDock(true);
    };

    const endDrag = () => {
      stopGhostObserver();
      setIsDraggingDock(false);
    };

    const d1 = dockApi.onWillDragPanel(startPanelDrag);
    const d2 = dockApi.onWillDragGroup(startGroupDrag);
    window.addEventListener("pointerup", endDrag, true);
    window.addEventListener("pointercancel", endDrag, true);
    window.addEventListener("dragend", endDrag, true);
    window.addEventListener("blur", endDrag);
    return () => {
      d1.dispose();
      d2.dispose();
      stopGhostObserver();
      window.removeEventListener("pointerup", endDrag, true);
      window.removeEventListener("pointercancel", endDrag, true);
      window.removeEventListener("dragend", endDrag, true);
      window.removeEventListener("blur", endDrag);
      setIsDraggingDock(false);
    };
  }, [dockApi]);

  return (
    <div
      onPointerDownCapture={(e) => {
        if (e.button !== 0) return;
        const tabEl = (e.target as HTMLElement | null)?.closest(".dv-tab") as HTMLElement | null;
        if (tabEl) {
          const rect = tabEl.getBoundingClientRect();
          grabOffsetRef.current = {
            x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
            y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
          };
        }
      }}
      className={`flex-1 min-h-0 min-w-0 relative flex flex-col overflow-hidden bg-vx-ground ${
        isDraggingDock ? "vx-dock-dragging" : ""
      }`}
    >
      <DockviewReact
        className="w-full h-full flex-1"
        theme={VEXEL_DOCK_THEME}
        dndStrategy="pointer"
        floatingGroupBounds="boundedWithinViewport"
        floatingGroupDragHandle="titlebar"
        locked={locked}
        noPanelsOverlay="watermark"
        closeEmptyGroups
        components={DOCK_COMPONENTS}
        defaultTabComponent={DockTabHeader}
        rightHeaderActionsComponent={DockGroupActions}
        watermarkComponent={DockWatermark}
        onReady={handleReady}
      />
    </div>
  );
}
