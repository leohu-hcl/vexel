import { create } from "zustand";
import { api } from "../api/tauri";
import type { OcrImageResult } from "../types";

export type OcrOverlayPlacement = "below" | "above" | "right" | "inline";

export interface OcrOverlayPrefs {
  placement: OcrOverlayPlacement;
  offsetX: number;
  offsetY: number;
  opacity: number;
  fontScale: number;
  showBoxes: boolean;
  showLabels: boolean;
}

const PREFS_STORAGE_KEY = "artvault_ocr_overlay_prefs_v1";

export const DEFAULT_OCR_OVERLAY_PREFS: OcrOverlayPrefs = {
  placement: "below",
  offsetX: 0,
  offsetY: 4,
  opacity: 0.88,
  fontScale: 1.0,
  showBoxes: true,
  showLabels: true,
};

function loadSavedPrefs(): OcrOverlayPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_OCR_OVERLAY_PREFS;
    const parsed = JSON.parse(raw) as Partial<OcrOverlayPrefs>;
    return {
      placement:
        parsed.placement === "below" ||
        parsed.placement === "above" ||
        parsed.placement === "right" ||
        parsed.placement === "inline"
          ? parsed.placement
          : DEFAULT_OCR_OVERLAY_PREFS.placement,
      offsetX:
        typeof parsed.offsetX === "number" && Number.isFinite(parsed.offsetX)
          ? Math.max(-120, Math.min(120, Math.round(parsed.offsetX)))
          : DEFAULT_OCR_OVERLAY_PREFS.offsetX,
      offsetY:
        typeof parsed.offsetY === "number" && Number.isFinite(parsed.offsetY)
          ? Math.max(-120, Math.min(120, Math.round(parsed.offsetY)))
          : DEFAULT_OCR_OVERLAY_PREFS.offsetY,
      opacity:
        typeof parsed.opacity === "number" && Number.isFinite(parsed.opacity)
          ? Math.max(0.2, Math.min(1, parsed.opacity))
          : DEFAULT_OCR_OVERLAY_PREFS.opacity,
      fontScale:
        typeof parsed.fontScale === "number" && Number.isFinite(parsed.fontScale)
          ? Math.max(0.7, Math.min(1.8, parsed.fontScale))
          : DEFAULT_OCR_OVERLAY_PREFS.fontScale,
      showBoxes:
        typeof parsed.showBoxes === "boolean"
          ? parsed.showBoxes
          : DEFAULT_OCR_OVERLAY_PREFS.showBoxes,
      showLabels:
        typeof parsed.showLabels === "boolean"
          ? parsed.showLabels
          : DEFAULT_OCR_OVERLAY_PREFS.showLabels,
    };
  } catch {
    return DEFAULT_OCR_OVERLAY_PREFS;
  }
}

function savePrefs(prefs: OcrOverlayPrefs) {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

/** Build a stable cache/visibility key shared across Asset Browser, Lightbox, and Visual Diff. */
export function makeOcrAssetKey(
  projectId: string | null | undefined,
  sha256: string | null | undefined,
  relPath: string | null | undefined,
): string {
  const pid = projectId || "";
  if (sha256 && sha256.trim()) {
    return `${pid}::sha::${sha256.trim()}`;
  }
  return `${pid}::path::${relPath || ""}`;
}

export interface RunOcrAssetArgs {
  projectId: string;
  revisionSelector: string;
  relPath: string;
  sha256?: string | null;
  force?: boolean;
  showToast?: (kind: "success" | "info" | "error", text: string) => void;
}

interface OcrStoreState {
  resultsByKey: Record<string, OcrImageResult>;
  visibleByKey: Record<string, boolean>;
  loadingByKey: Record<string, boolean>;
  activeLineIndex: number | null;
  prefs: OcrOverlayPrefs;

  setVisible: (key: string, visible: boolean) => void;
  toggleVisible: (key: string) => void;
  setActiveLineIndex: (index: number | null) => void;
  updatePrefs: (patch: Partial<OcrOverlayPrefs>) => void;
  resetOffset: () => void;
  clearLocalResults: () => void;
  runOcrForAsset: (args: RunOcrAssetArgs) => Promise<OcrImageResult | null>;
}

export const useOcrStore = create<OcrStoreState>((set, get) => ({
  resultsByKey: {},
  visibleByKey: {},
  loadingByKey: {},
  activeLineIndex: null,
  prefs: loadSavedPrefs(),

  setVisible: (key, visible) =>
    set((s) => ({
      visibleByKey: { ...s.visibleByKey, [key]: visible },
    })),

  toggleVisible: (key) =>
    set((s) => ({
      visibleByKey: { ...s.visibleByKey, [key]: !s.visibleByKey[key] },
    })),

  setActiveLineIndex: (index) => set({ activeLineIndex: index }),

  updatePrefs: (patch) =>
    set((s) => {
      const next: OcrOverlayPrefs = { ...s.prefs, ...patch };
      savePrefs(next);
      return { prefs: next };
    }),

  resetOffset: () =>
    set((s) => {
      const defaultsByPlacement: Record<OcrOverlayPlacement, { x: number; y: number }> = {
        below: { x: 0, y: 4 },
        above: { x: 0, y: 4 },
        right: { x: 6, y: 0 },
        inline: { x: 10, y: 12 },
      };
      const def = defaultsByPlacement[s.prefs.placement];
      const next: OcrOverlayPrefs = {
        ...s.prefs,
        offsetX: def.x,
        offsetY: def.y,
        opacity: DEFAULT_OCR_OVERLAY_PREFS.opacity,
        fontScale: DEFAULT_OCR_OVERLAY_PREFS.fontScale,
      };
      savePrefs(next);
      return { prefs: next };
    }),

  clearLocalResults: () =>
    set({
      resultsByKey: {},
      visibleByKey: {},
      activeLineIndex: null,
    }),

  runOcrForAsset: async ({
    projectId,
    revisionSelector,
    relPath,
    sha256,
    force = false,
    showToast,
  }) => {
    const key = makeOcrAssetKey(projectId, sha256, relPath);
    if (get().loadingByKey[key]) {
      return get().resultsByKey[key] ?? null;
    }

    set((s) => ({
      loadingByKey: { ...s.loadingByKey, [key]: true },
      visibleByKey: { ...s.visibleByKey, [key]: true },
      activeLineIndex: null,
    }));

    try {
      const res = await api.runOcrOnAsset(projectId, revisionSelector, relPath, force);
      set((s) => ({
        resultsByKey: { ...s.resultsByKey, [key]: res },
        visibleByKey: { ...s.visibleByKey, [key]: true },
        loadingByKey: { ...s.loadingByKey, [key]: false },
      }));
      if (showToast) {
        if (res.lines.length === 0) {
          showToast("info", "PP-OCRv5 识别完成：未检测到有效文字");
        } else {
          const speedHint = res.from_cache
            ? "缓存命中"
            : `${(res.duration_ms / 1000).toFixed(1)}s`;
          showToast(
            "success",
            `OCR 识别完成：共 ${res.lines.length} 处文字（${res.engine_key} · ${speedHint}），已叠层展示`,
          );
        }
      }
      return res;
    } catch (e) {
      set((s) => ({
        loadingByKey: { ...s.loadingByKey, [key]: false },
      }));
      showToast?.("error", `OCR 识别失败: ${String(e)}`);
      return null;
    }
  },
}));
