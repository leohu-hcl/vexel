import { useEffect, useRef, useState } from "react";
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
import { Button, NumericField, Select, Slider } from "@vexel/ui-kit";
import type { AssetEntry, AssetRef, CanvasToolOverlayProps, PluginContext, ScopedDirEntry } from "@vexel/sdk";

type PlayerMode = "frames" | "sheet";

interface SiblingFileItem {
  name: string;
  relPath: string;
  isDir?: boolean;
  assetRef?: AssetRef;
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function findNumberedSiblings(targetFileName: string, siblings: SiblingFileItem[]): SiblingFileItem[] {
  const m = targetFileName.match(/^(.+?)(\d+)(\.[^.]+)$/);
  if (!m) return [];
  const lowerPrefix = m[1].toLowerCase();
  const lowerExt = m[3].toLowerCase();

  return siblings
    .filter((s) => {
      if (s.isDir) return false;
      const mm = s.name.match(/^(.+?)(\d+)(\.[^.]+)$/);
      if (!mm) return false;
      return mm[1].toLowerCase() === lowerPrefix && mm[3].toLowerCase() === lowerExt;
    })
    .sort((a, b) => naturalCompare(a.name, b.name));
}

export function SequencePlayerOverlay({
  ctx,
  asset,
  streamUrl,
  onClose,
}: CanvasToolOverlayProps & { ctx: PluginContext }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [mode, setMode] = useState<PlayerMode>("sheet");
  const [siblingFrames, setSiblingFrames] = useState<{ label: string; url: string }[]>([]);
  const [loadedFrames, setLoadedFrames] = useState<HTMLImageElement[]>([]);
  const [loadedSheet, setLoadedSheet] = useState<HTMLImageElement | null>(null);

  const [cols, setCols] = useState(4);
  const [rows, setRows] = useState(4);
  const [maxFrames, setMaxFrames] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [fps, setFps] = useState(12);
  const [pingPong, setPingPong] = useState(false);
  const [onionSkin, setOnionSkin] = useState(false);
  const [showCrosshair, setShowCrosshair] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [frameIdx, setFrameIdx] = useState(0);
  const dirRef = useRef<1 | -1>(1);

  const fileName = asset.assetRef.relPath.split("/").pop() ?? asset.assetRef.relPath;
  const sheetUrl = streamUrl("preview", asset.assetRef);

  // Discover numbered sibling frames + load base sprite sheet image
  useEffect(() => {
    let alive = true;
    const rel = asset.assetRef.relPath;
    const parentDir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (alive) setLoadedSheet(img);
    };
    img.src = sheetUrl;

    (async () => {
      try {
        let siblings: SiblingFileItem[] = [];

        if (asset.assetRef.revisionId && ctx.host.contributions.hasView("versioning")) {
          try {
            const revEntries = await ctx.host.call<AssetEntry[]>("snapshot", "listEntries", {
              workspaceId: asset.assetRef.workspaceId,
              revId: asset.assetRef.revisionId,
            });
            siblings = revEntries
              .filter((e) => {
                const r = e.assetRef.relPath;
                const dir = r.includes("/") ? r.slice(0, r.lastIndexOf("/")) : "";
                return dir === parentDir;
              })
              .map((e) => ({
                name: e.assetRef.relPath.split("/").pop() ?? e.assetRef.relPath,
                relPath: e.assetRef.relPath,
                isDir: false,
                assetRef: e.assetRef,
              }));
          } catch {
            // Fall through to fs.listDir
          }
        }

        if (siblings.length === 0) {
          const dirEntries = await ctx.host.call<ScopedDirEntry[]>("fs", "listDir", {
            workspaceId: asset.assetRef.workspaceId,
            relPath: parentDir,
          });
          siblings = dirEntries.map((d) => ({
            name: d.name,
            relPath: d.relPath,
            isDir: d.isDir,
          }));
        }

        if (!alive) return;
        const matched = findNumberedSiblings(fileName, siblings);
        const list = matched.map((s) => ({
          label: s.name,
          url: streamUrl(
            "preview",
            s.assetRef ??
              (s.relPath === asset.assetRef.relPath
                ? asset.assetRef
                : {
                    workspaceId: asset.assetRef.workspaceId,
                    relPath: s.relPath,
                    locator: { kind: "disk", absPath: "" },
                  }),
          ),
        }));
        setSiblingFrames(list);
        setMode(list.length >= 2 ? "frames" : "sheet");
        setFrameIdx(0);
      } catch {
        if (alive) {
          setSiblingFrames([]);
          setMode("sheet");
        }
      }
    })();

    return () => {
      alive = false;
    };
  }, [asset, ctx, fileName, sheetUrl, streamUrl]);

