import React, { useEffect, useState } from "react";
import { canvasBgClass, type CanvasBgMode } from "./assetBrowserUtils";

export interface AlphaBounds {
  width: number;
  height: number;
  empty: boolean;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  contentW: number;
  contentH: number;
  padTop: number;
  padBottom: number;
  padLeft: number;
  padRight: number;
  hasTransparency: boolean;
}

const MAX_BOUNDS_CACHE = 64;
const boundsCache = new Map<string, AlphaBounds>();

function cacheBounds(key: string, val: AlphaBounds) {
  if (boundsCache.has(key)) boundsCache.delete(key);
  boundsCache.set(key, val);
  if (boundsCache.size > MAX_BOUNDS_CACHE) {
    const oldest = boundsCache.keys().next().value;
    if (oldest !== undefined) boundsCache.delete(oldest);
  }
}

export function getCachedAlphaBounds(srcKey: string): AlphaBounds | null {
  return boundsCache.get(srcKey) ?? null;
}

/**
 * Measure exact non-transparent bounding box (Trim Box) & 4-side padding from a loaded HTMLImageElement.
 * Immediately frees the transient offscreen canvas to avoid retaining GPU/RAM buffers.
 */
export function measureAlphaBounds(
  img: HTMLImageElement,
  srcKey: string,
): AlphaBounds | null {
  const cached = boundsCache.get(srcKey);
  if (cached) return cached;

  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) return null;

  // Cap scan resolution at 2048px per side for ultra-large textures while keeping small/normal UI slices 1:1 exact
  const maxDim = Math.max(natW, natH);
  const scale = maxDim > 2048 ? 2048 / maxDim : 1;
  const scanW = Math.max(1, Math.round(natW * scale));
  const scanH = Math.max(1, Math.round(natH * scale));

  const canvas = document.createElement("canvas");
  canvas.width = scanW;
  canvas.height = scanH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return null;
  }

  try {
    ctx.clearRect(0, 0, scanW, scanH);
    ctx.drawImage(img, 0, 0, scanW, scanH);
    const data = ctx.getImageData(0, 0, scanW, scanH).data;

    let minX = scanW;
    let minY = scanH;
    let maxX = -1;
    let maxY = -1;
    let hasTransparency = false;

    for (let y = 0; y < scanH; y++) {
      const rowOffset = y * scanW * 4;
      for (let x = 0; x < scanW; x++) {
        const a = data[rowOffset + x * 4 + 3];
        if (a < 255) hasTransparency = true;
        if (a > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    let result: AlphaBounds;
    if (maxX < minX || maxY < minY) {
      result = {
        width: natW,
        height: natH,
        empty: true,
        minX: 0,
        minY: 0,
        maxX: 0,
        maxY: 0,
        contentW: 0,
        contentH: 0,
        padTop: natH,
        padBottom: 0,
        padLeft: natW,
        padRight: 0,
        hasTransparency: true,
      };
    } else {
      const rMinX = scale === 1 ? minX : Math.min(natW - 1, Math.floor(minX / scale));
      const rMinY = scale === 1 ? minY : Math.min(natH - 1, Math.floor(minY / scale));
      const rMaxX = scale === 1 ? maxX : Math.min(natW - 1, Math.ceil((maxX + 1) / scale) - 1);
      const rMaxY = scale === 1 ? maxY : Math.min(natH - 1, Math.ceil((maxY + 1) / scale) - 1);
      const contentW = Math.max(1, rMaxX - rMinX + 1);
      const contentH = Math.max(1, rMaxY - rMinY + 1);
      result = {
        width: natW,
        height: natH,
        empty: false,
        minX: rMinX,
        minY: rMinY,
        maxX: rMaxX,
        maxY: rMaxY,
        contentW,
        contentH,
        padTop: rMinY,
        padBottom: Math.max(0, natH - 1 - rMaxY),
        padLeft: rMinX,
        padRight: Math.max(0, natW - 1 - rMaxX),
        hasTransparency,
      };
    }

    cacheBounds(srcKey, result);
    return result;
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function useMeasuredStage(): {
  ref: (node: HTMLDivElement | null) => void;
  width: number;
  height: number;
} {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const observerRef = React.useRef<ResizeObserver | null>(null);

  const ref = React.useCallback((node: HTMLDivElement | null) => {
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }
    if (!node) return;
    const update = () => {
      setSize((prev) =>
        prev.width === node.clientWidth && prev.height === node.clientHeight
          ? prev
          : { width: node.clientWidth, height: node.clientHeight },
      );
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(node);
    observerRef.current = ro;
  }, []);

  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
    };
  }, []);

  return { ref, width: size.width, height: size.height };
}

/**
 * Compute exact CSS box dimensions of an image inside a viewport stage so the slice frame
 * hugs the real pixel canvas 1:1 (small icons stay crisp 1:1; large textures fit proportionally).
 */
export function computeFittedSliceBox(
  stageW: number,
  stageH: number,
  natW: number,
  natH: number,
  paddingPx = 28,
): { width: number; height: number; fitScale: number } | null {
  if (natW <= 0 || natH <= 0 || stageW <= 0 || stageH <= 0) return null;
  const availW = Math.max(24, stageW - paddingPx * 2);
  const availH = Math.max(24, stageH - paddingPx * 2);
  const fitScale = Math.min(1, availW / natW, availH / natH);
  return {
    width: Math.max(1, Math.round(natW * fitScale)),
    height: Math.max(1, Math.round(natH * fitScale)),
    fitScale,
  };
}

const TRIM_PREF_KEY = "artvault_slice_show_trim";
const CROSSHAIR_PREF_KEY = "artvault_slice_show_crosshair";

export function loadBoolPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === "1") return true;
    if (v === "0") return false;
  } catch {
    // ignore
  }
  return fallback;
}

