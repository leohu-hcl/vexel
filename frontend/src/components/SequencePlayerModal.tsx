import React, { useEffect, useRef, useState } from "react";
import {
  Crosshair,
  Film,
  Layers,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  X,
} from "lucide-react";
import { canvasBgClass, type CanvasBgMode } from "./assetBrowserUtils";

export type SequencePlayerSource =
  | {
      mode: "frames";
      title: string;
      frames: { label: string; url: string }[];
    }
  | {
      mode: "sheet";
      title: string;
      url: string;
      width?: number;
      height?: number;
    };

interface SequencePlayerModalProps {
  source: SequencePlayerSource | null;
  defaultBg?: CanvasBgMode;
  onClose: () => void;
}

/** Natural filename comparison so `fx_2.png` sorts before `fx_10.png`. */
export function naturalComparePath(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Find sibling numbered sequence frames in the same directory as `targetPath`
 * (e.g. `fx_boom_01.png` -> all `fx_boom_XX.png` sorted naturally).
 */
export function findSiblingSequencePaths(targetPath: string, allPaths: string[]): string[] {
  const idx = targetPath.lastIndexOf("/");
  const dir = idx > 0 ? targetPath.slice(0, idx) : "";
  const file = idx > 0 ? targetPath.slice(idx + 1) : targetPath;
  const m = file.match(/^(.+?)(\d+)(\.[^.]+)$/);
  if (!m) return [];
  const [, prefix, , ext] = m;
  const lowerPrefix = prefix.toLowerCase();
  const lowerExt = ext.toLowerCase();

  const matches = allPaths.filter((p) => {
    const i = p.lastIndexOf("/");
    const d = i > 0 ? p.slice(0, i) : "";
    if (d !== dir) return false;
    const f = i > 0 ? p.slice(i + 1) : p;
    const mm = f.match(/^(.+?)(\d+)(\.[^.]+)$/);
    if (!mm) return false;
    return mm[1].toLowerCase() === lowerPrefix && mm[3].toLowerCase() === lowerExt;
  });
  return matches.sort(naturalComparePath);
}

export const SequencePlayerModal: React.FC<SequencePlayerModalProps> = ({
  source,
  defaultBg = "checker",
  onClose,
}) => {
  const [playing, setPlaying] = useState(true);
  const [fps, setFps] = useState(12);
  const [pingPong, setPingPong] = useState(false);
  const [onionSkin, setOnionSkin] = useState(false);
  const [showCrosshair, setShowCrosshair] = useState(true);
  const [canvasBg, setCanvasBg] = useState<CanvasBgMode>(defaultBg);
  const [zoom, setZoom] = useState(1);

  // Sprite sheet slicing settings
  const [cols, setCols] = useState(4);
  const [rows, setRows] = useState(4);
  const [maxFrames, setMaxFrames] = useState(0); // 0 = cols * rows

  const [frameIdx, setFrameIdx] = useState(0);
  const dirRef = useRef<1 | -1>(1);
  const [loadedSheet, setLoadedSheet] = useState<HTMLImageElement | null>(null);
  const [loadedFrames, setLoadedFrames] = useState<HTMLImageElement[]>([]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const totalFrames = !source
    ? 0
    : source.mode === "frames"
      ? source.frames.length
      : maxFrames > 0
        ? Math.min(cols * rows, maxFrames)
        : Math.max(1, cols * rows);

  // Load images whenever source changes
  useEffect(() => {
    if (!source) return;
    setFrameIdx(0);
    dirRef.current = 1;
    setPlaying(true);
    setLoadedSheet(null);
    setLoadedFrames([]);

    let cancelled = false;
    if (source.mode === "sheet") {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (!cancelled) {
          setLoadedSheet(img);
          // Smart guess cols/rows if sheet is a horizontal strip (e.g. 1024x128 -> 8x1)
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const ratio = img.naturalWidth / img.naturalHeight;
            if (ratio >= 2.5 && Number.isInteger(Math.round(ratio))) {
              setCols(Math.max(2, Math.min(16, Math.round(ratio))));
              setRows(1);
              setMaxFrames(0);
            } else {
              setCols(4);
              setRows(4);
              setMaxFrames(0);
            }
          }
        }
      };
      img.src = source.url;
    } else {
      const imgs: HTMLImageElement[] = new Array(source.frames.length);
      let remaining = source.frames.length;
      source.frames.forEach((f, idx) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = img.onerror = () => {
          imgs[idx] = img;
          remaining--;
          if (remaining <= 0 && !cancelled) {
            setLoadedFrames([...imgs]);
          }
        };
        img.src = f.url;
      });
    }
    return () => {
      cancelled = true;
    };
  }, [source]);

  // Clamp frameIdx when grid settings change
  useEffect(() => {
    if (totalFrames > 0 && frameIdx >= totalFrames) {
      setFrameIdx(0);
    }
  }, [totalFrames, frameIdx]);

  // Playback loop
  useEffect(() => {
    if (!source || !playing || totalFrames <= 1) return;
    const interval = window.setInterval(() => {
      setFrameIdx((prev) => {
        if (pingPong) {
          let next = prev + dirRef.current;
          if (next >= totalFrames) {
            dirRef.current = -1;
            next = Math.max(0, totalFrames - 2);
          } else if (next < 0) {
            dirRef.current = 1;
            next = Math.min(totalFrames - 1, 1);
          }
          return next;
        }
        return (prev + 1) % totalFrames;
      });
    }, Math.max(16, Math.round(1000 / Math.max(1, fps))));
    return () => window.clearInterval(interval);
  }, [source, playing, fps, pingPong, totalFrames]);

  // Keyboard controls (Esc, Space, ArrowLeft, ArrowRight)
  useEffect(() => {
    if (!source) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT") return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.code === "Space") {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setPlaying(false);
        setFrameIdx((i) => (i - 1 + Math.max(1, totalFrames)) % Math.max(1, totalFrames));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setPlaying(false);
        setFrameIdx((i) => (i + 1) % Math.max(1, totalFrames));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [source, totalFrames, onClose]);

  // Render current frame (+ optional onion skin previous frame) onto canvas
  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs || !source || totalFrames === 0) return;
    const ctx = cvs.getContext("2d");
    if (!ctx) return;

    const prevIdx = (frameIdx - 1 + totalFrames) % totalFrames;

    if (source.mode === "sheet") {
      if (!loadedSheet || !loadedSheet.naturalWidth || !loadedSheet.naturalHeight) return;
      const fw = Math.max(1, Math.floor(loadedSheet.naturalWidth / Math.max(1, cols)));
      const fh = Math.max(1, Math.floor(loadedSheet.naturalHeight / Math.max(1, rows)));
      cvs.width = fw;
      cvs.height = fh;
      ctx.clearRect(0, 0, fw, fh);

      const drawSheetFrame = (idx: number, alpha: number) => {
        const c = idx % Math.max(1, cols);
        const r = Math.floor(idx / Math.max(1, cols));
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.drawImage(loadedSheet, c * fw, r * fh, fw, fh, 0, 0, fw, fh);
        ctx.restore();
      };
      if (onionSkin && totalFrames > 1) {
        drawSheetFrame(prevIdx, 0.28);
      }
      drawSheetFrame(frameIdx, 1);
    } else {
      const curImg = loadedFrames[frameIdx];
      if (!curImg || !curImg.naturalWidth || !curImg.naturalHeight) return;
      let maxW = curImg.naturalWidth;
      let maxH = curImg.naturalHeight;
      for (const f of loadedFrames) {
        if (f?.naturalWidth > maxW) maxW = f.naturalWidth;
        if (f?.naturalHeight > maxH) maxH = f.naturalHeight;
      }
      cvs.width = maxW;
      cvs.height = maxH;
      ctx.clearRect(0, 0, maxW, maxH);

      const drawCentered = (img: HTMLImageElement | undefined, alpha: number) => {
        if (!img || !img.naturalWidth) return;
        const dx = Math.round((maxW - img.naturalWidth) / 2);
        const dy = Math.round((maxH - img.naturalHeight) / 2);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.drawImage(img, dx, dy);
        ctx.restore();
      };
      if (onionSkin && totalFrames > 1) {
        drawCentered(loadedFrames[prevIdx], 0.28);
      }
      drawCentered(curImg, 1);
    }
  }, [source, frameIdx, totalFrames, loadedSheet, loadedFrames, cols, rows, onionSkin]);

  if (!source) return null;

  const activeFrameLabel =
    source.mode === "frames"
      ? source.frames[frameIdx]?.label ?? `#${frameIdx + 1}`
      : `格 (${(frameIdx % Math.max(1, cols)) + 1}, ${Math.floor(frameIdx / Math.max(1, cols)) + 1})`;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[82] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl bg-bg-surface border border-border-strong rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Film className="w-4 h-4 text-indigo-400 shrink-0" />
            <h3 className="text-sm font-semibold text-text-primary truncate">
              {source.mode === "sheet" ? "雪碧图序列播放器" : "多图序列帧播放器"} — {source.title}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sprite Sheet Grid Config Bar */}
        {source.mode === "sheet" && (
          <div className="px-4 py-2 border-b border-border-subtle bg-bg-base/70 flex flex-wrap items-center gap-3 text-xs">
            <span className="text-text-muted">切分网格:</span>
            <label className="inline-flex items-center gap-1.5 text-text-secondary">
              列 (Cols)
              <input
                type="number"
                min={1}
                max={32}
                value={cols}
                onChange={(e) => setCols(Math.max(1, Math.min(32, Number(e.target.value) || 1)))}
                className="w-14 bg-bg-surface border border-border-subtle rounded px-2 py-0.5 font-mono text-text-primary text-right"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 text-text-secondary">
              行 (Rows)
              <input
                type="number"
                min={1}
                max={32}
                value={rows}
                onChange={(e) => setRows(Math.max(1, Math.min(32, Number(e.target.value) || 1)))}
                className="w-14 bg-bg-surface border border-border-subtle rounded px-2 py-0.5 font-mono text-text-primary text-right"
              />
            </label>
            <label
              className="inline-flex items-center gap-1.5 text-text-secondary"
              title="留 0 表示播放完整 列×行 帧"
            >
              有效帧数
              <input
                type="number"
                min={0}
                max={cols * rows}
                value={maxFrames}
                onChange={(e) =>
                  setMaxFrames(Math.max(0, Math.min(cols * rows, Number(e.target.value) || 0)))
                }
                placeholder={String(cols * rows)}
                className="w-16 bg-bg-surface border border-border-subtle rounded px-2 py-0.5 font-mono text-text-primary text-right"
              />
            </label>
            {loadedSheet && (
              <span className="ml-auto font-mono text-[11px] text-text-muted">
                单帧 {Math.floor(loadedSheet.naturalWidth / Math.max(1, cols))}×
                {Math.floor(loadedSheet.naturalHeight / Math.max(1, rows))} px
              </span>
            )}
          </div>
        )}

        {/* Playback Viewport */}
        <div className="relative h-[380px] bg-[#101219] flex items-center justify-center overflow-hidden p-6">
          <div
            style={{ transform: `scale(${zoom})` }}
            className={`relative inline-flex items-center justify-center ${canvasBgClass(
              canvasBg,
            )} ring-1 ring-indigo-400/70 shadow-2xl`}
          >
            <canvas
              ref={canvasRef}
              style={{
                maxWidth: "480px",
                maxHeight: "320px",
                imageRendering: zoom >= 2 ? "pixelated" : "auto",
              }}
              className="block object-contain"
            />
            {showCrosshair && (
              <div className="absolute inset-0 pointer-events-none">
                <div className="absolute left-0 right-0 top-1/2 border-t border-dashed border-sky-400/75" />
                <div className="absolute top-0 bottom-0 left-1/2 border-l border-dashed border-sky-400/75" />
              </div>
            )}
          </div>

          <div className="absolute bottom-2.5 left-3 px-2.5 py-1 rounded-md bg-black/75 border border-white/12 text-[11px] font-mono text-white flex items-center gap-2">
            <span className="text-indigo-300 font-semibold">
              帧 {frameIdx + 1} / {totalFrames}
            </span>
            <span className="text-white/70 truncate max-w-[260px]">{activeFrameLabel}</span>
          </div>
        </div>

        {/* Timeline Scrubber + Transport Controls */}
        <div className="p-3.5 border-t border-border-subtle bg-bg-surface space-y-2.5 text-xs">
          <input
            type="range"
            min={0}
            max={Math.max(0, totalFrames - 1)}
            value={frameIdx}
            onChange={(e) => {
              setPlaying(false);
              setFrameIdx(Number(e.target.value));
            }}
            className="w-full accent-indigo-500 cursor-pointer"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => {
                  setPlaying(false);
                  setFrameIdx((i) => (i - 1 + Math.max(1, totalFrames)) % Math.max(1, totalFrames));
                }}
                title="上一帧 (←)"
                className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary cursor-pointer"
              >
                <SkipBack className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setPlaying((p) => !p)}
                title="播放 / 暂停 (Space)"
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium cursor-pointer"
              >
                {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                {playing ? "暂停" : "播放"}
              </button>
              <button
                onClick={() => {
                  setPlaying(false);
                  setFrameIdx((i) => (i + 1) % Math.max(1, totalFrames));
                }}
                title="下一帧 (→)"
                className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-primary cursor-pointer"
              >
                <SkipForward className="w-3.5 h-3.5" />
              </button>

              <select
                value={fps}
                onChange={(e) => setFps(Number(e.target.value))}
                className="ml-1 bg-bg-base border border-border-subtle rounded-lg px-2 py-1 font-mono text-xs text-text-primary cursor-pointer"
              >
                {[6, 8, 12, 15, 24, 30, 60].map((v) => (
                  <option key={v} value={v}>
                    {v} FPS
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                onClick={() => setPingPong((v) => !v)}
                title="切换循环 / 乒乓往返播放"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  pingPong
                    ? "bg-indigo-600/20 border-indigo-500/50 text-indigo-300"
                    : "bg-bg-base border-border-subtle text-text-secondary"
                }`}
              >
                <Repeat className="w-3 h-3" />
                {pingPong ? "乒乓" : "循环"}
              </button>
              <button
                onClick={() => setOnionSkin((v) => !v)}
                title="叠加前帧半透明洋葱皮（检查动画中心点抖动）"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  onionSkin
                    ? "bg-amber-500/20 border-amber-400/50 text-amber-300"
                    : "bg-bg-base border-border-subtle text-text-secondary"
                }`}
              >
                <Layers className="w-3 h-3" />
                洋葱皮
              </button>
              <button
                onClick={() => setShowCrosshair((v) => !v)}
                title="中心十字准星"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  showCrosshair
                    ? "bg-sky-500/20 border-sky-400/50 text-sky-300"
                    : "bg-bg-base border-border-subtle text-text-secondary"
                }`}
              >
                <Crosshair className="w-3 h-3" />
                准星
              </button>

              <select
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                className="bg-bg-base border border-border-subtle rounded-lg px-2 py-1 font-mono text-[11px] text-text-primary cursor-pointer"
              >
                {[0.5, 1, 1.5, 2, 3, 4].map((z) => (
                  <option key={z} value={z}>
                    {Math.round(z * 100)}%
                  </option>
                ))}
              </select>

              <div className="flex items-center gap-1 ml-1">
                {(
                  [
                    ["checker", "checkerboard-bg"],
                    ["dark", "bg-neutral-950"],
                    ["gray", "bg-neutral-500"],
                    ["light", "bg-white"],
                  ] as [CanvasBgMode, string][]
                ).map(([bg, cls]) => (
                  <button
                    key={bg}
                    onClick={() => setCanvasBg(bg)}
                    className={`w-4 h-4 rounded border cursor-pointer ${cls} ${
                      canvasBg === bg ? "border-indigo-400 ring-1 ring-indigo-400" : "border-border-strong"
                    }`}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
