import React, { useEffect, useState } from "react";
import { canvasBgClass, type CanvasBgMode } from "./assetBrowserUtils";

export type SliceAnchorAlign = "center" | "top-left" | "bottom-center";

export type ChannelViewMode = "rgba" | "r" | "g" | "b" | "alpha";
export type TilePreviewMode = 1 | 2 | 3;

export type NineSliceSymmetry = "hv" | "all" | "free";

export interface NineSliceGuides {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type NineSliceEdge = keyof NineSliceGuides;

export interface PixelSample {
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  a: number;
  hex: string;
}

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
  /** Number of faint ghost pixels with 1 <= alpha <= 15 (often accidental Photoshop edge bleed) */
  faintNoisePixels: number;
}

const MAX_BOUNDS_CACHE = 64;
const boundsCache = new Map<string, AlphaBounds>();

const MAX_ALPHA_MAP_CACHE = 24;
const alphaMapCache = new Map<string, string>();

const MAX_PIXEL_BUF_CACHE = 8;
const pixelBufCache = new Map<
  string,
  { width: number; height: number; natW: number; natH: number; data: Uint8ClampedArray }
>();

function cacheLru<V>(map: Map<string, V>, max: number, key: string, val: V) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function getCachedAlphaBounds(srcKey: string): AlphaBounds | null {
  return boundsCache.get(srcKey) ?? null;
}

/**
 * Compute new pan offset so zooming from `prevZoom` to `nextZoom` keeps the pixel
 * directly under `(clientX, clientY)` stationary inside `stageRect`.
 */
export function zoomAroundCursor(
  prevZoom: number,
  nextZoom: number,
  prevPan: { x: number; y: number },
  clientX: number,
  clientY: number,
  stageRect: DOMRect,
): { x: number; y: number } {
  if (prevZoom <= 0 || nextZoom === prevZoom) return prevPan;
  const dx = clientX - (stageRect.left + stageRect.width / 2);
  const dy = clientY - (stageRect.top + stageRect.height / 2);
  const ratio = nextZoom / prevZoom;
  return {
    x: Number((dx - (dx - prevPan.x) * ratio).toFixed(1)),
    y: Number((dy - (dy - prevPan.y) * ratio).toFixed(1)),
  };
}

function toHex2(n: number): string {
  return n.toString(16).padStart(2, "0").toUpperCase();
}

