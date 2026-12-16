import React, { useEffect, useRef, useState } from "react";
import {
  Copy,
  Expand,
  FileCheck2,
  Grid3X3,
  Link2,
  RotateCcw,
  Unlink2,
  Wand2,
  X,
} from "lucide-react";
import { canvasBgClass, type CanvasBgMode } from "./assetBrowserUtils";
import {
  getOrCapturePixelBuffer,
  type NineSliceEdge,
  type NineSliceGuides,
  type NineSliceSymmetry,
} from "./SliceInspectFrame";

const NINE_SLICE_STORAGE_KEY = "artvault_nine_slice_presets_v1";
const MAX_STORED_ASSETS = 200;

export function clampNineSlice(
  guides: NineSliceGuides,
  width: number,
  height: number,
): NineSliceGuides {
  if (width <= 0 || height <= 0) {
    return {
      left: Math.max(0, Math.round(guides.left)),
      right: Math.max(0, Math.round(guides.right)),
      top: Math.max(0, Math.round(guides.top)),
      bottom: Math.max(0, Math.round(guides.bottom)),
    };
  }
  const left = Math.max(0, Math.min(Math.max(0, width - 1), Math.round(guides.left)));
  const right = Math.max(0, Math.min(Math.max(0, width - 1 - left), Math.round(guides.right)));
  const top = Math.max(0, Math.min(Math.max(0, height - 1), Math.round(guides.top)));
  const bottom = Math.max(0, Math.min(Math.max(0, height - 1 - top), Math.round(guides.bottom)));
  return { left, right, top, bottom };
}

export function applyNineSliceEdgeChange(
  prev: NineSliceGuides,
  edge: NineSliceEdge,
  rawVal: number,
  width: number,
  height: number,
  symmetry: NineSliceSymmetry,
): NineSliceGuides {
  const val = Math.max(0, Math.round(rawVal));
  const w = Math.max(2, width || 2048);
  const h = Math.max(2, height || 2048);

  if (symmetry === "all") {
    const cap = Math.max(0, Math.floor((Math.min(w, h) - 1) / 2));
    const v = Math.min(cap, val);
    return { left: v, right: v, top: v, bottom: v };
  }
  if (symmetry === "hv") {
    if (edge === "left" || edge === "right") {
      const cap = Math.max(0, Math.floor((w - 1) / 2));
      const v = Math.min(cap, val);
      return { ...prev, left: v, right: v };
    }
    const cap = Math.max(0, Math.floor((h - 1) / 2));
    const v = Math.min(cap, val);
    return { ...prev, top: v, bottom: v };
  }

  const next = { ...prev };
  if (edge === "left") next.left = Math.min(Math.max(0, w - 1 - prev.right), val);
  else if (edge === "right") next.right = Math.min(Math.max(0, w - 1 - prev.left), val);
  else if (edge === "top") next.top = Math.min(Math.max(0, h - 1 - prev.bottom), val);
  else next.bottom = Math.min(Math.max(0, h - 1 - prev.top), val);
  return next;
}

export function defaultNineSliceForSize(width?: number | null, height?: number | null): NineSliceGuides {
  if (!width || !height || width <= 0 || height <= 0) {
    return { left: 16, right: 16, top: 16, bottom: 16 };
  }
  const hBorder = Math.max(2, Math.min(48, Math.floor(width * 0.28)));
  const vBorder = Math.max(2, Math.min(48, Math.floor(height * 0.28)));
  return clampNineSlice({ left: hBorder, right: hBorder, top: vBorder, bottom: vBorder }, width, height);
}

/** Parse `[9-Slice Unity L=24 B=18 R=24 T=18]` (or `L:24 B:18 R:24 T:18`) from human_note if present. */
export function parseNineSliceFromNote(note?: string | null): NineSliceGuides | null {
  if (!note) return null;
  const m = note.match(
    /\[9-Slice[^\]]*L[=:](\d+)[^\d]+B[=:](\d+)[^\d]+R[=:](\d+)[^\d]+T[=:](\d+)[^\]]*\]/i,
  );
  if (!m) return null;
  return {
    left: Number(m[1]),
    bottom: Number(m[2]),
    right: Number(m[3]),
    top: Number(m[4]),
  };
}

