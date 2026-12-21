import type { AssetEntry } from "@vexel/sdk";
import type { OcrImageResult, OcrModelVariant, OcrStatus } from "./types";

export type NineSliceEdge = "left" | "right" | "top" | "bottom";
export type NineSliceSymmetry = "hv" | "all" | "free";

export interface NineSliceGuides {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CanvasAnnotation {
  id: string;
  seqNo: number;
  kind: "pin" | "rect" | "arrow";
  x: number;
  y: number;
  w: number;
  h: number;
  x2?: number;
  y2?: number;
  comment: string;
  resolved: boolean;
  createdMs: number;
}

export function assetKeyOf(asset: AssetEntry): string {
  return `${asset.assetRef.workspaceId}:${asset.assetRef.relPath}`;
}

export function defaultNineSliceForSize(w: number, h: number): NineSliceGuides {
  const gx = Math.max(4, Math.round((w || 128) * 0.25));
  const gy = Math.max(4, Math.round((h || 128) * 0.25));
  return clampNineSlice({ left: gx, right: gx, top: gy, bottom: gy }, w, h);
}

export function clampNineSlice(g: NineSliceGuides, w: number, h: number): NineSliceGuides {
  const maxW = w > 1 ? w - 1 : 4096;
  const maxH = h > 1 ? h - 1 : 4096;
  const left = Math.max(0, Math.min(maxW, Math.round(g.left)));
  const right = Math.max(0, Math.min(Math.max(0, maxW - left), Math.round(g.right)));
  const top = Math.max(0, Math.min(maxH, Math.round(g.top)));
  const bottom = Math.max(0, Math.min(Math.max(0, maxH - top), Math.round(g.bottom)));
  return { left, right, top, bottom };
}

export function applyNineSliceEdgeChange(
  prev: NineSliceGuides,
  edge: NineSliceEdge,
  rawVal: number,
  w: number,
  h: number,
  symmetry: NineSliceSymmetry,
): NineSliceGuides {
  const v = Math.max(0, Math.round(rawVal));
  if (symmetry === "all") {
    const cap = Math.max(0, Math.floor(Math.min(w || 4096, h || 4096) / 2) - 1);
    const nv = Math.min(v, cap);
    return clampNineSlice({ left: nv, right: nv, top: nv, bottom: nv }, w, h);
  }
  if (symmetry === "hv") {
    if (edge === "left" || edge === "right") {
      const cap = w > 1 ? Math.floor((w - 1) / 2) : 4096;
      const nv = Math.min(v, cap);
      return clampNineSlice({ ...prev, left: nv, right: nv }, w, h);
    }
    const cap = h > 1 ? Math.floor((h - 1) / 2) : 4096;
    const nv = Math.min(v, cap);
    return clampNineSlice({ ...prev, top: nv, bottom: nv }, w, h);
  }
  return clampNineSlice({ ...prev, [edge]: v }, w, h);
}

export function formatUnityNineSlice(g: NineSliceGuides): string {
  return `[9-Slice Unity L=${g.left} B=${g.bottom} R=${g.right} T=${g.top}]`;
}

/** Auto-detects optimal 9-slice guides by finding the widest contiguous uniform bands near center. */
export function autoDetectNineSliceFromImage(
  img: HTMLImageElement,
): { guides: NineSliceGuides; confident: boolean } | null {
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) return null;

  const maxSample = 512;
  const scale = Math.max(natW, natH) > maxSample ? maxSample / Math.max(natW, natH) : 1;
  const w = Math.max(1, Math.round(natW * scale));
  const h = Math.max(1, Math.round(natH * scale));

