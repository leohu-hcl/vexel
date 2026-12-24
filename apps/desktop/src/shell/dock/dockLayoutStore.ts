import { create } from "zustand";
import type {
  DockviewApi,
  DockviewGroupPanel,
  IDockviewGroupPanel,
  IDockviewPanel,
  SerializedDockview,
} from "dockview-react";
import type { DockLocation, DockOpenOptions } from "@vexel/sdk";
import { usePluginManager } from "../../runtime/pluginLoader";
import {
  collectDockModules,
  extractViewIdFromPanelId,
  findDockModule,
  isPanelAvailable,
  type DockModuleDescriptor,
} from "./dockRegistry";

const DOCK_LAYOUT_STORAGE_KEY = "vexel.ui.dockLayout.v1";
const DOCK_PRESETS_STORAGE_KEY = "vexel.ui.dockCustomPresets.v1";
const DOCK_LOCKED_STORAGE_KEY = "vexel.ui.dockLocked.v1";
const DOCK_SCHEMA_VERSION = 1;

export type BuiltinPresetId = "default" | "dual" | "focus";
export type SplitDirection = "left" | "right" | "above" | "below";

export interface SavedLayoutPreset {
  id: string;
  name: string;
  createdAt: number;
  layout: SerializedDockview;
}

interface PersistedDockState {
  schemaVersion: number;
  presetId: string;
  layout: SerializedDockview;
}

export interface DockOpenPanelRequest extends DockOpenOptions {
  referenceGroupId?: string;
}

