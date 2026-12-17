import { create } from "zustand";

export interface ToastItem {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

interface ToastState {
  items: ToastItem[];
  push: (kind: ToastItem["kind"], text: string) => void;
  dismiss: (id: number) => void;
}

let seq = 1;

export const useToastStore = create<ToastState>((set) => ({
  items: [],
  push: (kind, text) => {
    const id = seq++;
    set((s) => ({ items: [...s.items.slice(-3), { id, kind, text }] }));
    window.setTimeout(() => {
      set((s) => ({ items: s.items.filter((t) => t.id !== id) }));
    }, 3600);
  },
  dismiss: (id) => set((s) => ({ items: s.items.filter((t) => t.id !== id) })),
}));