  const cvs = document.createElement("canvas");
  cvs.width = w;
  cvs.height = h;
  const c = cvs.getContext("2d", { willReadFrequently: true });
  if (!c) return null;
  c.drawImage(img, 0, 0, w, h);
  let data: Uint8ClampedArray;
  try {
    data = c.getImageData(0, 0, w, h).data;
  } catch {
    return null;
  }

  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (data[rowOff + x * 4 + 3] > 2) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX <= minX + 2 || maxY <= minY + 2) {
    return { guides: defaultNineSliceForSize(natW, natH), confident: false };
  }

  const contentW = maxX - minX + 1;
  const contentH = maxY - minY + 1;
  const scaleX = natW / w;
  const scaleY = natH / h;

  const colSimilar = (x1: number, x2: number): boolean => {
    let sum = 0;
    let maxD = 0;
    let count = 0;
    const step = contentH > 256 ? Math.ceil(contentH / 256) : 1;
    for (let y = minY; y <= maxY; y += step) {
      const i1 = (y * w + x1) * 4;
      const i2 = (y * w + x2) * 4;
      const d =
        Math.abs(data[i1] - data[i2]) +
        Math.abs(data[i1 + 1] - data[i2 + 1]) +
        Math.abs(data[i1 + 2] - data[i2 + 2]) +
        Math.abs(data[i1 + 3] - data[i2 + 3]);
      sum += d;
      if (d > maxD) maxD = d;
      count++;
    }
    return sum / Math.max(1, count) <= 10 && maxD <= 48;
  };

  const rowSimilar = (y1: number, y2: number): boolean => {
    let sum = 0;
    let maxD = 0;
    let count = 0;
    const step = contentW > 256 ? Math.ceil(contentW / 256) : 1;
    for (let x = minX; x <= maxX; x += step) {
      const i1 = (y1 * w + x) * 4;
      const i2 = (y2 * w + x) * 4;
      const d =
        Math.abs(data[i1] - data[i2]) +
        Math.abs(data[i1 + 1] - data[i2 + 1]) +
        Math.abs(data[i1 + 2] - data[i2 + 2]) +
        Math.abs(data[i1 + 3] - data[i2 + 3]);
      sum += d;
      if (d > maxD) maxD = d;
      count++;
    }
    return sum / Math.max(1, count) <= 10 && maxD <= 48;
  };

  const findBestBand = (lo: number, hi: number, same: (a: number, b: number) => boolean) => {
    const span = hi - lo + 1;
    const mid = (lo + hi) / 2;
    let bestStart = -1;
    let bestEnd = -1;
    let bestScore = -1;
    let curStart = lo;

    for (let i = lo + 1; i <= hi + 1; i++) {
      const cont = i <= hi && same(i - 1, i);
      if (!cont) {
        const runEnd = i - 1;
        const len = runEnd - curStart + 1;
        if (len >= 3) {
          const runMid = (curStart + runEnd) / 2;
          const dist = Math.abs(runMid - mid) / Math.max(1, span);
          const containsCenter = curStart <= mid && runEnd >= mid;
          if (containsCenter || dist < 0.22) {
            const score = len * (containsCenter ? 1.5 : 1.0) - dist * span * 0.4;
            if (score > bestScore) {
              bestScore = score;
              bestStart = curStart;
              bestEnd = runEnd;
            }
          }
        }
        curStart = i;
      }
    }
    if (bestStart < 0 || bestEnd - bestStart + 1 >= span - 2) return null;
    return { start: bestStart, end: bestEnd };
  };

  const hBand = findBestBand(minX, maxX, colSimilar);
  const vBand = findBestBand(minY, maxY, rowSimilar);
  const padX = Math.max(4, Math.round(contentW * 0.25));
  const padY = Math.max(4, Math.round(contentH * 0.25));

  const rawLeft = hBand ? Math.min(hBand.end - 1, hBand.start + 1) : minX + padX;
  const rawRight = hBand ? Math.max(hBand.start + 1, hBand.end - 1) : maxX - padX;
  const rawTop = vBand ? Math.min(vBand.end - 1, vBand.start + 1) : minY + padY;
  const rawBottom = vBand ? Math.max(vBand.start + 1, vBand.end - 1) : maxY - padY;

  const guides = clampNineSlice(
    {
      left: Math.round(rawLeft * scaleX),
      right: Math.round((w - 1 - rawRight) * scaleX),
      top: Math.round(rawTop * scaleY),
      bottom: Math.round((h - 1 - rawBottom) * scaleY),
    },
    natW,
    natH,
  );
  return { guides, confident: Boolean(hBand || vBand) };
}

