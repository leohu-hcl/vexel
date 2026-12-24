import { create } from "zustand";
import type { ContextMenuEntry, ContextMenuScope } from "@vexel/sdk";
import { cleanMenuEntries, composeScopedContextMenu } from "./menuBuilder";

export type { ContextMenuEntry };

interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
  entries: ContextMenuEntry[];
  show: (x: number, y: number, entries: ContextMenuEntry[]) => void;
  showScoped: (
    scope: ContextMenuScope,
    target: unknown,
    x: number,
    y: number,
    localEntries?: ContextMenuEntry[],
  ) => void;
  close: () => void;
}

export const useContextMenuStore = create<ContextMenuState>((set) => ({
  open: false,
  x: 0,
  y: 0,
  entries: [],
  show: (x, y, entries) => {
    const cleaned = cleanMenuEntries(entries);
    if (cleaned.length === 0) {
      set({ open: false, entries: [] });
      return;
    }
    set({ open: true, x, y, entries: cleaned });
  },
  showScoped: (scope, target, x, y, localEntries) => {
    const cleaned = composeScopedContextMenu(scope, target, localEntries);
    if (cleaned.length === 0) {
      set({ open: false, entries: [] });
      return;
    }
    set({ open: true, x, y, entries: cleaned });
  },
  close: () => set({ open: false, entries: [] }),
}));
