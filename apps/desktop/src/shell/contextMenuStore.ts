import { create } from "zustand";
import type { ContextMenuEntry } from "@vexel/sdk";

export type { ContextMenuEntry };

interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
  entries: ContextMenuEntry[];
  show: (x: number, y: number, entries: ContextMenuEntry[]) => void;
  close: () => void;
}

export const useContextMenuStore = create<ContextMenuState>((set) => ({
  open: false,
  x: 0,
  y: 0,
  entries: [],
  show: (x, y, entries) => set({ open: true, x, y, entries }),
  close: () => set({ open: false, entries: [] }),
}));