/** Renders original image + numbered annotations + crisp Vexel footer legend into a PNG Blob. */
export async function composeAnnotatedPngBlob(
  img: HTMLImageElement,
  relPath: string,
  annotations: CanvasAnnotation[],
): Promise<Blob> {
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) throw new Error("图片尚未加载完成");

  const maxSide = 1600;
  let drawW = natW;
  let drawH = natH;
  if (Math.max(drawW, drawH) > maxSide) {
    const s = maxSide / Math.max(drawW, drawH);
    drawW = Math.round(drawW * s);
    drawH = Math.round(drawH * s);
  }
  const pad = 28;
  const stageW = Math.max(560, drawW + pad * 2);
  const stageH = Math.max(220, drawH + pad * 2);
  const imgLeft = Math.round((stageW - drawW) / 2);
  const imgTop = Math.round((stageH - drawH) / 2);

  const lines = annotations.map(
    (a) => `#${a.seqNo}${a.resolved ? " [已修]" : ""}  ${a.comment || "(未填说明)"}`,
  );
  const headerH = 38;
  const legendLineH = 24;
  const footerH = lines.length > 0 ? 24 + lines.length * legendLineH : 16;

  const cvs = document.createElement("canvas");
  cvs.width = stageW;
  cvs.height = headerH + stageH + footerH;
  const c = cvs.getContext("2d");
  if (!c) throw new Error("Canvas 初始化失败");

  // Header
  c.fillStyle = "#0f1011";
  c.fillRect(0, 0, stageW, headerH);
  c.fillStyle = "#ff4d8d";
  c.fillRect(0, 0, 5, headerH);
  c.fillStyle = "#f7f8f8";
  c.font = '600 13px "Segoe UI Variable Text", "Microsoft YaHei UI", sans-serif';
  c.fillText(`Vexel 返修标注 · ${relPath}  (${natW}×${natH})`, 16, 24);

  // Stage + checkerboard
  c.fillStyle = "#131416";
  c.fillRect(0, headerH, stageW, stageH);
  c.save();
  c.beginPath();
  c.rect(imgLeft, headerH + imgTop, drawW, drawH);
  c.clip();
  const tile = 12;
  for (let y = 0; y < drawH; y += tile) {
    for (let x = 0; x < drawW; x += tile) {
      c.fillStyle = ((x / tile + y / tile) & 1) === 0 ? "#1e1f22" : "#26282c";
      c.fillRect(imgLeft + x, headerH + imgTop + y, tile, tile);
    }
  }
  c.imageSmoothingEnabled = drawW <= natW * 2;
  c.drawImage(img, imgLeft, headerH + imgTop, drawW, drawH);
  c.restore();

  c.strokeStyle = "rgba(13,153,255,0.65)";
  c.lineWidth = 1;
  c.strokeRect(imgLeft + 0.5, headerH + imgTop + 0.5, drawW - 1, drawH - 1);

  const drawBadge = (x: number, y: number, seq: number, color: string) => {
    c.beginPath();
    c.arc(x, y, 11, 0, Math.PI * 2);
    c.fillStyle = color;
    c.fill();
    c.strokeStyle = "#ffffff";
    c.lineWidth = 2;
    c.stroke();
    c.fillStyle = "#ffffff";
    c.font = '700 11px "Cascadia Mono", monospace';
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(String(seq), x, y + 0.5);
  };

  for (const a of annotations) {
    const color = a.resolved ? "#10b981" : "#f43f5e";
    if (a.kind === "rect" && a.w > 0.005 && a.h > 0.005) {
      const rx = imgLeft + a.x * drawW;
      const ry = headerH + imgTop + a.y * drawH;
      const rw = a.w * drawW;
      const rh = a.h * drawH;
      c.fillStyle = a.resolved ? "rgba(16,185,129,0.14)" : "rgba(244,63,94,0.16)";
      c.fillRect(rx, ry, rw, rh);
      c.strokeStyle = color;
      c.lineWidth = 2.5;
      c.strokeRect(rx, ry, rw, rh);
      drawBadge(rx, ry, a.seqNo, color);
    } else if (a.kind === "arrow" && a.x2 != null && a.y2 != null) {
      const x1 = imgLeft + a.x * drawW;
      const y1 = headerH + imgTop + a.y * drawH;
      const x2 = imgLeft + a.x2 * drawW;
      const y2 = headerH + imgTop + a.y2 * drawH;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      c.strokeStyle = color;
      c.lineWidth = 3;
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(x2, y2);
      c.stroke();
      c.fillStyle = color;
      c.beginPath();
      c.moveTo(x2, y2);
      c.lineTo(x2 - 12 * Math.cos(angle - 0.45), y2 - 12 * Math.sin(angle - 0.45));
      c.lineTo(x2 - 12 * Math.cos(angle + 0.45), y2 - 12 * Math.sin(angle + 0.45));
      c.closePath();
      c.fill();
      drawBadge(x1, y1, a.seqNo, color);
    } else {
      drawBadge(imgLeft + a.x * drawW, headerH + imgTop + a.y * drawH, a.seqNo, color);
    }
  }

  // Footer legend
  c.textAlign = "left";
  c.textBaseline = "alphabetic";
  c.fillStyle = "#f7f8f8";
  c.fillRect(0, headerH + stageH, stageW, footerH);
  c.fillStyle = "#181a1f";
  c.font = '500 13px "Segoe UI Variable Text", "Microsoft YaHei UI", sans-serif';
  lines.forEach((line, idx) => {
    c.fillText(line, 16, headerH + stageH + 24 + idx * legendLineH);
  });

  const blob = await new Promise<Blob | null>((resolve) => cvs.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("生成标注图 PNG 失败");
  return blob;
}