export function formatUnityNineSliceTag(g: NineSliceGuides): string {
  return `[9-Slice Unity L=${g.left} B=${g.bottom} R=${g.right} T=${g.top}]`;
}

export function formatUnityNineSliceCopy(g: NineSliceGuides): string {
  return `L:${g.left}, B:${g.bottom}, R:${g.right}, T:${g.top}`;
}

export function mergeNineSliceIntoNote(existingNote: string, g: NineSliceGuides): string {
  const tag = formatUnityNineSliceTag(g);
  const re = /\[9-Slice[^\]]*\]/i;
  if (re.test(existingNote)) {
    return existingNote.replace(re, tag).trim();
  }
  const trimmed = existingNote.trim();
  return trimmed ? `${trimmed} ${tag}` : tag;
}

export function loadSavedNineSlice(assetKey: string): NineSliceGuides | null {
  try {
    const raw = localStorage.getItem(NINE_SLICE_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, NineSliceGuides>;
    const hit = map[assetKey];
    if (
      hit &&
      Number.isFinite(hit.left) &&
      Number.isFinite(hit.right) &&
      Number.isFinite(hit.top) &&
      Number.isFinite(hit.bottom)
    ) {
      return hit;
    }
  } catch {
    // ignore
  }
  return null;
}

export function saveNineSlicePreset(assetKey: string, guides: NineSliceGuides) {
  try {
    const raw = localStorage.getItem(NINE_SLICE_STORAGE_KEY);
    const map: Record<string, NineSliceGuides> = raw ? JSON.parse(raw) : {};
    delete map[assetKey];
    map[assetKey] = guides;
    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_ASSETS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_STORED_ASSETS)) {
        delete map[oldKey];
      }
    }
    localStorage.setItem(NINE_SLICE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

/**
 * Automatically detect optimal 9-slice borders by finding the widest contiguous uniform
 * horizontal & vertical bands around the sprite center (skipping outer transparent margins
 * and rounded/beveled corners).
 */
export function autoDetectNineSlice(
  img: HTMLImageElement,
  srcKey: string,
): { guides: NineSliceGuides; confident: boolean } | null {
  const buf = getOrCapturePixelBuffer(img, srcKey);
  if (!buf) return null;
  const { width: w, height: h, natW, natH, data } = buf;
  if (w < 6 || h < 6) {
    return { guides: defaultNineSliceForSize(natW, natH), confident: false };
  }

  // 1. Find non-transparent trim bounds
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

  // Helper: compare two columns across all rows in [minY..maxY]
  const colSimilar = (x1: number, x2: number): boolean => {
    let sumDiff = 0;
    let maxDiff = 0;
    const step = contentH > 256 ? Math.ceil(contentH / 256) : 1;
    let samples = 0;
    for (let y = minY; y <= maxY; y += step) {
      const i1 = (y * w + x1) * 4;
      const i2 = (y * w + x2) * 4;
      const d =
        Math.abs(data[i1] - data[i2]) +
        Math.abs(data[i1 + 1] - data[i2 + 1]) +
        Math.abs(data[i1 + 2] - data[i2 + 2]) +
        Math.abs(data[i1 + 3] - data[i2 + 3]);
      sumDiff += d;
      if (d > maxDiff) maxDiff = d;
      samples++;
    }
    const mean = sumDiff / Math.max(1, samples);
    return mean <= 10 && maxDiff <= 48;
  };

  // Helper: compare two rows across all columns in [minX..maxX]
  const rowSimilar = (y1: number, y2: number): boolean => {
    let sumDiff = 0;
    let maxDiff = 0;
    const step = contentW > 256 ? Math.ceil(contentW / 256) : 1;
    let samples = 0;
    for (let x = minX; x <= maxX; x += step) {
      const i1 = (y1 * w + x) * 4;
      const i2 = (y2 * w + x) * 4;
      const d =
        Math.abs(data[i1] - data[i2]) +
        Math.abs(data[i1 + 1] - data[i2 + 1]) +
        Math.abs(data[i1 + 2] - data[i2 + 2]) +
        Math.abs(data[i1 + 3] - data[i2 + 3]);
      sumDiff += d;
      if (d > maxDiff) maxDiff = d;
      samples++;
    }
    const mean = sumDiff / Math.max(1, samples);
    return mean <= 10 && maxDiff <= 48;
  };

  // 2. Find longest uniform run near horizontal center
  const findBestBand = (
    lo: number,
    hi: number,
    isSame: (a: number, b: number) => boolean,
  ): { start: number; end: number } | null => {
    const span = hi - lo + 1;
    const mid = (lo + hi) / 2;
    let bestStart = -1;
    let bestEnd = -1;
    let bestScore = -1;
    let curStart = lo;

    for (let i = lo + 1; i <= hi + 1; i++) {
      const cont = i <= hi && isSame(i - 1, i);
      if (!cont) {
        const runEnd = i - 1;
        const len = runEnd - curStart + 1;
        // Require at least 3px uniform stretch run and prefer bands containing/near the center
        if (len >= 3) {
          const runMid = (curStart + runEnd) / 2;
          const distFromCenter = Math.abs(runMid - mid) / Math.max(1, span);
          const containsCenter = curStart <= mid && runEnd >= mid;
          if (containsCenter || distFromCenter < 0.22) {
            const score = len * (containsCenter ? 1.5 : 1.0) - distFromCenter * span * 0.4;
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

    if (bestStart < 0 || bestEnd - bestStart + 1 >= span - 2) {
      return null;
    }
    return { start: bestStart, end: bestEnd };
  };

  const hBand = findBestBand(minX, maxX, colSimilar);
  const vBand = findBestBand(minY, maxY, rowSimilar);

  const fallbackPadX = Math.max(4, Math.round(contentW * 0.25));
  const fallbackPadY = Math.max(4, Math.round(contentH * 0.25));

  // Add 1px safety inset inside the detected uniform band so corner antialiasing never stretches
  const rawLeft = hBand ? Math.min(hBand.end - 1, hBand.start + 1) : minX + fallbackPadX;
  const rawRight = hBand ? Math.max(hBand.start + 1, hBand.end - 1) : maxX - fallbackPadX;
  const rawTop = vBand ? Math.min(vBand.end - 1, vBand.start + 1) : minY + fallbackPadY;
  const rawBottom = vBand ? Math.max(vBand.start + 1, vBand.end - 1) : maxY - fallbackPadY;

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

interface ScrubInputProps {
  label: string;
  title: string;
  value: number;
  onChange: (val: number) => void;
}

/** Figma/Unity-style scrubbable numeric pill: drag horizontally on the label OR type directly. */
const ScrubEdgeInput: React.FC<ScrubInputProps> = ({ label, title, value, onChange }) => {
  const startScrub = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startVal = value;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "ew-resize";

    const onMove = (ev: MouseEvent) => {
      const step = ev.shiftKey ? 5 : 1;
      const delta = Math.round((ev.clientX - startX) / 2) * step;
      onChange(Math.max(0, startVal + delta));
    };
    const onUp = () => {
      document.body.style.cursor = prevCursor;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      title={title}
      className="inline-flex items-center bg-bg-base border border-border-subtle focus-within:border-emerald-400/70 rounded-md overflow-hidden"
    >
      <span
        onMouseDown={startScrub}
        className="px-1.5 py-0.5 text-[10px] font-mono font-semibold text-emerald-400 bg-emerald-500/10 hover:bg-emerald-500/20 cursor-ew-resize select-none"
      >
        {label}
      </span>
      <input
        type="number"
        min={0}
        max={4096}
        value={value}
        onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0))}
        className="w-11 bg-transparent px-1 py-0.5 font-mono text-[11px] text-text-primary text-right focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
    </div>
  );
};

interface NineSliceControlBarProps {
  guides: NineSliceGuides;
  width: number;
  height: number;
  symmetry: NineSliceSymmetry;
  previewOpen: boolean;
  onSymmetryChange: (sym: NineSliceSymmetry) => void;
  onChange: (next: NineSliceGuides) => void;
  onAutoDetect?: () => void;
  onTogglePreview: () => void;
  onCopyUnity: () => void;
  onApplyToNote?: () => void;
  compact?: boolean;
}

export const NineSliceControlBar: React.FC<NineSliceControlBarProps> = ({
  guides,
  width,
  height,
  symmetry,
  previewOpen,
  onSymmetryChange,
  onChange,
  onAutoDetect,
  onTogglePreview,
  onCopyUnity,
  onApplyToNote,
  compact = false,
}) => {
  const handleEdge = (edge: NineSliceEdge, val: number) => {
    onChange(applyNineSliceEdgeChange(guides, edge, val, width, height, symmetry));
  };

  const cycleSymmetry = () => {
    const next: NineSliceSymmetry =
      symmetry === "hv" ? "all" : symmetry === "all" ? "free" : "hv";
    onSymmetryChange(next);
  };

  const symMeta: Record<NineSliceSymmetry, { label: string; tip: string; icon: React.ReactNode }> = {
    hv: {
      label: "对称",
      tip: "左右对称、上下对称（拖动任一边自动镜像对边，按住 Alt 可临时单边微调）",
      icon: <Link2 className="w-3 h-3" />,
    },
    all: {
      label: "四边等距",
      tip: "四边同步等值（适合正方形圆角底板）",
      icon: <Grid3X3 className="w-3 h-3" />,
    },
    free: {
      label: "四边独立",
      tip: "四边完全独立调节（按住 Shift 拖动可临时对称）",
      icon: <Unlink2 className="w-3 h-3" />,
    },
  };

  const centerW = width > 0 ? Math.max(0, width - guides.left - guides.right) : null;
  const centerH = height > 0 ? Math.max(0, height - guides.top - guides.bottom) : null;

  return (
    <div
      className={`px-3 py-1.5 border-b border-border-subtle bg-emerald-500/6 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[11px] ${
        compact ? "px-2.5" : ""
      }`}
    >
      {/* Symmetry toggle */}
      <button
        onClick={cycleSymmetry}
        title={symMeta[symmetry].tip}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] font-medium cursor-pointer transition ${
          symmetry !== "free"
            ? "bg-emerald-500/18 border-emerald-400/50 text-emerald-300"
            : "bg-bg-base border-border-subtle text-text-secondary hover:text-text-primary"
        }`}
      >
        {symMeta[symmetry].icon}
        {symMeta[symmetry].label}
      </button>

      {/* Unity order (L B R T) scrubbable inputs */}
      <div className="flex items-center gap-1 flex-wrap">
        <ScrubEdgeInput
          label="L"
          title="左边距 Left (px) — 左右拖划 L 标签可平滑调节"
          value={guides.left}
          onChange={(v) => handleEdge("left", v)}
        />
        <ScrubEdgeInput
          label="B"
          title="下边距 Bottom (px) — 左右拖划 B 标签可平滑调节"
          value={guides.bottom}
          onChange={(v) => handleEdge("bottom", v)}
        />
        <ScrubEdgeInput
          label="R"
          title="右边距 Right (px) — 左右拖划 R 标签可平滑调节"
          value={guides.right}
          onChange={(v) => handleEdge("right", v)}
        />
        <ScrubEdgeInput
          label="T"
          title="上边距 Top (px) — 左右拖划 T 标签可平滑调节"
          value={guides.top}
          onChange={(v) => handleEdge("top", v)}
        />
      </div>

      {!compact && centerW !== null && centerH !== null && (
        <span
          className="text-[10px] font-mono text-text-muted hidden xl:inline"
          title="中间可拉伸核心区域尺寸（直接拖拽画布绿线即可调整）"
        >
          中区 {centerW}×{centerH}
        </span>
      )}

      {/* Action buttons */}
      <div className="flex items-center gap-1 ml-auto flex-wrap">
        {onAutoDetect && (
          <button
            onClick={onAutoDetect}
            title="自动分析像素相似度，避开圆角与描边智能定位九宫格切线"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-[10.5px] font-medium cursor-pointer transition"
          >
            <Wand2 className="w-3 h-3" />
            智能识别
          </button>
        )}

        <button
          onClick={onTogglePreview}
          title="开启/关闭实时 9-Patch 拉伸变形验证浮窗"
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] font-medium cursor-pointer transition ${
            previewOpen
              ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-300"
              : "bg-bg-base border-border-subtle text-text-secondary hover:text-text-primary"
          }`}
        >
          <Expand className="w-3 h-3" />
          拉伸预览
        </button>

        <button
          onClick={onCopyUnity}
          title={`复制 Unity Sprite Border 格式（${formatUnityNineSliceCopy(guides)}）`}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary text-[10.5px] cursor-pointer transition"
        >
          <Copy className="w-3 h-3" />
          {compact ? "复制" : "复制 Unity"}
        </button>

        {onApplyToNote && (
          <button
            onClick={onApplyToNote}
            title={`将 ${formatUnityNineSliceTag(guides)} 写入审核备注，供 Unity Agent 同步时读取`}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/40 text-sky-300 text-[10.5px] font-medium cursor-pointer transition"
          >
            <FileCheck2 className="w-3 h-3" />
            写入备注
          </button>
        )}

        <button
          onClick={() => onChange({ left: 0, right: 0, top: 0, bottom: 0 })}
          title="清零四边边距"
          className="p-1 rounded-md text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer"
        >
          <RotateCcw className="w-3 h-3" />
        </button>
      </div>
    </div>
  );
};

interface NineSliceStretchPreviewProps {
  image: HTMLImageElement | null;
  guides: NineSliceGuides;
  canvasBg: CanvasBgMode;
  onClose: () => void;
}

/**
 * Floating real-time 9-patch renderer using Canvas 2D so artists/engineers can immediately verify
 * corner crispness and middle stretch smoothness as they drag the 4 guide lines.
 */
export const NineSliceStretchPreview: React.FC<NineSliceStretchPreviewProps> = ({
  image,
  guides,
  canvasBg,
  onClose,
}) => {
  const natW = image?.naturalWidth ?? 0;
  const natH = image?.naturalHeight ?? 0;

  const [targetW, setTargetW] = useState(220);
  const [targetH, setTargetH] = useState(84);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Pick a sensible initial stretched size whenever a new sprite loads
  useEffect(() => {
    if (!natW || !natH) return;
    const initW = Math.max(80, Math.min(340, Math.round(natW * 1.9)));
    const initH = Math.max(44, Math.min(200, Math.round(natH * 1.35)));
    setTargetW(initW);
    setTargetH(initH);
  }, [natW, natH, image?.src]);

  // Draw crisp 9-patch onto canvas whenever guides, image, or target size changes
  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs || !image || !image.complete || !natW || !natH) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const drawW = Math.max(16, Math.round(targetW));
    const drawH = Math.max(16, Math.round(targetH));
    cvs.width = Math.round(drawW * dpr);
    cvs.height = Math.round(drawH * dpr);
    const ctx = cvs.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, drawW, drawH);
    ctx.imageSmoothingEnabled = true;

    const g = clampNineSlice(guides, natW, natH);
    const sx0 = 0;
    const sx1 = g.left;
    const sx2 = natW - g.right;
    const sx3 = natW;

    const sy0 = 0;
    const sy1 = g.top;
    const sy2 = natH - g.bottom;
    const sy3 = natH;

    // Scale down borders proportionally only if target box is smaller than border sum
    const hSum = g.left + g.right;
    const vSum = g.top + g.bottom;
    const hBorderScale = hSum > drawW && hSum > 0 ? drawW / hSum : 1;
    const vBorderScale = vSum > drawH && vSum > 0 ? drawH / vSum : 1;

    const dl = g.left * hBorderScale;
    const dr = g.right * hBorderScale;
    const dt = g.top * vBorderScale;
    const db = g.bottom * vBorderScale;

    const dx = [0, dl, drawW - dr, drawW];
    const dy = [0, dt, drawH - db, drawH];
    const sx = [sx0, sx1, sx2, sx3];
    const sy = [sy0, sy1, sy2, sy3];

    for (let row = 0; row < 3; row++) {
      const sh = sy[row + 1] - sy[row];
      const dh = dy[row + 1] - dy[row];
      if (sh <= 0 || dh <= 0) continue;
      for (let col = 0; col < 3; col++) {
        const sw = sx[col + 1] - sx[col];
        const dw = dx[col + 1] - dx[col];
        if (sw <= 0 || dw <= 0) continue;
        ctx.drawImage(image, sx[col], sy[row], sw, sh, dx[col], dy[row], dw, dh);
      }
    }
  }, [image, natW, natH, guides, targetW, targetH]);

  if (!image || !natW || !natH) return null;

  const startResizeTarget = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = targetW;
    const startH = targetH;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "nwse-resize";

    const onMove = (ev: MouseEvent) => {
      setTargetW(Math.max(32, Math.min(440, Math.round(startW + (ev.clientX - startX)))));
      setTargetH(Math.max(24, Math.min(280, Math.round(startH + (ev.clientY - startY)))));
    };
    const onUp = () => {
      document.body.style.cursor = prevCursor;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      className="absolute top-2.5 right-2.5 z-30 rounded-xl bg-[#131722]/95 border border-emerald-400/40 shadow-2xl backdrop-blur-md p-2.5 select-none max-w-[calc(100%-20px)]"
    >
      <div className="flex items-center justify-between gap-2 mb-2 text-[10.5px]">
        <div className="flex items-center gap-1.5 text-emerald-300 font-medium">
          <Expand className="w-3 h-3" />
          <span>9-Patch 实时拉伸预览</span>
          <span className="font-mono text-white/65">
            {targetW}×{targetH}
          </span>
        </div>
        <button
          onClick={onClose}
          title="隐藏拉伸预览浮窗"
          className="p-0.5 rounded hover:bg-white/10 text-white/65 hover:text-white cursor-pointer"
        >
          <X className="w-3 h-3" />
        </button>
      </div>

      {/* Preset target aspect buttons */}
      <div className="flex items-center gap-1 mb-2 text-[10px]">
        {[
          ["原尺寸", natW, natH],
          ["宽按钮", Math.min(360, Math.max(140, Math.round(natW * 2.2))), Math.min(120, Math.max(40, natH))],
          ["高列表", Math.min(220, Math.max(80, natW)), Math.min(220, Math.max(100, Math.round(natH * 2.1)))],
          ["大弹窗", Math.min(380, Math.max(180, Math.round(natW * 2))), Math.min(220, Math.max(120, Math.round(natH * 2)))],
        ].map(([lbl, pw, ph]) => (
          <button
            key={lbl as string}
            onClick={() => {
              setTargetW(pw as number);
              setTargetH(ph as number);
            }}
            className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-emerald-500/25 text-white/80 hover:text-emerald-200 border border-white/10 cursor-pointer transition"
          >
            {lbl as string}
          </button>
        ))}
      </div>

      {/* Live resizable 9-patch preview box */}
      <div
        className={`relative inline-flex items-center justify-center rounded-lg border border-white/15 p-2 ${canvasBgClass(
          canvasBg,
        )}`}
      >
        <canvas
          ref={canvasRef}
          style={{ width: `${targetW}px`, height: `${targetH}px` }}
          className="block"
        />
        <div
          onMouseDown={startResizeTarget}
          title="拖拽右下角自由拉伸预览尺寸"
          className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize flex items-end justify-end p-0.5 text-emerald-300/90 hover:text-emerald-200"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
            <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </div>
      </div>

      <div className="mt-1.5 text-[9.5px] text-white/50 flex items-center justify-between gap-2">
        <span>拖动主画布绿线实时看效果</span>
        <span>右下角可自由拉大</span>
      </div>
    </div>
  );
};