export function saveBoolPref(key: string, val: boolean) {
  try {
    localStorage.setItem(key, val ? "1" : "0");
  } catch {
    // ignore
  }
}

export const SLICE_PREF_KEYS = {
  trim: TRIM_PREF_KEY,
  crosshair: CROSSHAIR_PREF_KEY,
};

interface SliceCanvasBoxProps {
  src: string;
  alt: string;
  canvasBg: CanvasBgMode;
  stageWidth: number;
  stageHeight: number;
  knownWidth?: number | null;
  knownHeight?: number | null;
  zoom: number;
  pan: { x: number; y: number };
  pixelated?: boolean;
  showTrimBox?: boolean;
  showCrosshair?: boolean;
  opacity?: number;
  paddingPx?: number;
  onBoundsReady?: (bounds: AlphaBounds | null) => void;
  onNaturalSize?: (w: number, h: number) => void;
  className?: string;
}

export const SliceCanvasBox: React.FC<SliceCanvasBoxProps> = ({
  src,
  alt,
  canvasBg,
  stageWidth,
  stageHeight,
  knownWidth,
  knownHeight,
  zoom,
  pan,
  pixelated = false,
  showTrimBox = true,
  showCrosshair = false,
  opacity = 1,
  paddingPx = 28,
  onBoundsReady,
  onNaturalSize,
  className = "",
}) => {
  const [natSize, setNatSize] = useState<{ w: number; h: number }>({
    w: knownWidth ?? 0,
    h: knownHeight ?? 0,
  });
  const [bounds, setBounds] = useState<AlphaBounds | null>(() => getCachedAlphaBounds(src));

  useEffect(() => {
    setNatSize({ w: knownWidth ?? 0, h: knownHeight ?? 0 });
    const cached = getCachedAlphaBounds(src);
    setBounds(cached);
    onBoundsReady?.(cached);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, knownWidth, knownHeight]);

  const effectiveW = natSize.w || knownWidth || 0;
  const effectiveH = natSize.h || knownHeight || 0;
  const fitted = computeFittedSliceBox(stageWidth, stageHeight, effectiveW, effectiveH, paddingPx);

  const handleLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w > 0 && h > 0) {
      setNatSize({ w, h });
      onNaturalSize?.(w, h);
    }
    const measured = measureAlphaBounds(img, src);
    setBounds(measured);
    onBoundsReady?.(measured);
  };

  const hasTrim =
    showTrimBox &&
    bounds &&
    !bounds.empty &&
    effectiveW > 0 &&
    effectiveH > 0 &&
    (bounds.padTop > 0 || bounds.padBottom > 0 || bounds.padLeft > 0 || bounds.padRight > 0);

  return (
    <div
      style={{
        width: fitted ? `${fitted.width}px` : undefined,
        height: fitted ? `${fitted.height}px` : undefined,
        transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
        opacity,
      }}
      className={`relative shrink-0 transition-transform duration-75 ${canvasBgClass(
        canvasBg,
      )} ring-1 ring-indigo-400/80 shadow-[0_0_0_1px_rgba(0,0,0,0.75),0_10px_28px_rgba(0,0,0,0.55)] ${
        fitted ? "" : "max-w-full max-h-full inline-flex"
      } ${className}`}
    >
      <img
        src={src}
        alt={alt}
        crossOrigin="anonymous"
        draggable={false}
        onLoad={handleLoad}
        style={{
          imageRendering: pixelated ? "pixelated" : "auto",
        }}
        className={
          fitted
            ? "w-full h-full block select-none pointer-events-none"
            : "max-w-full max-h-full object-contain block select-none pointer-events-none"
        }
      />

      {/* Center Crosshair */}
      {showCrosshair && effectiveW > 0 && effectiveH > 0 && (
        <div className="absolute inset-0 pointer-events-none overflow-hidden">
          <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 border-t border-dashed border-sky-400/75 shadow-[0_0_2px_rgba(0,0,0,0.9)]" />
          <div className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 border-l border-dashed border-sky-400/75 shadow-[0_0_2px_rgba(0,0,0,0.9)]" />
          <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-1.5 h-1.5 rounded-full bg-sky-400 ring-1 ring-black/70" />
        </div>
      )}

      {/* Non-transparent Content Trim Box */}
      {hasTrim && bounds && (
        <div
          style={{
            left: `${(bounds.minX / bounds.width) * 100}%`,
            top: `${(bounds.minY / bounds.height) * 100}%`,
            width: `${(bounds.contentW / bounds.width) * 100}%`,
            height: `${(bounds.contentH / bounds.height) * 100}%`,
          }}
          className="absolute pointer-events-none border border-dashed border-amber-400/95 shadow-[0_0_0_1px_rgba(0,0,0,0.55)]"
        />
      )}
    </div>
  );
};

