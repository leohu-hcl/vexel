import { create } from "zustand";
import type { AssetEntry, ComparePair, WorkspaceConfig } from "@vexel/sdk";
import { hostApi } from "./hostApi";

interface WorkspaceRuntimeState {
  workspaces: WorkspaceConfig[];
  activeWorkspaceId: string | null;
  activeViewId: string;
  selectedAsset: AssetEntry | null;
  comparePair: ComparePair | null;

  refreshWorkspaces: () => Promise<WorkspaceConfig[]>;
  setActiveWorkspace: (id: string | null) => void;
  removeWorkspace: (id: string) => Promise<void>;
  focusView: (viewId: string) => void;
  setSelectedAsset: (asset: AssetEntry | null) => void;
  setComparePair: (pair: ComparePair | null) => void;
  openInspect: (asset: AssetEntry) => void;
  openCompare: (pair: ComparePair) => void;
}

export const useWorkspaceStore = create<WorkspaceRuntimeState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  activeViewId: "launchpad",
  selectedAsset: null,
  comparePair: null,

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
    set({
      workspaces: list,
      activeWorkspaceId: cur === id ? (list[0]?.id ?? null) : cur,
    });
  },

  focusView: (viewId) => set({ activeViewId: viewId }),
  setSelectedAsset: (asset) => set({ selectedAsset: asset }),
  setComparePair: (pair) => set({ comparePair: pair }),

  openInspect: (asset) =>
    set({
      selectedAsset: asset,
      comparePair: null,
      activeViewId: "image-diff",
    }),

  openCompare: (pair) =>
    set({
      comparePair: pair,
      selectedAsset: pair.right ?? pair.left,
      activeViewId: "image-diff",
    }),
}));