  // Preload sibling frame images when in frames mode
  useEffect(() => {
    if (mode !== "frames" || siblingFrames.length === 0) {
      setLoadedFrames([]);
      return;
    }
    let alive = true;
    const imgs: HTMLImageElement[] = new Array(siblingFrames.length);
    siblingFrames.forEach((f, idx) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => {
        if (!alive) return;
        imgs[idx] = im;
        setLoadedFrames([...imgs]);
      };
      im.src = f.url;
    });
    return () => {
      alive = false;
    };
  }, [mode, siblingFrames]);

  const totalFrames =
    mode === "frames"
      ? siblingFrames.length
      : maxFrames > 0
        ? Math.min(maxFrames, Math.max(1, cols * rows))
        : Math.max(1, cols * rows);

  // Playback timer
  useEffect(() => {
    if (!playing || totalFrames <= 1) return;
    const interval = window.setInterval(() => {
      setFrameIdx((cur) => {
        if (!pingPong) return (cur + 1) % totalFrames;
        const next = cur + dirRef.current;
        if (next >= totalFrames) {
          dirRef.current = -1;
          return Math.max(0, totalFrames - 2);
        }
        if (next < 0) {
          dirRef.current = 1;
          return Math.min(totalFrames - 1, 1);
        }
        return next;
      });
    }, Math.max(16, Math.round(1000 / Math.max(1, fps))));
    return () => window.clearInterval(interval);
  }, [playing, fps, totalFrames, pingPong]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!canvasRef.current || canvasRef.current.offsetParent === null) return;
      if (document.querySelector('[role="dialog"], [data-context-menu="true"]')) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT") return;
      if (e.code === "Space") {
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
  }, [totalFrames]);

  // Draw frame (+ optional onion skin) onto 2D canvas
  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs || totalFrames === 0) return;
    const c = cvs.getContext("2d");
    if (!c) return;
    const safeIdx = Math.min(frameIdx, totalFrames - 1);
    const prevIdx = (safeIdx - 1 + totalFrames) % totalFrames;

    if (mode === "sheet") {
      if (!loadedSheet || !loadedSheet.naturalWidth || !loadedSheet.naturalHeight) return;
      const fw = Math.max(1, Math.floor(loadedSheet.naturalWidth / Math.max(1, cols)));
      const fh = Math.max(1, Math.floor(loadedSheet.naturalHeight / Math.max(1, rows)));
      cvs.width = fw;
      cvs.height = fh;
      c.clearRect(0, 0, fw, fh);
      const drawCell = (idx: number, alpha: number) => {
        const col = idx % Math.max(1, cols);
        const row = Math.floor(idx / Math.max(1, cols));
        c.save();
        c.globalAlpha = alpha;
        c.drawImage(loadedSheet, col * fw, row * fh, fw, fh, 0, 0, fw, fh);
        c.restore();
      };
      if (onionSkin && totalFrames > 1) drawCell(prevIdx, 0.28);
      drawCell(safeIdx, 1);
    } else {
      const cur = loadedFrames[safeIdx];
      if (!cur || !cur.naturalWidth || !cur.naturalHeight) return;
      let maxW = cur.naturalWidth;
      let maxH = cur.naturalHeight;
      for (const im of loadedFrames) {
        if (im?.naturalWidth > maxW) maxW = im.naturalWidth;
        if (im?.naturalHeight > maxH) maxH = im.naturalHeight;
      }
      cvs.width = maxW;
      cvs.height = maxH;
      c.clearRect(0, 0, maxW, maxH);
      const drawCentered = (im: HTMLImageElement | undefined, alpha: number) => {
        if (!im || !im.naturalWidth) return;
        c.save();
        c.globalAlpha = alpha;
        c.drawImage(im, Math.round((maxW - im.naturalWidth) / 2), Math.round((maxH - im.naturalHeight) / 2));
        c.restore();
      };
      if (onionSkin && totalFrames > 1) drawCentered(loadedFrames[prevIdx], 0.28);
      drawCentered(cur, 1);
    }
  }, [mode, frameIdx, totalFrames, loadedSheet, loadedFrames, cols, rows, onionSkin]);

  return (
    <div
      onClick={onClose}
      className="absolute inset-0 z-30 bg-black/72 flex items-center justify-center p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[740px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_20px_52px_rgba(0,0,0,0.58)] overflow-hidden flex flex-col"
      >
        <div className="h-10 px-4 border-b border-vx-line flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Film className="w-4 h-4 text-vx-studio shrink-0" />
            <span className="text-[12.5px] font-semibold text-vx-ink truncate">
              序列帧 / 雪碧图播放器 — {fileName}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {siblingFrames.length >= 2 && (
              <Button
                size="sm"
                variant={mode === "frames" ? "studio" : "secondary"}
                onClick={() => {
                  setMode("frames");
                  setFrameIdx(0);
                }}
              >
                多图序列 ({siblingFrames.length}帧)
              </Button>
            )}
            <Button
              size="sm"
              variant={mode === "sheet" ? "studio" : "secondary"}
              onClick={() => {
                setMode("sheet");
                setFrameIdx(0);
              }}
            >
              雪碧图网格
            </Button>
            <button
              type="button"
              onClick={onClose}
              className="w-6 h-6 rounded-[6px] text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] inline-flex items-center justify-center cursor-pointer transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {mode === "sheet" && (
          <div className="px-4 py-2 border-b border-vx-line bg-vx-ground flex flex-wrap items-center gap-3">
            <span className="text-[11px] text-vx-ink-muted">切分网格</span>
            <NumericField
              prefix="列"
              value={cols}
              min={1}
              max={32}
              onChange={(v) => setCols(Math.max(1, Math.min(32, Number(v) || 1)))}
              className="w-24"
            />
            <NumericField
              prefix="行"
              value={rows}
              min={1}
              max={32}
              onChange={(v) => setRows(Math.max(1, Math.min(32, Number(v) || 1)))}
              className="w-24"
            />
            <NumericField
              prefix="帧"
              value={maxFrames}
              min={0}
              max={cols * rows}
              onChange={(v) => setMaxFrames(Math.max(0, Math.min(cols * rows, Number(v) || 0)))}
              className="w-24"
            />
            {loadedSheet && (
              <span className="ml-auto vx-mono text-[11px] text-vx-ink-muted">
                单帧 {Math.floor(loadedSheet.naturalWidth / Math.max(1, cols))}×
                {Math.floor(loadedSheet.naturalHeight / Math.max(1, rows))} px
              </span>
            )}
          </div>
        )}

        <div className="relative h-[340px] bg-[#08090a] flex items-center justify-center overflow-hidden p-4">
          <div
            style={{ transform: `scale(${zoom})` }}
            className="relative inline-flex items-center justify-center vx-checkerboard outline outline-1 outline-vx-studio/60"
          >
            <canvas
              ref={canvasRef}
              style={{
                maxWidth: "460px",
                maxHeight: "290px",
                imageRendering: zoom >= 2 ? "pixelated" : "auto",
              }}
              className="block object-contain"
            />
            {showCrosshair && (
              <div className="absolute inset-0 pointer-events-none">
                <div className="absolute left-0 right-0 top-1/2 border-t border-dashed border-vx-studio/60" />
                <div className="absolute top-0 bottom-0 left-1/2 border-l border-dashed border-vx-studio/60" />
              </div>
            )}
          </div>

          <div className="absolute bottom-2.5 left-3 px-2.5 py-1 rounded-[6px] bg-vx-hud border border-vx-line vx-mono text-[11px] text-vx-ink flex items-center gap-2">
            <span className="text-[#8fd3ff]">
              帧 {Math.min(frameIdx + 1, totalFrames)} / {totalFrames}
            </span>
            {mode === "frames" && siblingFrames[frameIdx] && (
              <span className="text-vx-ink-soft truncate max-w-[240px]">
                {siblingFrames[frameIdx].label}
              </span>
            )}
          </div>
        </div>

        <div className="p-3 border-t border-vx-line bg-vx-rail flex flex-col gap-2.5">
          <Slider
            min={0}
            max={Math.max(0, totalFrames - 1)}
            value={Math.min(frameIdx, Math.max(0, totalFrames - 1))}
            onChange={(e) => {
              setPlaying(false);
              setFrameIdx(Number(e.target.value));
            }}
            className="w-full"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                icon={<SkipBack className="w-3.5 h-3.5" />}
                onClick={() => {
                  setPlaying(false);
                  setFrameIdx((i) => (i - 1 + Math.max(1, totalFrames)) % Math.max(1, totalFrames));
                }}
              />
              <Button
                size="sm"
                variant="studio"
                icon={playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                onClick={() => setPlaying((p) => !p)}
              >
                {playing ? "暂停" : "播放"}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon={<SkipForward className="w-3.5 h-3.5" />}
                onClick={() => {
                  setPlaying(false);
                  setFrameIdx((i) => (i + 1) % Math.max(1, totalFrames));
                }}
              />
              <Select
                size="sm"
                value={fps}
                onChange={(e) => setFps(Number(e.target.value))}
                className="vx-mono"
              >
                {[6, 8, 12, 15, 24, 30, 60].map((v) => (
                  <option key={v} value={v}>
                    {v} FPS
                  </option>
                ))}
              </Select>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={pingPong ? "studio" : "secondary"}
                icon={<Repeat className="w-3 h-3" />}
                onClick={() => setPingPong((v) => !v)}
              >
                {pingPong ? "乒乓" : "循环"}
              </Button>
              <Button
                size="sm"
                variant={onionSkin ? "studio" : "secondary"}
                icon={<Layers className="w-3 h-3" />}
                onClick={() => setOnionSkin((v) => !v)}
              >
                洋葱皮
              </Button>
              <Button
                size="sm"
                variant={showCrosshair ? "studio" : "secondary"}
                icon={<Crosshair className="w-3 h-3" />}
                onClick={() => setShowCrosshair((v) => !v)}
              >
                准星
              </Button>
              <Select
                size="sm"
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                className="vx-mono"
              >
                {[0.5, 1, 1.5, 2, 3, 4].map((z) => (
                  <option key={z} value={z}>
                    {Math.round(z * 100)}%
                  </option>
                ))}
              </Select>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
