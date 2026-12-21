import { create } from "zustand";
import type {
  AssetEntry,
  ComparePair,
  StagePreviewOverride,
  WorkspaceConfig,
} from "@vexel/sdk";
import { useContributionRegistry } from "./contributionRegistry";
import { hostApi } from "./hostApi";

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
  paletteOpen: boolean;
  managerOpen: boolean;

  refreshWorkspaces: () => Promise<WorkspaceConfig[]>;
  setActiveWorkspace: (id: string | null) => void;
  removeWorkspace: (id: string) => Promise<void>;
  renameWorkspace: (id: string, name: string) => Promise<WorkspaceConfig>;
  setStorageModalOpen: (open: boolean) => void;
  setPaletteOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  setManagerOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  focusView: (viewId: string) => void;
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
  activeWorkspaceId: null,
  activeViewId: "",
  previousViewId: null,
  selectedAsset: null,
  comparePair: null,
  inspectList: [],
  previewOverride: null,
  storageModalOpen: false,
  paletteOpen: false,
  managerOpen: false,

  refreshWorkspaces: async () => {
    const list = await hostApi.listWorkspaces();
    const cur = get().activeWorkspaceId;
    const stillExists = cur && list.some((w) => w.id === cur);
    set({
      workspaces: list,
      activeWorkspaceId: stillExists ? cur : (list[0]?.id ?? null),
    });
    return list;
  },

  setActiveWorkspace: (id) => set({ activeWorkspaceId: id }),

  removeWorkspace: async (id) => {
    await hostApi.removeWorkspace(id);
    const list = await hostApi.listWorkspaces();
    const cur = get().activeWorkspaceId;
    const sel = get().selectedAsset;
    const curList = get().inspectList;
    set({
      workspaces: list,
      activeWorkspaceId: cur === id ? (list[0]?.id ?? null) : cur,
      selectedAsset: sel?.assetRef.workspaceId === id ? null : sel,
      inspectList: curList.some((a) => a.assetRef.workspaceId === id) ? [] : curList,
    });
  },

  renameWorkspace: async (id, name) => {
    const updated = await hostApi.renameWorkspace(id, name);
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? updated : w)),
    }));
    return updated;
  },

  setStorageModalOpen: (open) => set({ storageModalOpen: open }),

  setPaletteOpen: (open) =>
    set((s) => ({ paletteOpen: typeof open === "function" ? open(s.paletteOpen) : open })),

  setManagerOpen: (open) =>
    set((s) => ({ managerOpen: typeof open === "function" ? open(s.managerOpen) : open })),

  focusView: (viewId) =>
    set((s) => ({
      activeViewId: viewId,
      previousViewId:
        s.activeViewId && s.activeViewId !== viewId ? s.activeViewId : s.previousViewId,
    })),

  goBack: () =>
    set((s) => {
      const rail = useContributionRegistry.getState().activityRail;
      const prevValid =
        s.previousViewId &&
        s.previousViewId !== s.activeViewId &&
        rail.some((r) => r.item.id === s.previousViewId);
      const target = prevValid ? s.previousViewId! : resolveFallbackViewId(s.activeViewId);
      return {
        activeViewId: target,
        previousViewId: null,
      };
    }),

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

  openInspect: (asset, list) =>
    set((s) => {
      const nextList =
        list !== undefined
          ? list
          : s.inspectList.some((it) => sameAsset(it, asset))
            ? s.inspectList.map((it) => (sameAsset(it, asset) ? asset : it))
            : [];
      const stageId = resolveStageViewId();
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
    }),

  openCompare: (pair) =>
    set((s) => {
      const stageId = resolveStageViewId();
      return {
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
      };
    }),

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