function readStoredLocked(): boolean {
  try {
    return localStorage.getItem(DOCK_LOCKED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredLocked(locked: boolean): void {
  try {
    localStorage.setItem(DOCK_LOCKED_STORAGE_KEY, locked ? "1" : "0");
  } catch {
    // ignore
  }
}

function readCustomPresets(): SavedLayoutPreset[] {
  try {
    const raw = localStorage.getItem(DOCK_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is SavedLayoutPreset =>
        Boolean(p && typeof p.id === "string" && typeof p.name === "string" && p.layout),
    );
  } catch {
    return [];
  }
}

function writeCustomPresets(presets: SavedLayoutPreset[]): void {
  try {
    localStorage.setItem(DOCK_PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // ignore
  }
}

function readPersistedLayout(): PersistedDockState | null {
  try {
    const raw = localStorage.getItem(DOCK_LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDockState>;
    if (parsed.schemaVersion !== DOCK_SCHEMA_VERSION || !parsed.layout) {
      return null;
    }
    return {
      schemaVersion: DOCK_SCHEMA_VERSION,
      presetId: typeof parsed.presetId === "string" ? parsed.presetId : "custom",
      layout: parsed.layout,
    };
  } catch {
    return null;
  }
}

function writePersistedLayout(presetId: string, layout: SerializedDockview): void {
  try {
    const payload: PersistedDockState = {
      schemaVersion: DOCK_SCHEMA_VERSION,
      presetId,
      layout,
    };
    localStorage.setItem(DOCK_LAYOUT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

function clearPersistedLayout(): void {
  try {
    localStorage.removeItem(DOCK_LAYOUT_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Checks whether a serialized layout still contains at least one available panel,
 * and ensures all restored panels belong to registered or enabled lazy plugins.
 */
function hasAnyAvailablePanel(layout: SerializedDockview): boolean {
  const panels = layout?.panels;
  if (!panels || typeof panels !== "object") return false;
  return Object.keys(panels).some((pid) => isPanelAvailable(pid));
}

function pickGridGroups(api: DockviewApi): DockviewGroupPanel[] {
  return api.groups.filter((g) => g.api.location.type === "grid");
}

function isInspectorGroup(group: DockviewGroupPanel): boolean {
  if (group.panels.length === 0) return false;
  return group.panels.every((p) => {
    if (p.id.startsWith("inspector:")) return true;
    const mod = findDockModule(p.id);
    return mod?.category === "inspector";
  });
}

function splitDirToPosition(dir: SplitDirection): "left" | "right" | "top" | "bottom" {
  if (dir === "above") return "top";
  if (dir === "below") return "bottom";
  return dir;
}

let apiDisposables: { dispose(): void }[] = [];
let persistTimer: number | null = null;
let suppressingPersist = false;
let activeViewSyncHook: ((viewId: string) => void) | null = null;

export function registerDockActiveViewSync(hook: (viewId: string) => void): void {
  activeViewSyncHook = hook;
}

interface DockLayoutState {
  api: DockviewApi | null;
  initialized: boolean;
  activePanelId: string | null;
  openPanelIds: string[];
  maximizedGroupId: string | null;
  locked: boolean;
  activePresetId: string;
  customPresets: SavedLayoutPreset[];
  lastClosedInspectorIds: string[];
  layoutRev: number;

  attachApi: (api: DockviewApi) => void;
  detachApi: () => void;
  initializeLayout: () => void;
  pruneUnavailablePanels: () => void;
  syncNewBuiltinPanels: () => void;

  openOrFocusPanel: (idOrPanelId: string, opts?: DockOpenPanelRequest) => void;
  closePanel: (panelId: string) => void;
  togglePanel: (idOrPanelId: string, opts?: DockOpenPanelRequest) => void;
  closeOtherPanels: (panelId: string) => void;
  closeGroup: (groupId: string) => void;
  splitPanel: (panelId: string, direction: SplitDirection) => void;
  floatPanel: (panelId: string) => void;
  dockFloatingPanel: (panelId: string) => void;
  toggleMaximizePanel: (panelId?: string) => void;
  toggleInspectorPanels: () => void;

  applyBuiltinPreset: (presetId: BuiltinPresetId) => void;
  saveCustomPreset: (name: string) => SavedLayoutPreset | null;
  applyCustomPreset: (presetId: string) => boolean;
  deleteCustomPreset: (presetId: string) => void;
  resetToDefault: () => void;
  setLocked: (locked: boolean) => void;
}

function syncApiSnapshot(
  api: DockviewApi,
  set: (partial: Partial<DockLayoutState> | ((s: DockLayoutState) => Partial<DockLayoutState>)) => void,
) {
  const activePanelId = api.activePanel?.id ?? null;
  const openPanelIds = api.panels.map((p) => p.id);
  const maximizedGroup = api.groups.find((g) => g.api.isMaximized()) ?? null;
  set((s) => ({
    activePanelId,
    openPanelIds,
    maximizedGroupId: maximizedGroup?.id ?? null,
    layoutRev: s.layoutRev + 1,
  }));

  const viewId = extractViewIdFromPanelId(activePanelId);
  if (viewId && activeViewSyncHook) {
    activeViewSyncHook(viewId);
  }
}

function addModulePanel(
  api: DockviewApi,
  mod: DockModuleDescriptor,
  opts?: {
    referenceGroup?: DockviewGroupPanel | IDockviewGroupPanel | string;
    referencePanel?: IDockviewPanel | string;
    direction?: "within" | "left" | "right" | "above" | "below";
    floating?: boolean;
    inactive?: boolean;
    initialWidth?: number;
    initialHeight?: number;
  },
): IDockviewPanel {
  const minW = mod.dock?.minWidth ?? (mod.category === "inspector" ? 210 : 240);
  const minH = mod.dock?.minHeight ?? 140;

  if (opts?.floating) {
    const w = Math.min(
      Math.max(320, mod.dock?.preferredWidth ?? (mod.category === "inspector" ? 320 : 640)),
      Math.max(360, api.width - 80),
    );
    const h = Math.min(
      Math.max(240, mod.dock?.preferredHeight ?? (mod.category === "inspector" ? 460 : 480)),
      Math.max(280, api.height - 80),
    );
    const x = Math.max(24, Math.round((api.width - w) / 2));
    const y = Math.max(24, Math.round((api.height - h) / 2));
    return api.addPanel({
      id: mod.panelId,
      component: "vexelPanel",
      title: mod.title,
      renderer: "always",
      inactive: opts?.inactive ?? false,
      minimumWidth: minW,
      minimumHeight: minH,
      floating: { width: w, height: h, x, y },
    });
  }

  let position:
    | { referenceGroup: string; direction?: "within" | "left" | "right" | "above" | "below" }
    | { referencePanel: IDockviewPanel | string; direction?: "within" | "left" | "right" | "above" | "below" }
    | undefined;

  if (opts?.referenceGroup) {
    position = {
      referenceGroup:
        typeof opts.referenceGroup === "string" ? opts.referenceGroup : opts.referenceGroup.id,
      direction: opts.direction ?? "within",
    };
  } else if (opts?.referencePanel) {
    position = {
      referencePanel: opts.referencePanel,
      direction: opts.direction ?? "within",
    };
  }

  return api.addPanel({
    id: mod.panelId,
    component: "vexelPanel",
    title: mod.title,
    renderer: "always",
    inactive: opts?.inactive ?? false,
    minimumWidth: minW,
    minimumHeight: minH,
    initialWidth: opts?.initialWidth ?? mod.dock?.preferredWidth,
    initialHeight: opts?.initialHeight ?? mod.dock?.preferredHeight,
    ...(position ? { position } : {}),
  });
}

function triggerLazyActivationForModule(mod: DockModuleDescriptor): void {
  if (!mod.isLazy) return;
  const pm = usePluginManager.getState();
  if (mod.sourceKind === "lazyActivityRail") {
    void pm.activateByEvent(`onView:${mod.localId}`).then(() => {
      if (usePluginManager.getState().statuses[mod.pluginId] !== "active") {
        void usePluginManager.getState().activatePlugin(mod.pluginId);
      }
    });
  } else if (mod.sourceKind === "lazyDockPanel") {
    void pm.activateByEvent(`onPanel:${mod.localId}`).then(() => {
      if (usePluginManager.getState().statuses[mod.pluginId] !== "active") {
        void usePluginManager.getState().activatePlugin(mod.pluginId);
      }
    });
  }
}

export const useDockLayoutStore = create<DockLayoutState>((set, get) => {
  const schedulePersist = () => {
    if (suppressingPersist) return;
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
    }
    persistTimer = window.setTimeout(() => {
      persistTimer = null;
      const { api, initialized, activePresetId } = get();
      if (!api || !initialized) return;
      try {
        const json = api.toJSON();
        writePersistedLayout(activePresetId, json);
      } catch {
        // ignore transient serialization errors during unmount
      }
    }, 180);
  };

  return {
    api: null,
    initialized: false,
    activePanelId: null,
    openPanelIds: [],
    maximizedGroupId: null,
    locked: readStoredLocked(),
    activePresetId: "default",
    customPresets: readCustomPresets(),
    lastClosedInspectorIds: [],
    layoutRev: 0,

    attachApi: (api) => {
      for (const d of apiDisposables) d.dispose();
      apiDisposables = [];

      set({ api });
      api.updateOptions({ locked: get().locked, dndStrategy: "pointer" });

      apiDisposables.push(
        api.onDidActivePanelChange(() => {
          syncApiSnapshot(api, set);
        }),
        api.onDidAddPanel(() => {
          syncApiSnapshot(api, set);
          schedulePersist();
        }),
        api.onDidRemovePanel(() => {
          syncApiSnapshot(api, set);
          schedulePersist();
        }),
        api.onDidLayoutChange(() => {
          syncApiSnapshot(api, set);
          schedulePersist();
        }),
        api.onDidMaximizedGroupChange(() => {
          syncApiSnapshot(api, set);
        }),
      );

      syncApiSnapshot(api, set);
    },

    detachApi: () => {
      if (persistTimer !== null) {
        window.clearTimeout(persistTimer);
        persistTimer = null;
      }
      for (const d of apiDisposables) d.dispose();
      apiDisposables = [];
      set({
        api: null,
        initialized: false,
        activePanelId: null,
        openPanelIds: [],
        maximizedGroupId: null,
      });
    },

    initializeLayout: () => {
      const { api, initialized } = get();
      if (!api || initialized) return;
      const modules = collectDockModules();
      if (modules.length === 0) return;

      const persisted = readPersistedLayout();
      if (persisted && hasAnyAvailablePanel(persisted.layout)) {
        suppressingPersist = true;
        try {
          api.fromJSON(persisted.layout);
          set({ initialized: true, activePresetId: persisted.presetId });
          // Prune any panels from disabled/uninstalled plugins & activate restored lazy panels
          get().pruneUnavailablePanels();
          for (const p of api.panels) {
            const mod = findDockModule(p.id);
            if (mod?.isLazy) triggerLazyActivationForModule(mod);
          }
          if (api.panels.length === 0) {
            get().applyBuiltinPreset("default");
          } else {
            syncApiSnapshot(api, set);
          }
        } catch {
          clearPersistedLayout();
          set({ initialized: true });
          get().applyBuiltinPreset("default");
        } finally {
          suppressingPersist = false;
        }
        return;
      }

      set({ initialized: true });
      get().applyBuiltinPreset("default");
    },

    pruneUnavailablePanels: () => {
      const { api, initialized } = get();
      if (!api || !initialized) return;
      const toRemove = api.panels.filter((p) => !isPanelAvailable(p.id));
      if (toRemove.length === 0) return;
      for (const panel of toRemove) {
        try {
          api.removePanel(panel);
        } catch {
          // ignore if group already collapsed
        }
      }
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    syncNewBuiltinPanels: () => {
      const { api, initialized } = get();
      if (!api || !initialized) return;
      if (api.panels.length === 0 && collectDockModules().length > 0) {
        get().applyBuiltinPreset("default");
      }
    },

    openOrFocusPanel: (idOrPanelId, opts) => {
      const { api } = get();
      if (!api) return;
      const mod = findDockModule(idOrPanelId);
      if (!mod) return;

      triggerLazyActivationForModule(mod);

      const existing = api.getPanel(mod.panelId);
      if (existing) {
        if (api.hasMaximizedGroup() && !existing.group.api.isMaximized()) {
          api.exitMaximizedGroup();
        }
        if (opts?.activate !== false) {
          existing.api.setActive();
        }
        syncApiSnapshot(api, set);
        return;
      }

      if (api.hasMaximizedGroup()) {
        api.exitMaximizedGroup();
      }

      const explicitGroup = opts?.referenceGroupId
        ? api.getGroup(opts.referenceGroupId)
        : undefined;
      if (explicitGroup) {
        addModulePanel(api, mod, {
          referenceGroup: explicitGroup,
          direction: "within",
          inactive: opts?.activate === false,
        });
        syncApiSnapshot(api, set);
        schedulePersist();
        return;
      }

      const location: DockLocation =
        opts?.location ??
        mod.dock?.defaultLocation ??
        (mod.category === "inspector" ? "right" : "center");

      if (location === "floating") {
        addModulePanel(api, mod, {
          floating: true,
          inactive: opts?.activate === false,
        });
        syncApiSnapshot(api, set);
        schedulePersist();
        return;
      }

      const gridGroups = pickGridGroups(api);
      if (gridGroups.length === 0) {
        addModulePanel(api, mod, { inactive: opts?.activate === false });
        syncApiSnapshot(api, set);
        schedulePersist();
        return;
      }

      if (location === "right" || mod.category === "inspector") {
        const inspGroup = gridGroups.find((g) => isInspectorGroup(g));
        if (inspGroup) {
          addModulePanel(api, mod, {
            referenceGroup: inspGroup,
            direction: "within",
            inactive: opts?.activate === false,
          });
        } else {
          const anchor = gridGroups[gridGroups.length - 1];
          addModulePanel(api, mod, {
            referenceGroup: anchor,
            direction: "right",
            initialWidth: mod.dock?.preferredWidth ?? 280,
            inactive: opts?.activate === false,
          });
        }
      } else if (location === "left" || location === "bottom") {
        const anchor =
          (api.activeGroup && api.activeGroup.api.location.type === "grid"
            ? api.activeGroup
            : gridGroups[0]) ?? gridGroups[0];
        addModulePanel(api, mod, {
          referenceGroup: anchor,
          direction: location === "bottom" ? "below" : "left",
          initialWidth: location === "left" ? (mod.dock?.preferredWidth ?? 260) : undefined,
          initialHeight: location === "bottom" ? (mod.dock?.preferredHeight ?? 240) : undefined,
          inactive: opts?.activate === false,
        });
      } else {
        // Prefer active grid workspace group, else first non-inspector grid group
        const activeGrid =
          api.activeGroup &&
          api.activeGroup.api.location.type === "grid" &&
          !isInspectorGroup(api.activeGroup)
            ? api.activeGroup
            : null;
        const primaryGroup =
          activeGrid ?? gridGroups.find((g) => !isInspectorGroup(g)) ?? gridGroups[0];
        addModulePanel(api, mod, {
          referenceGroup: primaryGroup,
          direction: "within",
          inactive: opts?.activate === false,
        });
      }

      syncApiSnapshot(api, set);
      schedulePersist();
    },

    closePanel: (panelId) => {
      const { api } = get();
      if (!api) return;
      const panel = api.getPanel(panelId);
      if (!panel) return;
      api.removePanel(panel);
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    togglePanel: (idOrPanelId, opts) => {
      const { api } = get();
      if (!api) return;
      const mod = findDockModule(idOrPanelId);
      if (!mod) return;
      const existing = api.getPanel(mod.panelId);
      if (existing) {
        api.removePanel(existing);
        syncApiSnapshot(api, set);
        schedulePersist();
      } else {
        get().openOrFocusPanel(mod.panelId, opts);
      }
    },

    closeOtherPanels: (panelId) => {
      const { api } = get();
      if (!api) return;
      const target = api.getPanel(panelId);
      if (!target) return;
      const others = target.group.panels.filter((p) => p.id !== panelId);
      for (const p of others) {
        api.removePanel(p);
      }
      target.api.setActive();
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    closeGroup: (groupId) => {
      const { api } = get();
      if (!api) return;
      const group = api.getGroup(groupId);
      if (!group) return;
      api.removeGroup(group);
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    splitPanel: (panelId, direction) => {
      const { api } = get();
      if (!api) return;
      const panel = api.getPanel(panelId);
      if (!panel) return;
      if (panel.group.api.location.type === "floating") {
        get().dockFloatingPanel(panelId);
        return;
      }
      if (panel.group.panels.length <= 1) return;
      panel.api.moveTo({
        group: panel.api.group,
        position: splitDirToPosition(direction),
      });
      panel.api.setActive();
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    floatPanel: (panelId) => {
      const { api } = get();
      if (!api) return;
      const panel = api.getPanel(panelId);
      if (!panel) return;
      if (panel.group.api.location.type === "floating") return;
      const mod = findDockModule(panelId);
      const w = Math.min(
        Math.max(320, mod?.dock?.preferredWidth ?? (mod?.category === "inspector" ? 320 : 680)),
        Math.max(360, api.width - 80),
      );
      const h = Math.min(
        Math.max(260, mod?.dock?.preferredHeight ?? (mod?.category === "inspector" ? 460 : 500)),
        Math.max(300, api.height - 80),
      );
      const x = Math.max(24, Math.round((api.width - w) / 2));
      const y = Math.max(24, Math.round((api.height - h) / 2));
      api.addFloatingGroup(panel, { width: w, height: h, x, y });
      panel.api.setActive();
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    dockFloatingPanel: (panelId) => {
      const { api } = get();
      if (!api) return;
      const panel = api.getPanel(panelId);
      if (!panel) return;
      if (panel.group.api.location.type !== "floating") return;
      const gridGroups = pickGridGroups(api);
      if (gridGroups.length > 0) {
        const mod = findDockModule(panelId);
        const preferred =
          mod?.category === "inspector"
            ? (gridGroups.find((g) => isInspectorGroup(g)) ?? gridGroups[gridGroups.length - 1])
            : (gridGroups.find((g) => !isInspectorGroup(g)) ?? gridGroups[0]);
        panel.api.moveTo({ group: preferred, position: "center" });
      } else {
        const newGroup = api.addGroup();
        panel.api.moveTo({ group: newGroup, position: "center" });
      }
      panel.api.setActive();
      syncApiSnapshot(api, set);
      schedulePersist();
    },

    toggleMaximizePanel: (panelId) => {
      const { api } = get();
      if (!api) return;
      const target = panelId ? api.getPanel(panelId) : api.activePanel;
      if (!target) {
        if (api.hasMaximizedGroup()) {
          api.exitMaximizedGroup();
          syncApiSnapshot(api, set);
        }
        return;
      }
      if (target.group.api.location.type === "floating") return;
      if (target.group.api.isMaximized()) {
        api.exitMaximizedGroup();
      } else {
        api.maximizeGroup(target);
      }
      syncApiSnapshot(api, set);
    },

    toggleInspectorPanels: () => {
      const { api, lastClosedInspectorIds } = get();
      if (!api) return;
      const openInspectors = api.panels.filter((p) => {
        if (p.id.startsWith("inspector:")) return true;
        return findDockModule(p.id)?.category === "inspector";
      });

      if (openInspectors.length > 0) {
        const closedIds = openInspectors.map((p) => p.id);
        for (const p of openInspectors) {
          api.removePanel(p);
        }
        set({ lastClosedInspectorIds: closedIds });
        syncApiSnapshot(api, set);
        schedulePersist();
        return;
      }

      const allInspectors = collectDockModules().filter(
        (m) => m.category === "inspector" && !m.hiddenInDefault,
      );
      const restoreIds =
        lastClosedInspectorIds.length > 0
          ? lastClosedInspectorIds.filter((id) => isPanelAvailable(id))
          : allInspectors.map((m) => m.panelId);
      const targets = restoreIds.length > 0 ? restoreIds : allInspectors.map((m) => m.panelId);

      for (let i = 0; i < targets.length; i++) {
        get().openOrFocusPanel(targets[i], {
          location: "right",
          activate: i === 0,
        });
      }
    },

    applyBuiltinPreset: (presetId) => {
      const { api } = get();
      if (!api) return;
      const modules = collectDockModules();
      if (modules.length === 0) return;

      const workspaceMods = modules.filter(
        (m) => m.category === "workspace" && !m.hiddenInDefault && !m.isLazy,
      );
      const fallbackWorkspaceMods =
        workspaceMods.length > 0
          ? workspaceMods
          : modules.filter((m) => m.category !== "inspector" && !m.isLazy).slice(0, 1);
      const inspectorMods = modules.filter(
        (m) => m.category === "inspector" && !m.hiddenInDefault && !m.isLazy,
      );

      suppressingPersist = true;
      try {
        if (api.hasMaximizedGroup()) {
          api.exitMaximizedGroup();
        }
        api.clear();

        if (presetId === "focus") {
          let mainGroup: DockviewGroupPanel | undefined;
          let preferredPanel: IDockviewPanel | undefined;
          for (const mod of fallbackWorkspaceMods) {
            const p = addModulePanel(api, mod, {
              referenceGroup: mainGroup,
              direction: "within",
              inactive: Boolean(mainGroup),
            });
            if (!mainGroup) mainGroup = p.group;
            if (!preferredPanel && mod.roles.includes("stage")) {
              preferredPanel = p;
            }
          }
          if (preferredPanel) preferredPanel.api.setActive();
        } else if (presetId === "dual" && fallbackWorkspaceMods.length >= 2) {
          const galleryMod =
            fallbackWorkspaceMods.find((m) => m.roles.includes("gallery")) ??
            fallbackWorkspaceMods[0];
          const stageMod =
            fallbackWorkspaceMods.find(
              (m) => m.panelId !== galleryMod.panelId && m.roles.includes("stage"),
            ) ?? fallbackWorkspaceMods.find((m) => m.panelId !== galleryMod.panelId)!;
          const restWorkspace = fallbackWorkspaceMods.filter(
            (m) => m.panelId !== galleryMod.panelId && m.panelId !== stageMod.panelId,
          );

          const leftPanel = addModulePanel(api, galleryMod);
          const centerPanel = addModulePanel(api, stageMod, {
            referenceGroup: leftPanel.group,
            direction: "right",
          });
          for (const mod of restWorkspace) {
            addModulePanel(api, mod, {
              referenceGroup: centerPanel.group,
              direction: "within",
              inactive: true,
            });
          }

          let rightGroup: DockviewGroupPanel | undefined;
          for (const insp of inspectorMods) {
            const p = addModulePanel(api, insp, {
              referenceGroup: rightGroup ?? centerPanel.group,
              direction: rightGroup ? "within" : "right",
              initialWidth: rightGroup ? undefined : 276,
              inactive: Boolean(rightGroup),
            });
            if (!rightGroup) rightGroup = p.group;
          }

          // Balance widths gracefully once layout is mounted
          const totalW = api.width;
          if (totalW > 600) {
            const inspW = rightGroup ? Math.min(300, Math.max(240, Math.round(totalW * 0.2))) : 0;
            const remain = totalW - inspW;
            const leftW = Math.round(remain * 0.44);
            leftPanel.group.api.setSize({ width: leftW });
            if (rightGroup) {
              rightGroup.api.setSize({ width: inspW });
            }
          }
          leftPanel.api.setActive();
        } else {
          // "default" preset: single multi-tab main workspace group + right inspector tab group
          const galleryMod =
            fallbackWorkspaceMods.find((m) => m.roles.includes("gallery")) ??
            fallbackWorkspaceMods[0];
          const orderedMain = galleryMod
            ? [
                galleryMod,
                ...fallbackWorkspaceMods.filter((m) => m.panelId !== galleryMod.panelId),
              ]
            : fallbackWorkspaceMods;

          let mainGroup: DockviewGroupPanel | undefined;
          let firstPanel: IDockviewPanel | undefined;
          for (const mod of orderedMain) {
            const p = addModulePanel(api, mod, {
              referenceGroup: mainGroup,
              direction: "within",
              inactive: Boolean(mainGroup),
            });
            if (!mainGroup) {
              mainGroup = p.group;
              firstPanel = p;
            }
          }

          let rightGroup: DockviewGroupPanel | undefined;
          for (const insp of inspectorMods) {
            const p = addModulePanel(api, insp, {
              referenceGroup: rightGroup ?? mainGroup,
              direction: rightGroup ? "within" : mainGroup ? "right" : undefined,
              initialWidth: rightGroup ? undefined : 276,
              inactive: Boolean(rightGroup),
            });
            if (!rightGroup) rightGroup = p.group;
          }

          if (rightGroup && api.width > 640) {
            rightGroup.api.setSize({
              width: Math.min(300, Math.max(248, Math.round(api.width * 0.21))),
            });
          }
          if (firstPanel) {
            firstPanel.api.setActive();
          }
        }

        set({ activePresetId: presetId });
        syncApiSnapshot(api, set);
        try {
          writePersistedLayout(presetId, api.toJSON());
        } catch {
          // ignore
        }
      } finally {
        suppressingPersist = false;
      }
    },

    saveCustomPreset: (name) => {
      const { api, customPresets } = get();
      const trimmed = name.trim();
      if (!api || !trimmed) return null;
      const layout = api.toJSON();
      const existing = customPresets.find((p) => p.name === trimmed);
      const saved: SavedLayoutPreset = {
        id: existing ? existing.id : `custom_${Date.now()}`,
        name: trimmed,
        createdAt: Date.now(),
        layout,
      };
      const next = [...customPresets.filter((p) => p.id !== saved.id), saved];
      writeCustomPresets(next);
      writePersistedLayout(saved.id, layout);
      set({ customPresets: next, activePresetId: saved.id });
      return saved;
    },

    applyCustomPreset: (presetId) => {
      const { api, customPresets } = get();
      if (!api) return false;
      const preset = customPresets.find((p) => p.id === presetId);
      if (!preset) return false;
      suppressingPersist = true;
      try {
        if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
        api.fromJSON(preset.layout);
        set({ activePresetId: preset.id });
        get().pruneUnavailablePanels();
        for (const p of api.panels) {
          const mod = findDockModule(p.id);
          if (mod?.isLazy) triggerLazyActivationForModule(mod);
        }
        syncApiSnapshot(api, set);
        writePersistedLayout(preset.id, api.toJSON());
        return true;
      } catch {
        return false;
      } finally {
        suppressingPersist = false;
      }
    },

    deleteCustomPreset: (presetId) => {
      const { customPresets, activePresetId } = get();
      const next = customPresets.filter((p) => p.id !== presetId);
      writeCustomPresets(next);
      set({
        customPresets: next,
        activePresetId: activePresetId === presetId ? "custom" : activePresetId,
      });
    },

    resetToDefault: () => {
      clearPersistedLayout();
      get().applyBuiltinPreset("default");
    },

    setLocked: (locked) => {
      writeStoredLocked(locked);
      const { api } = get();
      api?.updateOptions({ locked });
      set({ locked });
    },
  };
});