export function formatPixelHex(r: number, g: number, b: number, a: number): string {
  return a < 255
    ? `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a)}`
    : `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
}

/**
 * Measure exact non-transparent bounding box (Trim Box) & 4-side padding from a loaded HTMLImageElement.
 * Aligned with backend `handler.rs` threshold (`alpha > 2`) and additionally tracks faint ghost pixels (`1 <= alpha <= 15`).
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
    let faintNoisePixels = 0;

    for (let y = 0; y < scanH; y++) {
      const rowOffset = y * scanW * 4;
      for (let x = 0; x < scanW; x++) {
        const a = data[rowOffset + x * 4 + 3];
        if (a < 255) hasTransparency = true;
        if (a >= 1 && a <= 15) faintNoisePixels++;
        if (a > 2) {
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
        faintNoisePixels,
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
        faintNoisePixels,
      };
    }

    cacheLru(boundsCache, MAX_BOUNDS_CACHE, srcKey, result);
    return result;
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Render an isolated channel view:
 * - `"r" | "g" | "b"`: grayscale single channel (ideal for ORM / Mask / Normal inspection)
 * - `"alpha"`: grayscale alpha + neon red `#ff2850` heatmap for faint ghost pixels (`1 <= a <= 15`)
 */
export function buildChannelInspectDataUrl(
  img: HTMLImageElement,
  srcKey: string,
  channel: Exclude<ChannelViewMode, "rgba">,
): string | null {
  const cacheKey = `${srcKey}::${channel}`;
  const cached = alphaMapCache.get(cacheKey);
  if (cached) return cached;

  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) return null;

  const maxDim = Math.max(natW, natH);
  const scale = maxDim > 1536 ? 1536 / maxDim : 1;
  const w = Math.max(1, Math.round(natW * scale));
  const h = Math.max(1, Math.round(natH * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    if (channel === "alpha") {
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        if (a === 0) {
          d[i] = 9;
          d[i + 1] = 10;
          d[i + 2] = 14;
          d[i + 3] = 255;
        } else if (a <= 15) {
          d[i] = 255;
          d[i + 1] = 40;
          d[i + 2] = 80;
          d[i + 3] = 255;
        } else {
          d[i] = a;
          d[i + 1] = a;
          d[i + 2] = a;
          d[i + 3] = 255;
        }
      }
    } else {
      const chOffset = channel === "r" ? 0 : channel === "g" ? 1 : 2;
      for (let i = 0; i < d.length; i += 4) {
        const v = d[i + chOffset];
        d[i] = v;
        d[i + 1] = v;
        d[i + 2] = v;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    const url = canvas.toDataURL("image/png");
    cacheLru(alphaMapCache, MAX_ALPHA_MAP_CACHE, cacheKey, url);
    return url;
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function buildAlphaInspectDataUrl(
  img: HTMLImageElement,
  srcKey: string,
): string | null {
  return buildChannelInspectDataUrl(img, srcKey, "alpha");
}

export function getOrCapturePixelBuffer(img: HTMLImageElement, srcKey: string) {
  const existing = pixelBufCache.get(srcKey);
  if (existing) return existing;
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) return null;
  const maxDim = Math.max(natW, natH);
  const scale = maxDim > 2048 ? 2048 / maxDim : 1;
  const w = Math.max(1, Math.round(natW * scale));
  const h = Math.max(1, Math.round(natH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const entry = { width: w, height: h, natW, natH, data };
    cacheLru(pixelBufCache, MAX_PIXEL_BUF_CACHE, srcKey, entry);
    return entry;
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
  /** Optional shared fitScale so two differently-sized images in Swipe/Overlay compare at identical pixel scale */
  forcedFitScale?: number | null;
  /** Reference box dimensions (in CSS px after forcedFitScale) for anchor alignment */
  anchorRefBox?: { width: number; height: number } | null;
  anchorAlign?: SliceAnchorAlign;
  zoom: number;
  pan: { x: number; y: number };
  pixelated?: boolean;
  showTrimBox?: boolean;
  showCrosshair?: boolean;
  alphaInspectMode?: boolean;
  channelMode?: ChannelViewMode;
  tileMode?: TilePreviewMode;
  nineSlice?: NineSliceGuides | null;
  nineSliceSymmetry?: NineSliceSymmetry;
  onNineSliceChange?: (next: NineSliceGuides) => void;
  onImageReady?: (img: HTMLImageElement) => void;
  eyedropperActive?: boolean;
  onPixelHover?: (sample: PixelSample | null) => void;
  onPixelClick?: (sample: PixelSample) => void;
  opacity?: number;
  paddingPx?: number;
  onBoundsReady?: (bounds: AlphaBounds | null) => void;
  onNaturalSize?: (w: number, h: number) => void;
  className?: string;
  children?: React.ReactNode;
}

export const SliceCanvasBox: React.FC<SliceCanvasBoxProps> = ({
  src,
  alt,
  canvasBg,
  stageWidth,
  stageHeight,
  knownWidth,
  knownHeight,
  forcedFitScale = null,
  anchorRefBox = null,
  anchorAlign = "center",
  zoom,
  pan,
  pixelated = false,
  showTrimBox = true,
  showCrosshair = false,
  alphaInspectMode = false,
  channelMode,
  tileMode = 1,
  nineSlice = null,
  nineSliceSymmetry = "hv",
  onNineSliceChange,
  onImageReady,
  eyedropperActive = false,
  onPixelHover,
  onPixelClick,
  opacity = 1,
  paddingPx = 28,
  onBoundsReady,
  onNaturalSize,
  className = "",
  children,
}) => {
  const boxRef = React.useRef<HTMLDivElement | null>(null);
  const imgRef = React.useRef<HTMLImageElement | null>(null);
  const [natSize, setNatSize] = useState<{ w: number; h: number }>({
    w: knownWidth ?? 0,
    h: knownHeight ?? 0,
  });
  const effectiveChannel: ChannelViewMode = channelMode ?? (alphaInspectMode ? "alpha" : "rgba");
  const [bounds, setBounds] = useState<AlphaBounds | null>(() => getCachedAlphaBounds(src));
  const [channelMapUrl, setChannelMapUrl] = useState<string | null>(() =>
    effectiveChannel !== "rgba" ? alphaMapCache.get(`${src}::${effectiveChannel}`) ?? null : null,
  );
  const [draggingEdge, setDraggingEdge] = useState<NineSliceEdge | null>(null);
  const [hoverEdge, setHoverEdge] = useState<NineSliceEdge | null>(null);
  const nineSliceRef = React.useRef<NineSliceGuides | null>(nineSlice);
  nineSliceRef.current = nineSlice;
  const symmetryRef = React.useRef<NineSliceSymmetry>(nineSliceSymmetry);
  symmetryRef.current = nineSliceSymmetry;
  const onNineSliceChangeRef = React.useRef(onNineSliceChange);
  onNineSliceChangeRef.current = onNineSliceChange;

  useEffect(() => {
    setNatSize({ w: knownWidth ?? 0, h: knownHeight ?? 0 });
    const cached = getCachedAlphaBounds(src);
    setBounds(cached);
    setChannelMapUrl(
      effectiveChannel !== "rgba" ? alphaMapCache.get(`${src}::${effectiveChannel}`) ?? null : null,
    );
    onBoundsReady?.(cached);
    if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      onImageReady?.(imgRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, knownWidth, knownHeight]);

  useEffect(() => {
    if (effectiveChannel === "rgba") {
      setChannelMapUrl(null);
      return;
    }
    const cached = alphaMapCache.get(`${src}::${effectiveChannel}`);
    if (cached) {
      setChannelMapUrl(cached);
      return;
    }
    if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      setChannelMapUrl(buildChannelInspectDataUrl(imgRef.current, src, effectiveChannel));
    } else {
      setChannelMapUrl(null);
    }
  }, [effectiveChannel, src]);

  const effectiveW = natSize.w || knownWidth || 0;
  const effectiveH = natSize.h || knownHeight || 0;
  const fitted =
    forcedFitScale && effectiveW > 0 && effectiveH > 0
      ? {
          width: Math.max(1, Math.round(effectiveW * forcedFitScale)),
          height: Math.max(1, Math.round(effectiveH * forcedFitScale)),
          fitScale: forcedFitScale,
        }
      : computeFittedSliceBox(stageWidth, stageHeight, effectiveW, effectiveH, paddingPx);

  // Anchor offset relative to shared reference box center (applied in unzoomed image space)
  let anchorDx = 0;
  let anchorDy = 0;
  if (fitted && anchorRefBox && anchorAlign !== "center") {
    if (anchorAlign === "top-left") {
      anchorDx = -(anchorRefBox.width - fitted.width) / 2;
      anchorDy = -(anchorRefBox.height - fitted.height) / 2;
    } else if (anchorAlign === "bottom-center") {
      anchorDx = 0;
      anchorDy = (anchorRefBox.height - fitted.height) / 2;
    }
  }

  const handleLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w > 0 && h > 0) {
      setNatSize({ w, h });
      onNaturalSize?.(w, h);
    }
    onImageReady?.(img);
    const measured = measureAlphaBounds(img, src);
    setBounds(measured);
    onBoundsReady?.(measured);
    if (effectiveChannel !== "rgba") {
      setChannelMapUrl(buildChannelInspectDataUrl(img, src, effectiveChannel));
    }
  };

  const sampleAtEvent = (e: React.MouseEvent<HTMLDivElement>): PixelSample | null => {
    const img = imgRef.current;
    if (!img || !img.complete || img.naturalWidth === 0) return null;
    const buf = getOrCapturePixelBuffer(img, src);
    if (!buf) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = Math.max(0, Math.min(0.99999, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(0.99999, (e.clientY - rect.top) / rect.height));
    const sx = Math.min(buf.width - 1, Math.floor(nx * buf.width));
    const sy = Math.min(buf.height - 1, Math.floor(ny * buf.height));
    const idx = (sy * buf.width + sx) * 4;
    const r = buf.data[idx];
    const g = buf.data[idx + 1];
    const b = buf.data[idx + 2];
    const a = buf.data[idx + 3];
    return {
      x: Math.min(buf.natW - 1, Math.floor(nx * buf.natW)),
      y: Math.min(buf.natH - 1, Math.floor(ny * buf.natH)),
      r,
      g,
      b,
      a,
      hex: formatPixelHex(r, g, b, a),
    };
  };

  const hasTrim =
    showTrimBox &&
    bounds &&
    !bounds.empty &&
    effectiveW > 0 &&
    effectiveH > 0 &&
    (bounds.padTop > 0 || bounds.padBottom > 0 || bounds.padLeft > 0 || bounds.padRight > 0);

  const startNineSliceEdgeDrag = (edge: NineSliceEdge, e: React.MouseEvent) => {
    if (!onNineSliceChangeRef.current || !boxRef.current || effectiveW <= 0 || effectiveH <= 0) {
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    setDraggingEdge(edge);

    const prevCursor = document.body.style.cursor;
    document.body.style.cursor =
      edge === "left" || edge === "right" ? "ew-resize" : "ns-resize";

    const updateFromClient = (clientX: number, clientY: number, altKey: boolean, shiftKey: boolean) => {
      const box = boxRef.current;
      const cur = nineSliceRef.current;
      const emit = onNineSliceChangeRef.current;
      if (!box || !cur || !emit) return;
      const rect = box.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      // Alt temporarily breaks symmetry (single-edge fine tune); Shift temporarily enables symmetry in free mode
      let sym = symmetryRef.current;
      if (altKey) sym = "free";
      else if (shiftKey && sym === "free") sym = "hv";

      let rawVal = 0;
      if (edge === "left") {
        rawVal = Math.round(((clientX - rect.left) / rect.width) * effectiveW);
      } else if (edge === "right") {
        rawVal = Math.round(((rect.right - clientX) / rect.width) * effectiveW);
      } else if (edge === "top") {
        rawVal = Math.round(((clientY - rect.top) / rect.height) * effectiveH);
      } else {
        rawVal = Math.round(((rect.bottom - clientY) / rect.height) * effectiveH);
      }

      const next: NineSliceGuides = { ...cur };
      if (sym === "all") {
        const cap = Math.max(0, Math.floor((Math.min(effectiveW, effectiveH) - 1) / 2));
        const v = Math.max(0, Math.min(cap, rawVal));
        next.left = v;
        next.right = v;
        next.top = v;
        next.bottom = v;
      } else if (sym === "hv") {
        if (edge === "left" || edge === "right") {
          const cap = Math.max(0, Math.floor((effectiveW - 1) / 2));
          const v = Math.max(0, Math.min(cap, rawVal));
          next.left = v;
          next.right = v;
        } else {
          const cap = Math.max(0, Math.floor((effectiveH - 1) / 2));
          const v = Math.max(0, Math.min(cap, rawVal));
          next.top = v;
          next.bottom = v;
        }
      } else {
        if (edge === "left") {
          next.left = Math.max(0, Math.min(Math.max(0, effectiveW - 1 - cur.right), rawVal));
        } else if (edge === "right") {
          next.right = Math.max(0, Math.min(Math.max(0, effectiveW - 1 - cur.left), rawVal));
        } else if (edge === "top") {
          next.top = Math.max(0, Math.min(Math.max(0, effectiveH - 1 - cur.bottom), rawVal));
        } else {
          next.bottom = Math.max(0, Math.min(Math.max(0, effectiveH - 1 - cur.top), rawVal));
        }
      }

      if (
        next.left !== cur.left ||
        next.right !== cur.right ||
        next.top !== cur.top ||
        next.bottom !== cur.bottom
      ) {
        emit(next);
      }
    };

    const onMove = (ev: MouseEvent) => {
      updateFromClient(ev.clientX, ev.clientY, ev.altKey, ev.shiftKey);
    };
    const onUp = () => {
      document.body.style.cursor = prevCursor;
      setDraggingEdge(null);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      ref={boxRef}
      onMouseMove={
        eyedropperActive && onPixelHover
          ? (e) => {
              onPixelHover(sampleAtEvent(e));
            }
          : undefined
      }
      onMouseLeave={
        eyedropperActive && onPixelHover
          ? () => {
              onPixelHover(null);
            }
          : undefined
      }
      onMouseDown={
        eyedropperActive && onPixelClick
          ? (e) => {
              if (e.button === 0) {
                e.stopPropagation();
                const s = sampleAtEvent(e);
                if (s) onPixelClick(s);
              }
            }
          : undefined
      }
      style={{
        width: fitted ? `${fitted.width}px` : undefined,
        height: fitted ? `${fitted.height}px` : undefined,
        transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) translate(${anchorDx}px, ${anchorDy}px)`,
        opacity,
      }}
      className={`relative shrink-0 ${canvasBgClass(
        effectiveChannel !== "rgba" ? "dark" : canvasBg,
      )} ring-1 ring-indigo-400/80 shadow-[0_0_0_1px_rgba(0,0,0,0.75),0_10px_28px_rgba(0,0,0,0.55)] ${
        eyedropperActive ? "pointer-events-auto cursor-crosshair" : ""
      } ${fitted ? "" : "max-w-full max-h-full inline-flex"} ${className}`}
    >
      {/* Hidden source img ensures measurement & channel extraction stay active even when channel/tile view is shown */}
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        crossOrigin="anonymous"
        draggable={false}
        onLoad={handleLoad}
        style={{
          imageRendering: pixelated ? "pixelated" : "auto",
        }}
        className={
          tileMode > 1 || (effectiveChannel !== "rgba" && channelMapUrl)
            ? "hidden"
            : fitted
              ? "w-full h-full block select-none pointer-events-none"
              : "max-w-full max-h-full object-contain block select-none pointer-events-none"
        }
      />

      {tileMode > 1 ? (
        <div
          style={{
            backgroundImage: `url("${effectiveChannel !== "rgba" && channelMapUrl ? channelMapUrl : src}")`,
            backgroundRepeat: "repeat",
            backgroundSize: `${100 / tileMode}% ${100 / tileMode}%`,
            imageRendering: pixelated ? "pixelated" : "auto",
          }}
          className="w-full h-full pointer-events-none"
        />
      ) : (
        effectiveChannel !== "rgba" &&
        channelMapUrl && (
          <img
            src={channelMapUrl}
            alt={`${alt} (${effectiveChannel.toUpperCase()})`}
            draggable={false}
            style={{
              imageRendering: pixelated ? "pixelated" : "auto",
            }}
            className={
              fitted
                ? "w-full h-full block select-none pointer-events-none"
                : "max-w-full max-h-full object-contain block select-none pointer-events-none"
            }
          />
        )
      )}

      {/* Center Crosshair */}
      {showCrosshair && effectiveW > 0 && effectiveH > 0 && (
        <div className="absolute inset-0 pointer-events-none overflow-hidden">
          <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 border-t border-dashed border-sky-400/75 shadow-[0_0_2px_rgba(0,0,0,0.9)]" />
          <div className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 border-l border-dashed border-sky-400/75 shadow-[0_0_2px_rgba(0,0,0,0.9)]" />
          <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-1.5 h-1.5 rounded-full bg-sky-400 ring-1 ring-black/70" />
        </div>
      )}

      {/* Interactive 9-Slice Guides (Directly Draggable on Canvas when onNineSliceChange is provided) */}
      {nineSlice && effectiveW > 0 && effectiveH > 0 && (() => {
        const interactive = Boolean(onNineSliceChange) && !eyedropperActive;
        const leftPct = Math.max(0, Math.min(100, (nineSlice.left / effectiveW) * 100));
        const rightPct = Math.max(0, Math.min(100, (nineSlice.right / effectiveW) * 100));
        const topPct = Math.max(0, Math.min(100, (nineSlice.top / effectiveH) * 100));
        const bottomPct = Math.max(0, Math.min(100, (nineSlice.bottom / effectiveH) * 100));
        const invScale = 1 / Math.max(0.25, zoom);
        const centerW = Math.max(0, effectiveW - nineSlice.left - nineSlice.right);
        const centerH = Math.max(0, effectiveH - nineSlice.top - nineSlice.bottom);
        const showZoneTint = draggingEdge !== null;

        const isEdgeActive = (edge: NineSliceEdge) =>
          draggingEdge === edge || hoverEdge === edge;

        return (
          <div className="absolute inset-0 pointer-events-none z-10">
            {/* Subtle center stretch zone highlight while actively dragging */}
            {showZoneTint && centerW > 0 && centerH > 0 && (
              <div
                style={{
                  left: `${leftPct}%`,
                  right: `${rightPct}%`,
                  top: `${topPct}%`,
                  bottom: `${bottomPct}%`,
                }}
                className="absolute bg-emerald-400/15 border border-emerald-300/40 pointer-events-none flex items-center justify-center"
              >
                <span
                  style={{ transform: `scale(${invScale})` }}
                  className="px-1.5 py-0.5 rounded bg-black/80 text-emerald-300 font-mono text-[10px] whitespace-nowrap shadow-md border border-emerald-400/40"
                >
                  拉伸区 {centerW}×{centerH}
                </span>
              </div>
            )}

            {/* TOP edge */}
            <div
              onMouseDown={interactive ? (e) => startNineSliceEdgeDrag("top", e) : undefined}
              onMouseEnter={interactive ? () => setHoverEdge("top") : undefined}
              onMouseLeave={interactive ? () => setHoverEdge((h) => (h === "top" ? null : h)) : undefined}
              onDoubleClick={interactive ? (e) => e.stopPropagation() : undefined}
              style={{
                top: `${topPct}%`,
                height: `${Math.max(10, Math.round(12 * invScale))}px`,
                transform: "translateY(-50%)",
              }}
              title={interactive ? `拖动调整上边距 (${nineSlice.top}px)，按住 Alt 单边微调` : undefined}
              className={`absolute left-0 right-0 flex items-center ${
                interactive ? "pointer-events-auto cursor-ns-resize" : "pointer-events-none"
              }`}
            >
              <div
                className={`w-full transition-colors ${
                  isEdgeActive("top")
                    ? "border-t-2 border-emerald-300 shadow-[0_0_6px_rgba(16,185,129,0.95)]"
                    : "border-t border-emerald-400/95 shadow-[0_0_2px_rgba(0,0,0,0.95)]"
                }`}
              />
              {interactive && (
                <span
                  style={{ transform: `scale(${invScale})`, transformOrigin: "center" }}
                  className={`absolute left-1/2 -translate-x-1/2 px-1.5 py-0.2 rounded-full font-mono text-[9.5px] leading-tight whitespace-nowrap border shadow-md transition ${
                    isEdgeActive("top")
                      ? "bg-emerald-500 text-slate-950 border-white font-bold"
                      : "bg-black/80 text-emerald-300 border-emerald-400/60 hover:bg-emerald-500 hover:text-slate-950"
                  }`}
                >
                  T {nineSlice.top}
                </span>
              )}
            </div>

            {/* BOTTOM edge */}
            <div
              onMouseDown={interactive ? (e) => startNineSliceEdgeDrag("bottom", e) : undefined}
              onMouseEnter={interactive ? () => setHoverEdge("bottom") : undefined}
              onMouseLeave={interactive ? () => setHoverEdge((h) => (h === "bottom" ? null : h)) : undefined}
              onDoubleClick={interactive ? (e) => e.stopPropagation() : undefined}
              style={{
                bottom: `${bottomPct}%`,
                height: `${Math.max(10, Math.round(12 * invScale))}px`,
                transform: "translateY(50%)",
              }}
              title={interactive ? `拖动调整下边距 (${nineSlice.bottom}px)，按住 Alt 单边微调` : undefined}
              className={`absolute left-0 right-0 flex items-center ${
                interactive ? "pointer-events-auto cursor-ns-resize" : "pointer-events-none"
              }`}
            >
              <div
                className={`w-full transition-colors ${
                  isEdgeActive("bottom")
                    ? "border-t-2 border-emerald-300 shadow-[0_0_6px_rgba(16,185,129,0.95)]"
                    : "border-t border-emerald-400/95 shadow-[0_0_2px_rgba(0,0,0,0.95)]"
                }`}
              />
              {interactive && (
                <span
                  style={{ transform: `scale(${invScale})`, transformOrigin: "center" }}
                  className={`absolute left-1/2 -translate-x-1/2 px-1.5 py-0.2 rounded-full font-mono text-[9.5px] leading-tight whitespace-nowrap border shadow-md transition ${
                    isEdgeActive("bottom")
                      ? "bg-emerald-500 text-slate-950 border-white font-bold"
                      : "bg-black/80 text-emerald-300 border-emerald-400/60 hover:bg-emerald-500 hover:text-slate-950"
                  }`}
                >
                  B {nineSlice.bottom}
                </span>
              )}
            </div>

            {/* LEFT edge */}
            <div
              onMouseDown={interactive ? (e) => startNineSliceEdgeDrag("left", e) : undefined}
              onMouseEnter={interactive ? () => setHoverEdge("left") : undefined}
              onMouseLeave={interactive ? () => setHoverEdge((h) => (h === "left" ? null : h)) : undefined}
              onDoubleClick={interactive ? (e) => e.stopPropagation() : undefined}
              style={{
                left: `${leftPct}%`,
                width: `${Math.max(10, Math.round(12 * invScale))}px`,
                transform: "translateX(-50%)",
              }}
              title={interactive ? `拖动调整左边距 (${nineSlice.left}px)，按住 Alt 单边微调` : undefined}
              className={`absolute top-0 bottom-0 flex justify-center ${
                interactive ? "pointer-events-auto cursor-ew-resize" : "pointer-events-none"
              }`}
            >
              <div
                className={`h-full transition-colors ${
                  isEdgeActive("left")
                    ? "border-l-2 border-emerald-300 shadow-[0_0_6px_rgba(16,185,129,0.95)]"
                    : "border-l border-emerald-400/95 shadow-[0_0_2px_rgba(0,0,0,0.95)]"
                }`}
              />
              {interactive && (
                <span
                  style={{ transform: `scale(${invScale})`, transformOrigin: "center" }}
                  className={`absolute top-1/2 -translate-y-1/2 px-1.5 py-0.2 rounded-full font-mono text-[9.5px] leading-tight whitespace-nowrap border shadow-md transition ${
                    isEdgeActive("left")
                      ? "bg-emerald-500 text-slate-950 border-white font-bold"
                      : "bg-black/80 text-emerald-300 border-emerald-400/60 hover:bg-emerald-500 hover:text-slate-950"
                  }`}
                >
                  L {nineSlice.left}
                </span>
              )}
            </div>

            {/* RIGHT edge */}
            <div
              onMouseDown={interactive ? (e) => startNineSliceEdgeDrag("right", e) : undefined}
              onMouseEnter={interactive ? () => setHoverEdge("right") : undefined}
              onMouseLeave={interactive ? () => setHoverEdge((h) => (h === "right" ? null : h)) : undefined}
              onDoubleClick={interactive ? (e) => e.stopPropagation() : undefined}
              style={{
                right: `${rightPct}%`,
                width: `${Math.max(10, Math.round(12 * invScale))}px`,
                transform: "translateX(50%)",
              }}
              title={interactive ? `拖动调整右边距 (${nineSlice.right}px)，按住 Alt 单边微调` : undefined}
              className={`absolute top-0 bottom-0 flex justify-center ${
                interactive ? "pointer-events-auto cursor-ew-resize" : "pointer-events-none"
              }`}
            >
              <div
                className={`h-full transition-colors ${
                  isEdgeActive("right")
                    ? "border-l-2 border-emerald-300 shadow-[0_0_6px_rgba(16,185,129,0.95)]"
                    : "border-l border-emerald-400/95 shadow-[0_0_2px_rgba(0,0,0,0.95)]"
                }`}
              />
              {interactive && (
                <span
                  style={{ transform: `scale(${invScale})`, transformOrigin: "center" }}
                  className={`absolute top-1/2 -translate-y-1/2 px-1.5 py-0.2 rounded-full font-mono text-[9.5px] leading-tight whitespace-nowrap border shadow-md transition ${
                    isEdgeActive("right")
                      ? "bg-emerald-500 text-slate-950 border-white font-bold"
                      : "bg-black/80 text-emerald-300 border-emerald-400/60 hover:bg-emerald-500 hover:text-slate-950"
                  }`}
                >
                  R {nineSlice.right}
                </span>
              )}
            </div>
          </div>
        );
      })()}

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

      {children}
    </div>
  );
};

interface SliceMetricsHudProps {
  width?: number | null;
  height?: number | null;
  bounds: AlphaBounds | null;
  showTrimBox: boolean;
  pixelSample?: PixelSample | null;
  alphaInspectMode?: boolean;
  channelMode?: ChannelViewMode;
  tileMode?: TilePreviewMode;
}

export const SliceMetricsHud: React.FC<SliceMetricsHudProps> = ({
  width,
  height,
  bounds,
  showTrimBox,
  pixelSample = null,
  alphaInspectMode = false,
  channelMode,
  tileMode = 1,
}) => {
  const effectiveChannel: ChannelViewMode = channelMode ?? (alphaInspectMode ? "alpha" : "rgba");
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
    <div className="absolute bottom-2 left-2 right-2 z-20 pointer-events-none flex flex-wrap items-center justify-between gap-1.5">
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
        {bounds && bounds.faintNoisePixels > 0 && (
          <span
            className="text-rose-300"
            title="检测到 Alpha 在 1~15 之间的极微弱半透明残影像素（可开启「Alpha」查看红色热力点）"
          >
            微透明噪点 {bounds.faintNoisePixels}px
          </span>
        )}
        {effectiveChannel !== "rgba" && (
          <span className="text-pink-300">
            {effectiveChannel === "alpha"
              ? "Alpha视图（红=微透明噪点 1~15）"
              : `${effectiveChannel.toUpperCase()} 单通道视图`}
          </span>
        )}
        {tileMode > 1 && (
          <span className="text-teal-300">
            无缝平铺 {tileMode}×{tileMode}
          </span>
        )}
      </div>

      {pixelSample && (
        <div className="px-2 py-0.5 rounded-md bg-black/82 border border-white/15 backdrop-blur-sm text-[10px] font-mono text-white/95 flex items-center gap-1.5 shadow-lg">
          <span
            className="w-3 h-3 rounded-xs border border-white/40 shrink-0"
            style={{
              backgroundColor: `rgba(${pixelSample.r}, ${pixelSample.g}, ${pixelSample.b}, ${(pixelSample.a / 255).toFixed(2)})`,
            }}
          />
          <span className="text-white/65">
            ({pixelSample.x},{pixelSample.y})
          </span>
          <span className="text-cyan-300 font-semibold">{pixelSample.hex}</span>
          <span className="text-white/70">
            rgba({pixelSample.r},{pixelSample.g},{pixelSample.b},{pixelSample.a})
          </span>
        </div>
      )}
    </div>
  );
};