// ---------------------------------------------------------------------------
// Minimal Internal Reactive Store (shared between Canvas Overlays & Inspector Panels)
// ---------------------------------------------------------------------------

export interface CanvasToolsSnapshot {
  activeImageEl: HTMLImageElement | null;
  activeImageKey: string | null;
  nineSliceMap: Record<string, NineSliceGuides>;
  nineSliceSymmetry: NineSliceSymmetry;
  nineSlicePreviewOpen: boolean;
  annotationsMap: Record<string, CanvasAnnotation[]>;
  annotationDrawMode: "pin-rect" | "arrow";
  ocrStatus: OcrStatus | null;
  ocrVariant: OcrModelVariant;
  ocrResultsMap: Record<string, OcrImageResult>;
  ocrSelectedIdx: number | null;
  ocrRunning: boolean;
  ocrDownloading: boolean;
  ocrError: string | null;
}

const listeners = new Set<() => void>();

let state: CanvasToolsSnapshot = {
  activeImageEl: null,
  activeImageKey: null,
  nineSliceMap: {},
  nineSliceSymmetry: "hv",
  nineSlicePreviewOpen: false,
  annotationsMap: {},
  annotationDrawMode: "pin-rect",
  ocrStatus: null,
  ocrVariant: "mobile",
  ocrResultsMap: {},
  ocrSelectedIdx: null,
  ocrRunning: false,
  ocrDownloading: false,
  ocrError: null,
};

function emit() {
  listeners.forEach((fn) => fn());
}

export const canvasToolsStore = {
  get: () => state,
  subscribe: (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  patch: (partial: Partial<CanvasToolsSnapshot>) => {
    state = { ...state, ...partial };
    emit();
  },
  setNineSlice: (key: string, guides: NineSliceGuides) => {
    state = { ...state, nineSliceMap: { ...state.nineSliceMap, [key]: guides } };
    emit();
  },
  setAnnotations: (key: string, items: CanvasAnnotation[]) => {
    state = { ...state, annotationsMap: { ...state.annotationsMap, [key]: items } };
    emit();
  },
  setOcrResult: (key: string, res: OcrImageResult) => {
    state = {
      ...state,
      ocrResultsMap: { ...state.ocrResultsMap, [key]: res },
      ocrSelectedIdx: null,
    };
    emit();
  },
};
