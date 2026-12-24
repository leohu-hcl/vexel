import { create } from "zustand";
import type {
  AssetEntry,
  ComparePair,
  SettingsSectionScope,
  StagePreviewOverride,
  WorkspaceConfig,
} from "@vexel/sdk";
import { useContributionRegistry } from "./contributionRegistry";
import { hostApi } from "./hostApi";
import { registerDockActiveViewSync, useDockLayoutStore } from "../shell/dock/dockLayoutStore";
import { viewPanelId } from "../shell/dock/dockRegistry";

const ACTIVE_WORKSPACE_STORAGE_KEY = "vexel.ui.activeWorkspaceId";
const ACTIVE_VIEW_STORAGE_KEY = "vexel.ui.activeViewId";
const INSPECTOR_STORAGE_KEY = "vexel.ui.inspectorOpen";

export type SettingsTab = SettingsSectionScope | "about";

function readSavedInspectorOpen(): boolean {
  try {
    const saved = localStorage.getItem(INSPECTOR_STORAGE_KEY);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    // ignore storage errors
  }
  return typeof window === "undefined" ? true : window.innerWidth >= 1340;
}

function writeSavedInspectorOpen(open: boolean): void {
  try {
    localStorage.setItem(INSPECTOR_STORAGE_KEY, open ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function readSavedWorkspaceId(): string | null {
  try {
    const raw = localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

function writeSavedWorkspaceId(id: string | null): void {
  try {
    if (id && id.trim()) {
      localStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, id.trim());
    } else {
      localStorage.removeItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function readSavedViewId(): string {
  try {
    return localStorage.getItem(ACTIVE_VIEW_STORAGE_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

function writeSavedViewId(viewId: string): void {
  try {
    const trimmed = viewId.trim();
    if (trimmed) {
      localStorage.setItem(ACTIVE_VIEW_STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(ACTIVE_VIEW_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

let hasExplicitSelection = false;

interface WorkspaceRuntimeState {
  workspaces: WorkspaceConfig[];
  activeWorkspaceId: string | null;
  activeViewId: string;
  previousViewId: string | null;
  selectedAsset: AssetEntry | null;
  comparePair: ComparePair | null;
  inspectList: AssetEntry[];
  previewOverride: StagePreviewOverride | null;
  storageModalOpen: boolean;
  settingsScope: SettingsTab;
  inspectorOpen: boolean;
  paletteOpen: boolean;
  managerOpen: boolean;

  refreshWorkspaces: () => Promise<WorkspaceConfig[]>;
  setActiveWorkspace: (id: string | null) => void;
  removeWorkspace: (id: string) => Promise<void>;
  renameWorkspace: (id: string, name: string) => Promise<WorkspaceConfig>;
  setStorageModalOpen: (open: boolean) => void;
  openSettingsModal: (scope?: SettingsTab) => void;
  setSettingsScope: (scope: SettingsTab) => void;
  setInspectorOpen: (open: boolean) => void;
  toggleInspector: () => void;
  setPaletteOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  setManagerOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  focusView: (viewId: string) => void;
  syncActiveViewFromDock: (viewId: string) => void;
  goBack: () => void;
  setSelectedAsset: (asset: AssetEntry | null) => void;
  setComparePair: (pair: ComparePair | null) => void;
  openInspect: (asset: AssetEntry, list?: AssetEntry[]) => void;
  openCompare: (pair: ComparePair) => void;
  stepInspect: (delta: -1 | 1) => boolean;
  setPreviewOverride: (override: StagePreviewOverride | null) => void;
}

function sameAsset(a: AssetEntry, b: AssetEntry): boolean {
  return (
    a.assetRef.workspaceId === b.assetRef.workspaceId &&
    a.assetRef.relPath === b.assetRef.relPath &&
    (a.assetRef.revisionId ?? null) === (b.assetRef.revisionId ?? null)
  );
}

function resolveFallbackViewId(excludeId?: string | null): string {
  const rail = useContributionRegistry.getState().activityRail;
  const visible = rail.find((r) => !r.item.hiddenInRail && r.item.id !== excludeId);
  if (visible) return visible.item.id;
  const anyOther = rail.find((r) => r.item.id !== excludeId);
  return anyOther?.item.id ?? rail[0]?.item.id ?? "";
}

function resolveStageViewId(): string | null {
  const rail = useContributionRegistry.getState().activityRail;
  return rail.find((r) => r.item.roles?.includes("stage"))?.item.id ?? null;
}

export const useWorkspaceStore = create<WorkspaceRuntimeState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: readSavedWorkspaceId(),
  activeViewId: readSavedViewId(),
  previousViewId: null,
  selectedAsset: null,
  comparePair: null,
  inspectList: [],
  previewOverride: null,
  storageModalOpen: false,
  settingsScope: "general",
  inspectorOpen: readSavedInspectorOpen(),
  paletteOpen: false,
  managerOpen: false,

  refreshWorkspaces: async () => {
    const [list, persistedId] = await Promise.all([
      hostApi.listWorkspaces(),
      hostApi.getActiveWorkspace().catch(() => null),
    ]);
    const cur = get().activeWorkspaceId;
    const valid = (id: string | null | undefined): id is string =>
      Boolean(id && list.some((w) => w.id === id));

    let nextActiveId: string | null = null;
    if (hasExplicitSelection && valid(cur)) {
      nextActiveId = cur;
    } else if (valid(persistedId)) {
      nextActiveId = persistedId;
    } else if (valid(cur)) {
      nextActiveId = cur;
    } else {
      nextActiveId = list[0]?.id ?? null;
    }

    set({
      workspaces: list,
      activeWorkspaceId: nextActiveId,
    });
    writeSavedWorkspaceId(nextActiveId);
    if (nextActiveId !== persistedId) {
      void hostApi.setActiveWorkspace(nextActiveId).catch(() => {});
    }
    return list;
  },

  setActiveWorkspace: (id) => {
    hasExplicitSelection = true;
    set({ activeWorkspaceId: id });
    writeSavedWorkspaceId(id);
    void hostApi.setActiveWorkspace(id).catch(() => {});
  },

  removeWorkspace: async (id) => {
    await hostApi.removeWorkspace(id);
    const list = await hostApi.listWorkspaces();
    const cur = get().activeWorkspaceId;
    const sel = get().selectedAsset;
    const curList = get().inspectList;
    const nextActiveId = cur === id ? (list[0]?.id ?? null) : cur;
    set({
      workspaces: list,
      activeWorkspaceId: nextActiveId,
      selectedAsset: sel?.assetRef.workspaceId === id ? null : sel,
      inspectList: curList.some((a) => a.assetRef.workspaceId === id) ? [] : curList,
    });
    writeSavedWorkspaceId(nextActiveId);
    if (cur === id) {
      void hostApi.setActiveWorkspace(nextActiveId).catch(() => {});
    }
  },

  renameWorkspace: async (id, name) => {
    const updated = await hostApi.renameWorkspace(id, name);
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? updated : w)),
    }));
    return updated;
  },

  setStorageModalOpen: (open) =>
    set((s) => ({
      storageModalOpen: open,
      settingsScope: open ? "storage" : s.settingsScope,
    })),

  openSettingsModal: (scope = "general") =>
    set({
      storageModalOpen: true,
      settingsScope: scope,
    }),

  setSettingsScope: (scope) => set({ settingsScope: scope }),

  setInspectorOpen: (open) => {
    writeSavedInspectorOpen(open);
    set({ inspectorOpen: open });
  },

  toggleInspector: () => {
    useDockLayoutStore.getState().toggleInspectorPanels();
    set((s) => {
      const next = !s.inspectorOpen;
      writeSavedInspectorOpen(next);
      return { inspectorOpen: next };
    });
  },

  setPaletteOpen: (open) =>
    set((s) => ({ paletteOpen: typeof open === "function" ? open(s.paletteOpen) : open })),

  setManagerOpen: (open) =>
    set((s) => ({ managerOpen: typeof open === "function" ? open(s.managerOpen) : open })),

  focusView: (viewId) => {
    writeSavedViewId(viewId);
    set((s) => ({
      activeViewId: viewId,
      previousViewId:
        s.activeViewId && s.activeViewId !== viewId ? s.activeViewId : s.previousViewId,
    }));
    if (viewId) {
      useDockLayoutStore.getState().openOrFocusPanel(viewPanelId(viewId), { activate: true });
    }
  },

  syncActiveViewFromDock: (viewId) => {
    const cur = get().activeViewId;
    if (!viewId || cur === viewId) return;
    writeSavedViewId(viewId);
    set((s) => ({
      activeViewId: viewId,
      previousViewId:
        s.activeViewId && s.activeViewId !== viewId ? s.activeViewId : s.previousViewId,
    }));
  },

  goBack: () => {
    const s = get();
    const rail = useContributionRegistry.getState().activityRail;
    const prevValid =
      s.previousViewId &&
      s.previousViewId !== s.activeViewId &&
      rail.some((r) => r.item.id === s.previousViewId);
    const target = prevValid ? s.previousViewId! : resolveFallbackViewId(s.activeViewId);
    writeSavedViewId(target);
    set({
      activeViewId: target,
      previousViewId: null,
    });
    if (target) {
      useDockLayoutStore.getState().openOrFocusPanel(viewPanelId(target), { activate: true });
    }
  },

  setSelectedAsset: (asset) =>
    set((s) => {
      const keepOverride =
        asset &&
        s.previewOverride &&
        s.previewOverride.workspaceId === asset.assetRef.workspaceId &&
        s.previewOverride.relPath === asset.assetRef.relPath &&
        (s.previewOverride.revisionId ?? null) === (asset.assetRef.revisionId ?? null);
      return {
        selectedAsset: asset,
        previewOverride: keepOverride ? s.previewOverride : null,
        inspectList: asset
          ? s.inspectList.map((it) => (sameAsset(it, asset) ? asset : it))
          : s.inspectList,
      };
    }),
  setComparePair: (pair) => set({ comparePair: pair, previewOverride: null }),

  openInspect: (asset, list) => {
    const stageId = resolveStageViewId();
    set((s) => {
      const nextList =
        list !== undefined
          ? list
          : s.inspectList.some((it) => sameAsset(it, asset))
            ? s.inspectList.map((it) => (sameAsset(it, asset) ? asset : it))
            : [];
      return {
        selectedAsset: asset,
        comparePair: null,
        previewOverride: null,
        inspectList: nextList,
        ...(stageId
          ? {
              previousViewId:
                s.activeViewId && s.activeViewId !== stageId ? s.activeViewId : s.previousViewId,
              activeViewId: stageId,
            }
          : {}),
      };
    });
    if (stageId) {
      useDockLayoutStore.getState().openOrFocusPanel(viewPanelId(stageId), { activate: true });
    }
  },

  openCompare: (pair) => {
    const stageId = resolveStageViewId();
    set((s) => ({
      comparePair: pair,
      previewOverride: null,
      selectedAsset: pair.right ?? pair.left,
      ...(stageId
        ? {
            previousViewId:
              s.activeViewId && s.activeViewId !== stageId ? s.activeViewId : s.previousViewId,
            activeViewId: stageId,
          }
        : {}),
    }));
    if (stageId) {
      useDockLayoutStore.getState().openOrFocusPanel(viewPanelId(stageId), { activate: true });
    }
  },

  stepInspect: (delta) => {
    const { inspectList, selectedAsset } = get();
    if (inspectList.length < 2 || !selectedAsset) return false;
    const idx = inspectList.findIndex((it) => sameAsset(it, selectedAsset));
    if (idx < 0) return false;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= inspectList.length) return false;
    set({ selectedAsset: inspectList[nextIdx], comparePair: null, previewOverride: null });
    return true;
  },

  setPreviewOverride: (override) => set({ previewOverride: override }),
}));

registerDockActiveViewSync((viewId) => {
  useWorkspaceStore.getState().syncActiveViewFromDock(viewId);
});
