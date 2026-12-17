import { create } from "zustand";
import type { ReactNode } from "react";

export type ContextMenuEntry =
  | { type: "header"; label: string }
  | { type: "separator" }
  | {
      type?: "item";
      label: string;
      shortcut?: string;
      icon?: ReactNode;
      danger?: boolean;
      disabled?: boolean;
      onClick: () => void;
    };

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