interface SliceMetricsHudProps {
  width?: number | null;
  height?: number | null;
  bounds: AlphaBounds | null;
  showTrimBox: boolean;
}

export const SliceMetricsHud: React.FC<SliceMetricsHudProps> = ({
  width,
  height,
  bounds,
  showTrimBox,
}) => {
  const w = bounds?.width || width || 0;
  const h = bounds?.height || height || 0;
  if (!w || !h) return null;

  let offsetNode: React.ReactNode = null;
  if (showTrimBox && bounds && !bounds.empty) {
    const diffX = bounds.padLeft - bounds.padRight;
    const diffY = bounds.padTop - bounds.padBottom;
    const isCentered = Math.abs(diffX) <= 1 && Math.abs(diffY) <= 1;
    if (bounds.padTop === 0 && bounds.padBottom === 0 && bounds.padLeft === 0 && bounds.padRight === 0) {
      offsetNode = <span className="text-emerald-400">满画布无留白</span>;
    } else if (isCentered) {
      offsetNode = <span className="text-emerald-400">居中</span>;
    } else {
      const dx = Number((diffX / 2).toFixed(1));
      const dy = Number((diffY / 2).toFixed(1));
      offsetNode = (
        <span className="text-amber-300" title="实体中心相对切图中心的像素偏移（+向右/下，-向左/上）">
          偏移 X{dx >= 0 ? `+${dx}` : dx} Y{dy >= 0 ? `+${dy}` : dy}
        </span>
      );
    }
  }

  return (
    <div className="absolute bottom-2 left-2 right-2 z-10 pointer-events-none flex flex-wrap items-center gap-1.5">
      <div className="px-2 py-0.5 rounded-md bg-black/75 border border-white/12 backdrop-blur-sm text-[10px] font-mono text-white/90 flex flex-wrap items-center gap-x-2 gap-y-0.5 shadow-lg">
        <span className="text-indigo-300 font-semibold">画布 {w}×{h}</span>
        {showTrimBox && bounds && (
          bounds.empty ? (
            <span className="text-amber-300">全透明</span>
          ) : (
            <>
              <span className="text-amber-300">
                实体 {bounds.contentW}×{bounds.contentH}
              </span>
              {(bounds.padTop > 0 || bounds.padBottom > 0 || bounds.padLeft > 0 || bounds.padRight > 0) && (
                <span className="text-white/75">
                  留白 ↑{bounds.padTop} ↓{bounds.padBottom} ←{bounds.padLeft} →{bounds.padRight}
                </span>
              )}
              {offsetNode}
            </>
          )
        )}
      </div>
    </div>
  );
};
