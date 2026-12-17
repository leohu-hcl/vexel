import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Bot,
  BoxSelect,
  CheckCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crosshair,
  Database,
  Download,
  DownloadCloud,
  FileCode2,
  FileQuestion,
  Film,
  FolderOpen,
  Grid3X3,
  History,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Music,
  Pipette,
  Plus,
  Repeat,
  Rocket,
  RotateCcw,
  ScanText,
  ShieldAlert,
  Sparkles,
  Tag,
  Type,
  Video,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  api,
  blobUrl,
  formatBytes,
  formatDateTime,
  formatRevSeq,
  pickDirectory,
  previewUrl,
} from "../api/tauri";
import type {
  AssetHistoryPoint,
  Project,
  RevisionEntry,
  ReviewStatus,
} from "../types";
import { buildFullNasPath, copyImageUrlToClipboard, openContextMenu } from "./ContextMenu";
import {
  type CanvasBgMode,
  getFileName,
  isAudioAsset,
  isFontAsset,
  isPsdAsset,
  isTextPreviewable,
  isVideoAsset,
  reviewStatusBadge,
} from "./assetBrowserUtils";
import {
  type AlphaBounds,
  type ChannelViewMode,
  computeFittedSliceBox,
  loadBoolPref,
  type NineSliceGuides,
  type NineSliceSymmetry,
  type PixelSample,
  saveBoolPref,
  SLICE_PREF_KEYS,
  SliceCanvasBox,
  SliceMetricsHud,
  type TilePreviewMode,
  useMeasuredStage,
  zoomAroundCursor,
} from "./SliceInspectFrame";
import {
  autoDetectNineSlice,
  clampNineSlice,
  defaultNineSliceForSize,
  formatUnityNineSliceCopy,
  formatUnityNineSliceTag,
  loadSavedNineSlice,
  mergeNineSliceIntoNote,
  NineSliceControlBar,
  NineSliceStretchPreview,
  parseNineSliceFromNote,
  saveNineSlicePreset,
} from "./NineSliceTools";
import { REVIEW_STATUS_TOKENS } from "./statusTokens";
import { SpinePreviewCanvas } from "./SpinePreviewCanvas";
import { resolveSpineBundleForEntry } from "./spineRuntime";
import { resolveTargetRelPath } from "./SyncProjectModal";
import { OcrCanvasOverlay, OcrOverlayControlBar } from "./OcrCanvasOverlay";
import { makeOcrAssetKey, useOcrStore } from "../store/useOcrStore";

interface AssetPreviewPanelProps {
  entry: RevisionEntry | null;
  allEntries?: RevisionEntry[];
  activeProject: Project | null;
  browserRevSelector: string;
  latestRevId: string | null;
  defaultCanvasBg: string;
  width: number;
  panelVisible: boolean;
  onWidthChange: (w: number) => void;
  onClosePanel: () => void;
  lightboxOpen: boolean;
  onSetLightboxOpen: (open: boolean) => void;
  onStepEntry: (delta: number) => void;
  onExportSingle: (relPath: string) => void;
  onSyncSingle?: (relPath: string, revSelector?: string) => void;
  onPullMetadataBlob: (relPath: string) => Promise<void>;
  onBackfillPsd: () => Promise<void>;
  refreshingPsd: boolean;
  onUpdateReview: (
    entry: RevisionEntry,
    patch: { status?: ReviewStatus; human_note?: string },
  ) => Promise<void>;
  onJumpToDiff: (fromSel: string, toSel: string, relPath: string) => Promise<void>;
  onSelectRevision: (revId: string) => Promise<void>;
  onPlaySpriteSheet?: (entry: RevisionEntry) => void;
  onUpdateTags?: (entry: RevisionEntry, tags: string[]) => Promise<void>;
  onContextMenu: (e: React.MouseEvent, entry: RevisionEntry) => void;
  showToast: (kind: "success" | "info" | "error", text: string) => void;
}

const historyCache = new Map<string, AssetHistoryPoint[]>();
const PREVIEW_HEIGHT_MIN = 150;
const PREVIEW_HEIGHT_DEFAULT = 320;
const PREVIEW_HEIGHT_STORAGE_KEY = "artvault_browser_preview_height";

function loadInitialPreviewHeight(): number {
  try {
    const raw = localStorage.getItem(PREVIEW_HEIGHT_STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= PREVIEW_HEIGHT_MIN && n <= 900) {
      return Math.round(n);
    }
  } catch {
    // ignore
  }
  return PREVIEW_HEIGHT_DEFAULT;
}

const FontPreviewBox: React.FC<{
  url: string;
  fileName: string;
}> = ({ url, fileName }) => {
  const [family, setFamily] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sample, setSample] = useState("ArtVault · UI 字体预览 0123456789 ABCDEFG abcdefg ￥9,999");
  const [darkCard, setDarkCard] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let addedFace: FontFace | null = null;
    setFamily(null);
    setError(null);

    const famName = `av_font_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const face = new FontFace(famName, `url("${url}")`);
    face
      .load()
      .then((loaded) => {
        if (cancelled) return;
        document.fonts.add(loaded);
        addedFace = loaded;
        setFamily(famName);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      });

    return () => {
      cancelled = true;
      if (addedFace) {
        try {
          document.fonts.delete(addedFace);
        } catch {
          // ignore
        }
      }
    };
  }, [url]);

  return (
    <div className="w-full h-full flex flex-col p-3 gap-2.5 overflow-hidden bg-bg-base">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-indigo-300 truncate">
          <Type className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">字体实时预览 · {fileName}</span>
        </span>
        <button
          onClick={() => setDarkCard((v) => !v)}
          className="px-2 py-0.5 rounded bg-bg-elevated border border-border-subtle text-[10px] text-text-secondary hover:text-text-primary cursor-pointer shrink-0"
        >
          {darkCard ? "切浅底" : "切暗底"}
        </button>
      </div>

      <input
        value={sample}
        onChange={(e) => setSample(e.target.value)}
        placeholder="输入自定义预览文字..."
        className="w-full bg-bg-surface border border-border-subtle rounded-lg px-2.5 py-1.5 text-[11px] text-text-primary focus:outline-none focus:border-indigo-500"
      />

      <div
        className={`flex-1 rounded-xl border p-3.5 overflow-y-auto space-y-3 ${
          darkCard
            ? "bg-neutral-950 border-border-subtle text-white"
            : "bg-white border-neutral-300 text-neutral-900"
        }`}
      >
        {error ? (
          <div className="text-xs text-rose-400">字体加载失败：{error}</div>
        ) : !family ? (
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在加载字形...
          </div>
        ) : (
          [14, 20, 30, 42].map((sz) => (
            <div key={sz} className="space-y-0.5 border-b border-current/10 pb-2 last:border-b-0">
              <div className="text-[9.5px] font-mono opacity-45">{sz}px</div>
              <div
                style={{ fontFamily: `"${family}", sans-serif`, fontSize: `${sz}px`, lineHeight: 1.25 }}
                className="break-words"
              >
                {sample || "ArtVault 字体预览 0123456789"}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};

const TextPreviewBox: React.FC<{
  url: string;
  relPath: string;
  showToast: (kind: "success" | "info" | "error", text: string) => void;
}> = ({ url, relPath, showToast }) => {
  const [content, setContent] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setTruncated(false);
    setError(null);

    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then((txt) => {
        if (cancelled) return;
        let display = txt;
        if (relPath.toLowerCase().endsWith(".json")) {
          try {
            display = JSON.stringify(JSON.parse(txt), null, 2);
          } catch {
            // keep raw
          }
        }
        if (display.length > 32_000) {
          setContent(display.slice(0, 32_000));
          setTruncated(true);
        } else {
          setContent(display);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      });

    return () => {
      cancelled = true;
    };
  }, [url, relPath]);

  return (
    <div className="w-full h-full flex flex-col bg-bg-base overflow-hidden">
      <div className="px-3 py-1.5 border-b border-border-subtle flex items-center justify-between bg-bg-surface/60">
        <span className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary font-medium">
          <FileCode2 className="w-3.5 h-3.5 text-sky-400" />
          文本内容预览{truncated ? "（已截断前 32KB）" : ""}
        </span>
        {content !== null && (
          <button
            onClick={() => {
              navigator.clipboard.writeText(content);
              showToast("info", "已复制文本内容");
            }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[10px] text-text-secondary cursor-pointer"
          >
            <Copy className="w-2.5 h-2.5" />
            复制
          </button>
        )}
      </div>
      <div className="flex-1 overflow-auto p-3">
        {error ? (
          <div className="text-xs text-rose-400">读取失败：{error}</div>
        ) : content === null ? (
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在读取文件...
          </div>
        ) : (
          <pre className="text-[11px] font-mono text-text-primary whitespace-pre-wrap break-all leading-relaxed select-text">
            {content}
          </pre>
        )}
      </div>
    </div>
  );
};

export const AssetPreviewPanel: React.FC<AssetPreviewPanelProps> = ({
  entry,
  allEntries = [],
  activeProject,
  browserRevSelector,
  latestRevId,
  defaultCanvasBg,
  width,
  panelVisible,
  onWidthChange,
  onClosePanel,
  lightboxOpen,
  onSetLightboxOpen,
  onStepEntry,
  onExportSingle,
  onSyncSingle,
  onPullMetadataBlob,
  onBackfillPsd,
  refreshingPsd,
  onUpdateReview,
  onJumpToDiff,
  onSelectRevision,
  onPlaySpriteSheet,
  onUpdateTags,
  onContextMenu,
  showToast,
}) => {
  const [canvasBg, setCanvasBg] = useState<CanvasBgMode>(
    (defaultCanvasBg as CanvasBgMode) || "checker",
  );
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [previewHeight, setPreviewHeight] = useState<number>(loadInitialPreviewHeight);
  const [resizingVertical, setResizingVertical] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef({ x: 0, y: 0, px: 0, py: 0 });
  const stageMeasure = useMeasuredStage();
  const lbStageMeasure = useMeasuredStage();
  const [showTrimBox, setShowTrimBox] = useState<boolean>(() =>
    loadBoolPref(SLICE_PREF_KEYS.trim, true),
  );
  const [showCrosshair, setShowCrosshair] = useState<boolean>(() =>
    loadBoolPref(SLICE_PREF_KEYS.crosshair, false),
  );
  const [sliceBounds, setSliceBounds] = useState<AlphaBounds | null>(null);
  const [channelMode, setChannelMode] = useState<ChannelViewMode>("rgba");
  const [tileMode, setTileMode] = useState<TilePreviewMode>(1);
  const [eyedropperOn, setEyedropperOn] = useState(false);
  const [pixelSample, setPixelSample] = useState<PixelSample | null>(null);
  const [nineSliceOpen, setNineSliceOpen] = useState(false);
  const [nineSliceSymmetry, setNineSliceSymmetry] = useState<NineSliceSymmetry>("hv");
  const [nineSlicePreviewOpen, setNineSlicePreviewOpen] = useState(false);
  const [rawAiOpen, setRawAiOpen] = useState(false);
  const [rawAiLoading, setRawAiLoading] = useState(false);
  const [rawAiText, setRawAiText] = useState("");
  const [loadedImgEl, setLoadedImgEl] = useState<HTMLImageElement | null>(null);

  const ocrKey = makeOcrAssetKey(activeProject?.id, entry?.sha256, entry?.rel_path);
  const ocrResult = useOcrStore((s) => s.resultsByKey[ocrKey] ?? null);
  const ocrVisible = useOcrStore((s) => !!s.visibleByKey[ocrKey]);
  const ocrLoading = useOcrStore((s) => !!s.loadingByKey[ocrKey]);
  const runOcrForAsset = useOcrStore((s) => s.runOcrForAsset);
  const toggleOcrVisible = useOcrStore((s) => s.toggleVisible);
  const setOcrVisible = useOcrStore((s) => s.setVisible);

  const handleToggleOrRunOcr = (force = false) => {
    if (!activeProject || !entry) return;
    if (!force && ocrResult) {
      toggleOcrVisible(ocrKey);
      return;
    }
    void runOcrForAsset({
      projectId: activeProject.id,
      revisionSelector: browserRevSelector || "latest",
      relPath: entry.rel_path,
      sha256: entry.sha256,
      force,
      showToast,
    });
  };

  useEffect(() => {
    setRawAiOpen(false);
    setRawAiLoading(false);
    setRawAiText("");
  }, [entry?.rel_path, entry?.agent_review?.id]);
  const [nineSlice, setNineSlice] = useState<NineSliceGuides>({
    top: 16,
    right: 16,
    bottom: 16,
    left: 16,
  });
  const previewStageDomRef = useRef<HTMLDivElement | null>(null);
  const lbStageDomRef = useRef<HTMLDivElement | null>(null);
  const bindPreviewStage = React.useCallback(
    (node: HTMLDivElement | null) => {
      previewStageDomRef.current = node;
      stageMeasure.ref(node);
    },
    [stageMeasure.ref],
  );
  const bindLbStage = React.useCallback(
    (node: HTMLDivElement | null) => {
      lbStageDomRef.current = node;
      lbStageMeasure.ref(node);
    },
    [lbStageMeasure.ref],
  );

  const toggleTrimBox = () => {
    setShowTrimBox((prev) => {
      const next = !prev;
      saveBoolPref(SLICE_PREF_KEYS.trim, next);
      return next;
    });
  };
  const toggleCrosshair = () => {
    setShowCrosshair((prev) => {
      const next = !prev;
      saveBoolPref(SLICE_PREF_KEYS.crosshair, next);
      return next;
    });
  };

  const [pulling, setPulling] = useState(false);
  const [exportingHistory, setExportingHistory] = useState(false);
  const [layersExpanded, setLayersExpanded] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [spineViewRawText, setSpineViewRawText] = useState(false);
  const [spineFullscreen, setSpineFullscreen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [history, setHistory] = useState<AssetHistoryPoint[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Lightbox zoom state
  const [lbZoom, setLbZoom] = useState(1);
  const [lbPan, setLbPan] = useState({ x: 0, y: 0 });
  const [lbDragging, setLbDragging] = useState(false);
  const lbDragRef = useRef({ x: 0, y: 0, px: 0, py: 0 });

  // Reset zoom/pan and restore saved/note 9-slice guides when switching entry
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setLbZoom(1);
    setLbPan({ x: 0, y: 0 });
    setLayersExpanded(false);
    setSpineViewRawText(false);
    setSpineFullscreen(false);
    setLoadedImgEl(null);
    if (!entry) return;
    const w = entry.meta.image?.width ?? entry.meta.psd?.width ?? 0;
    const h = entry.meta.image?.height ?? entry.meta.psd?.height ?? 0;
    const fromNote = parseNineSliceFromNote(entry.human_note);
    const fromSaved = loadSavedNineSlice(entry.rel_path);
    const init = fromNote ?? fromSaved ?? defaultNineSliceForSize(w, h);
    setNineSlice(w > 0 && h > 0 ? clampNineSlice(init, w, h) : init);
  }, [entry?.rel_path, entry?.sha256, entry?.human_note]);

  // Load cross-revision history for selected entry
  useEffect(() => {
    if (!activeProject || !entry) {
      setHistory([]);
      return;
    }
    const cacheKey = `${activeProject.id}::${latestRevId ?? ""}::${entry.rel_path}`;
    const cached = historyCache.get(cacheKey);
    if (cached) {
      setHistory(cached);
      return;
    }
    let cancelled = false;
    setHistoryLoading(true);
    api
      .getAssetHistory(activeProject.id, entry.rel_path)
      .then((pts) => {
        if (cancelled) return;
        if (historyCache.size >= 80) {
          const oldestKey = historyCache.keys().next().value;
          if (oldestKey) historyCache.delete(oldestKey);
        }
        historyCache.set(cacheKey, pts);
        setHistory(pts);
      })
      .catch(() => {
        if (!cancelled) setHistory([]);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeProject, entry, latestRevId]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "col-resize";
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(760, Math.max(300, startW + (startX - ev.clientX)));
      onWidthChange(next);
    };
    const onUp = () => {
      document.body.style.cursor = prevCursor;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const savePreviewHeight = (h: number) => {
    setPreviewHeight(h);
    try {
      localStorage.setItem(PREVIEW_HEIGHT_STORAGE_KEY, String(h));
    } catch {
      // ignore
    }
  };

  const startVerticalResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = previewHeight;
    const maxH = Math.max(
      PREVIEW_HEIGHT_MIN + 80,
      (panelRef.current?.clientHeight ?? 800) - 180,
    );
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "row-resize";
    setResizingVertical(true);

    let latestH = startH;
    const onMove = (ev: MouseEvent) => {
      latestH = Math.min(maxH, Math.max(PREVIEW_HEIGHT_MIN, Math.round(startH + (ev.clientY - startY))));
      setPreviewHeight(latestH);
    };
    const onUp = () => {
      document.body.style.cursor = prevCursor;
      setResizingVertical(false);
      savePreviewHeight(latestH);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  if (!entry) {
    if (!panelVisible) return null;
    return (
      <div
        style={{ width }}
        className="shrink-0 bg-bg-surface border-l border-border-subtle flex flex-col items-center justify-center text-xs text-text-muted p-6 relative"
      >
        <div
          onMouseDown={startResize}
          className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-indigo-500/40 transition"
        />
        选择一项资源查看交互预览、元数据与版本演变
      </div>
    );
  }

  const fileName = getFileName(entry.rel_path);
  const imgUrl = entry.preview_key
    ? previewUrl(entry.preview_key)
    : entry.asset_kind === "image" && entry.storage_state !== "metadata_only"
      ? blobUrl(entry.sha256, entry.rel_path)
      : null;
  const isFont = isFontAsset(entry.rel_path) && entry.storage_state !== "metadata_only";
  const spineBundle = resolveSpineBundleForEntry(entry, allEntries);
  const isText = !imgUrl && !isFont && isTextPreviewable(entry);
  const statusBadge = reviewStatusBadge(entry.review_status);
  const imgMeta = entry.meta.image;
  const psdMeta = entry.meta.psd;
  const isAligned4 = imgMeta ? imgMeta.width % 4 === 0 && imgMeta.height % 4 === 0 : false;
  const isEven = imgMeta ? imgMeta.width % 2 === 0 && imgMeta.height % 2 === 0 : false;
  const inlineFitScale =
    computeFittedSliceBox(
      stageMeasure.width,
      stageMeasure.height,
      imgMeta?.width ?? entry.meta.psd?.width ?? 0,
      imgMeta?.height ?? entry.meta.psd?.height ?? 0,
      26,
    )?.fitScale ?? 1;
  const lbFitScale =
    computeFittedSliceBox(
      lbStageMeasure.width,
      lbStageMeasure.height,
      imgMeta?.width ?? entry.meta.psd?.width ?? 0,
      imgMeta?.height ?? entry.meta.psd?.height ?? 0,
      48,
    )?.fitScale ?? 1;

  const handleWheel = (e: React.WheelEvent) => {
    if (!imgUrl) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextZoom = Math.min(10, Math.max(0.15, Number((zoom * factor).toFixed(3))));
    if (previewStageDomRef.current) {
      setPan((p) =>
        zoomAroundCursor(
          zoom,
          nextZoom,
          p,
          e.clientX,
          e.clientY,
          previewStageDomRef.current!.getBoundingClientRect(),
        ),
      );
    }
    setZoom(nextZoom);
  };

  const handlePixelClick = (sample: PixelSample) => {
    navigator.clipboard.writeText(sample.hex).catch(() => {});
    showToast("info", `已复制像素色值 ${sample.hex} @ (${sample.x}, ${sample.y})`);
  };

  const handleNineSliceChange = (next: NineSliceGuides) => {
    setNineSlice(next);
    saveNineSlicePreset(entry.rel_path, next);
  };

  const handleAutoDetectNineSlice = () => {
    if (!loadedImgEl || !imgUrl) {
      showToast("info", "图片尚未加载完成，请稍后再试");
      return;
    }
    const detected = autoDetectNineSlice(loadedImgEl, imgUrl);
    if (!detected) {
      showToast("error", "无法读取图片像素数据");
      return;
    }
    handleNineSliceChange(detected.guides);
    const g = detected.guides;
    showToast(
      "success",
      detected.confident
        ? `已智能定位九宫格：L ${g.left} · B ${g.bottom} · R ${g.right} · T ${g.top}`
        : `已按经验比例预置九宫格：L ${g.left} · B ${g.bottom} · R ${g.right} · T ${g.top}（可直接拖动绿线微调）`,
    );
  };

  const handleCopyUnityNineSlice = () => {
    const txt = formatUnityNineSliceCopy(nineSlice);
    navigator.clipboard.writeText(txt).catch(() => {});
    showToast("success", `已复制 Unity Sprite Border：${txt}`);
  };

  const handleApplyNineSliceToNote = async () => {
    const merged = mergeNineSliceIntoNote(entry.human_note ?? "", nineSlice);
    await onUpdateReview(entry, { human_note: merged });
    showToast("success", `已写入九宫格参数至审核备注：${formatUnityNineSliceTag(nineSlice)}`);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (!imgUrl || e.button !== 0) return;
    setDragging(true);
    dragOriginRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!dragging) return;
    setPan({
      x: dragOriginRef.current.px + (e.clientX - dragOriginRef.current.x),
      y: dragOriginRef.current.py + (e.clientY - dragOriginRef.current.y),
    });
  };

  const handleMouseUp = () => setDragging(false);

  const handleRevealNas = () => {
    if (!activeProject) return;
    const full = buildFullNasPath(activeProject.source_path, entry.rel_path);
    api.revealInExplorer(full, true).catch((err) => showToast("error", String(err)));
  };

  const handlePull = async () => {
    setPulling(true);
    try {
      await onPullMetadataBlob(entry.rel_path);
    } finally {
      setPulling(false);
    }
  };

  const handleExportHistoryPoint = async (pt: AssetHistoryPoint, flat = true) => {
    if (!activeProject) return;
    const revLabel = formatRevSeq(pt.seq_no);
    const outDir = await pickDirectory(`选择导出 ${revLabel} 历史文件的目标目录`);
    if (!outDir) return;
    try {
      const res = await api.exportFiles(
        activeProject.id,
        pt.revision_id,
        [entry.rel_path],
        outDir,
        flat,
      );
      if (res.exported.length > 0) {
        showToast("success", `已导出 ${revLabel} 的 ${fileName} 至 ${res.exported[0].output_path}`);
      } else {
        showToast("info", `${revLabel} 中该文件为仅元数据记录，无法直接导出`);
      }
    } catch (err) {
      showToast("error", `导出 ${revLabel} 失败: ${String(err)}`);
    }
  };

  const exportableHistory = history.filter(
    (pt) => pt.change_type !== "deleted" && pt.storage_state !== "metadata_only",
  );

  const handleExportAllHistoryPoints = async () => {
    if (!activeProject || exportableHistory.length === 0) return;
    const baseDir = await pickDirectory(
      `选择保存目录（将按 ${exportableHistory.map((p) => formatRevSeq(p.seq_no)).join(" / ")} 分目录导出）`,
    );
    if (!baseDir) return;
    setExportingHistory(true);
    let ok = 0;
    const sep = baseDir.endsWith("\\") || baseDir.endsWith("/") ? "" : "\\";
    try {
      for (const pt of exportableHistory) {
        const subDir = `${baseDir}${sep}${formatRevSeq(pt.seq_no)}`;
        const res = await api.exportFiles(
          activeProject.id,
          pt.revision_id,
          [entry.rel_path],
          subDir,
          true,
        );
        if (res.exported.length > 0) ok++;
      }
      showToast("success", `已按版本分目录导出 ${ok} 个历史版本至 ${baseDir}`);
    } catch (err) {
      showToast("error", `批量导出历史版本失败: ${String(err)}`);
    } finally {
      setExportingHistory(false);
    }
  };

  const handleHistoryRowContextMenu = (e: React.MouseEvent, pt: AssetHistoryPoint) => {
    const revLabel = formatRevSeq(pt.seq_no);
    const canExport = pt.change_type !== "deleted" && pt.storage_state !== "metadata_only";
    const ptImgUrl = pt.preview_key
      ? previewUrl(pt.preview_key)
      : entry.asset_kind === "image" && canExport && pt.sha256
        ? blobUrl(pt.sha256, entry.rel_path)
        : null;

    openContextMenu(e, [
      { type: "header", label: `${revLabel} · ${fileName}` },
      ...(canExport
        ? [
            ...(onSyncSingle
              ? [
                  {
                    label: `同步 ${revLabel} 此文件到引擎...`,
                    icon: <Rocket className="w-3.5 h-3.5 text-emerald-400" />,
                    onClick: () => onSyncSingle(entry.rel_path, pt.revision_id),
                  },
                ]
              : []),
            {
              label: `导出 ${revLabel} 此文件（直接存到所选目录）...`,
              icon: <Download className="w-3.5 h-3.5 text-emerald-400" />,
              onClick: () => handleExportHistoryPoint(pt, true),
            },
            {
              label: `导出 ${revLabel} 此文件（保留相对目录层级）...`,
              icon: <Download className="w-3.5 h-3.5" />,
              onClick: () => handleExportHistoryPoint(pt, false),
            },
          ]
        : []),
      ...(ptImgUrl
        ? [
            {
              label: `复制 ${revLabel} 预览图到剪贴板`,
              icon: <Copy className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () =>
                copyImageUrlToClipboard(ptImgUrl)
                  .then(() => showToast("success", `已复制 ${revLabel} 预览图`))
                  .catch((err) => showToast("error", `复制失败: ${String(err)}`)),
            },
          ]
        : []),
      { type: "separator" },
      {
        label: `切换到 ${revLabel} 快照浏览`,
        icon: <History className="w-3.5 h-3.5 text-sky-400" />,
        onClick: () => onSelectRevision(pt.revision_id),
      },
      {
        label: `查看变更对比 (${pt.prev_seq_no ? formatRevSeq(pt.prev_seq_no) : "空库"} → ${revLabel})`,
        icon: <ArrowUpRight className="w-3.5 h-3.5 text-indigo-400" />,
        onClick: () =>
          onJumpToDiff(pt.prev_revision_id ?? "empty", pt.revision_id, entry.rel_path),
      },
    ]);
  };

  return (
    <>
      {panelVisible && (
      <div
        ref={panelRef}
        style={{ width }}
        className="shrink-0 bg-bg-surface border-l border-border-subtle flex flex-col min-h-0 relative select-none"
      >
        {/* Left Drag-Resize Handle */}
        <div
          onMouseDown={startResize}
          title="拖拽调整预览栏宽度"
          className="absolute -left-0.5 top-0 bottom-0 w-1.5 z-20 cursor-col-resize hover:bg-indigo-500/50 transition"
        />

        {/* Header */}
        <div className="px-3.5 py-2.5 border-b border-border-subtle flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className="text-xs font-mono font-semibold text-text-primary truncate select-text"
                title={entry.rel_path}
              >
                {fileName}
              </span>
              {statusBadge && (
                <span
                  className={`shrink-0 px-1.5 py-0.2 rounded-full border text-[10px] font-medium ${statusBadge.className}`}
                >
                  {statusBadge.label}
                </span>
              )}
            </div>
            <div className="text-[10.5px] font-mono text-text-muted truncate mt-0.5 select-text" title={entry.rel_path}>
              {entry.rel_path}
            </div>
            {activeProject &&
              (activeProject.config.target_project_root ||
                (activeProject.config.sync_mappings?.length ?? 0) > 0) && (
                <div
                  className="text-[10px] font-mono text-emerald-300/90 truncate mt-0.5 select-text"
                  title="目标引擎工程映射落盘路径"
                >
                  → {resolveTargetRelPath(entry.rel_path, activeProject.config.sync_mappings)}
                </div>
              )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {spineBundle && isText && (
              <button
                onClick={() => setSpineViewRawText((v) => !v)}
                title={spineViewRawText ? "切回 Spine 实时动画预览" : "查看原始 JSON / Atlas 文本"}
                className="px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[10px] text-text-secondary hover:text-text-primary cursor-pointer"
              >
                {spineViewRawText ? "看动画" : "看文本"}
              </button>
            )}
            {spineBundle && (
              <button
                onClick={() => setSpineFullscreen(true)}
                title="全屏预览 Spine 动画"
                className="p-1 rounded hover:bg-bg-hover text-violet-300 hover:text-violet-200 cursor-pointer"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            )}
            {imgUrl && (
              <button
                onClick={() => onSetLightboxOpen(true)}
                title="全屏看图 (Space)"
                className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              onClick={onClosePanel}
              title="收起预览面板"
              className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Interactive Visual / Font / Text Canvas */}
        <div
          style={{ height: `${previewHeight}px` }}
          className="relative shrink-0 flex flex-col overflow-hidden"
        >
          {imgUrl && (
            <div className="px-2.5 py-1 bg-bg-base/85 border-b border-border-subtle flex items-center justify-between gap-1 text-[10.5px]">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setZoom((z) => Math.max(0.15, Number((z / 1.25).toFixed(2))))}
                  title="缩小"
                  className="p-1 rounded hover:bg-bg-hover text-text-secondary cursor-pointer"
                >
                  <ZoomOut className="w-3 h-3" />
                </button>
                <span
                  className="font-mono text-text-secondary w-10 text-center"
                  title="实际物理像素缩放比例"
                >
                  {Math.round(zoom * inlineFitScale * 100)}%
                </span>
                <button
                  onClick={() => setZoom((z) => Math.min(10, Number((z * 1.25).toFixed(2))))}
                  title="放大"
                  className="p-1 rounded hover:bg-bg-hover text-text-secondary cursor-pointer"
                >
                  <ZoomIn className="w-3 h-3" />
                </button>
                <button
                  onClick={() => {
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  title="适应窗口"
                  className="px-1.5 py-0.5 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
                >
                  适应
                </button>
                <button
                  onClick={() => {
                    setZoom(Math.max(0.15, Math.min(10, Number((1 / Math.max(0.05, inlineFitScale)).toFixed(3)))));
                    setPan({ x: 0, y: 0 });
                  }}
                  title="真实 1:1 物理像素"
                  className="px-1.5 py-0.5 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer font-mono"
                >
                  1:1
                </button>
              </div>

              {/* Slice guides + Alpha + Eyedropper + 4 canvas background swatches */}
              <div className="flex items-center gap-1">
                <button
                  onClick={toggleTrimBox}
                  title="显示非透明实体包围盒与四周透明留白像素"
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition ${
                    showTrimBox
                      ? "bg-amber-500/18 border-amber-400/50 text-amber-300"
                      : "bg-bg-elevated border-border-subtle text-text-muted hover:text-text-primary"
                  }`}
                >
                  <BoxSelect className="w-3 h-3" />
                  实体
                </button>
                <button
                  onClick={toggleCrosshair}
                  title="显示切图中心十字准星（检查图标是否居中）"
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition ${
                    showCrosshair
                      ? "bg-sky-500/18 border-sky-400/50 text-sky-300"
                      : "bg-bg-elevated border-border-subtle text-text-muted hover:text-text-primary"
                  }`}
                >
                  <Crosshair className="w-3 h-3" />
                </button>
                <div
                  className="inline-flex items-center rounded border border-border-subtle bg-bg-elevated p-0.5 text-[9.5px] font-mono"
                  title="切换 RGBA / R / G / B / Alpha 单通道检视"
                >
                  {(
                    [
                      ["rgba", "全", "bg-indigo-600/30 text-indigo-200"],
                      ["r", "R", "bg-rose-500/30 text-rose-200"],
                      ["g", "G", "bg-emerald-500/30 text-emerald-200"],
                      ["b", "B", "bg-sky-500/30 text-sky-200"],
                      ["alpha", "A", "bg-pink-500/30 text-pink-200"],
                    ] as [ChannelViewMode, string, string][]
                  ).map(([ch, lbl, activeCls]) => (
                    <button
                      key={ch}
                      onClick={() => setChannelMode(ch)}
                      className={`px-1 py-0.2 rounded cursor-pointer transition ${
                        channelMode === ch
                          ? activeCls
                          : "text-text-muted hover:text-text-primary"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => setTileMode((m) => (m === 1 ? 2 : m === 2 ? 3 : 1))}
                  title="无缝平铺预览（循环切换 1× / 2×2 / 3×3）"
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition ${
                    tileMode > 1
                      ? "bg-teal-500/20 border-teal-400/55 text-teal-300"
                      : "bg-bg-elevated border-border-subtle text-text-muted hover:text-text-primary"
                  }`}
                >
                  <Repeat className="w-3 h-3" />
                  {tileMode > 1 ? `${tileMode}×` : ""}
                </button>
                {onPlaySpriteSheet && (
                  <button
                    onClick={() => onPlaySpriteSheet(entry)}
                    title="按雪碧图 (Sprite Sheet) 切分播放序列帧动画"
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border bg-bg-elevated border-border-subtle text-text-muted hover:text-indigo-300 hover:border-indigo-400/50 text-[10px] cursor-pointer transition"
                  >
                    <Film className="w-3 h-3" />
                  </button>
                )}
                <button
                  onClick={() => {
                    setEyedropperOn((v) => !v);
                    setPixelSample(null);
                  }}
                  title="像素吸管取色（点击复制 HEX）"
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition ${
                    eyedropperOn
                      ? "bg-cyan-500/20 border-cyan-400/55 text-cyan-300"
                      : "bg-bg-elevated border-border-subtle text-text-muted hover:text-text-primary"
                  }`}
                >
                  <Pipette className="w-3 h-3" />
                </button>
                <button
                  onClick={() => setNineSliceOpen((v) => !v)}
                  title="开启/关闭交互式九宫格编辑（支持画布拖线、智能识别与拉伸预览）"
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition ${
                    nineSliceOpen
                      ? "bg-emerald-500/20 border-emerald-400/55 text-emerald-300"
                      : "bg-bg-elevated border-border-subtle text-text-muted hover:text-text-primary"
                  }`}
                >
                  <Grid3X3 className="w-3 h-3" />
                </button>
                <button
                  onClick={() => handleToggleOrRunOcr(false)}
                  disabled={ocrLoading}
                  title="PP-OCRv5 标注图文字识别并偏移叠层对比（右键图片也可触发）"
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition ${
                    ocrVisible || ocrLoading
                      ? "bg-emerald-500/25 border-emerald-400/60 text-emerald-200"
                      : "bg-bg-elevated border-border-subtle text-text-muted hover:text-emerald-300"
                  }`}
                >
                  {ocrLoading ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <ScanText className="w-3 h-3" />
                  )}
                  <span>OCR</span>
                </button>
                <div className="h-3.5 w-px bg-border-subtle mx-0.5" />
                {(
                  [
                    ["checker", "切图内棋盘格", "checkerboard-bg"],
                    ["dark", "切图内纯黑底", "bg-neutral-950"],
                    ["gray", "切图内中灰底", "bg-neutral-500"],
                    ["light", "切图内纯白底", "bg-white"],
                  ] as [CanvasBgMode, string, string][]
                ).map(([bg, label, cls]) => (
                  <button
                    key={bg}
                    onClick={() => setCanvasBg(bg)}
                    title={label}
                    className={`w-4 h-4 rounded border cursor-pointer ${cls} ${
                      canvasBg === bg
                        ? "border-indigo-400 ring-1 ring-indigo-400"
                        : "border-border-strong/70"
                    }`}
                  />
                ))}
              </div>
            </div>
          )}

          {imgUrl && (ocrVisible || ocrLoading) && (
            <OcrOverlayControlBar
              result={ocrResult}
              loading={ocrLoading}
              compact
              onRefresh={() => handleToggleOrRunOcr(true)}
              onClose={() => setOcrVisible(ocrKey, false)}
              onCopyAll={(txt) => {
                navigator.clipboard.writeText(txt);
                showToast("info", `已复制全部 ${ocrResult?.lines.length ?? 0} 行 OCR 文字`);
              }}
              onCopyLine={(txt) => showToast("info", `已复制：${txt.slice(0, 40)}`)}
            />
          )}

          {imgUrl ? (
            <div
              ref={bindPreviewStage}
              onWheel={handleWheel}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={() => {
                handleMouseUp();
                setPixelSample(null);
              }}
              onDoubleClick={() => onSetLightboxOpen(true)}
              onContextMenu={(e) => onContextMenu(e, entry)}
              title="滚轮光标缩放 · 拖拽平移 · 双击或按 Space 全屏看图"
              className={`relative flex-1 flex items-center justify-center overflow-hidden p-4 bg-[#101219] ${
                eyedropperOn ? "cursor-crosshair" : dragging ? "cursor-grabbing" : "cursor-grab"
              }`}
            >
              <SliceCanvasBox
                src={imgUrl}
                alt={entry.rel_path}
                canvasBg={canvasBg}
                stageWidth={stageMeasure.width}
                stageHeight={stageMeasure.height}
                knownWidth={imgMeta?.width ?? entry.meta.psd?.width}
                knownHeight={imgMeta?.height ?? entry.meta.psd?.height}
                zoom={zoom}
                pan={pan}
                pixelated={zoom * inlineFitScale >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCrosshair}
                channelMode={channelMode}
                tileMode={tileMode}
                nineSlice={nineSliceOpen ? nineSlice : null}
                nineSliceSymmetry={nineSliceSymmetry}
                onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
                onImageReady={setLoadedImgEl}
                eyedropperActive={eyedropperOn}
                onPixelHover={setPixelSample}
                onPixelClick={handlePixelClick}
                paddingPx={26}
                onBoundsReady={setSliceBounds}
              >
                <OcrCanvasOverlay
                  result={ocrResult}
                  loading={ocrLoading}
                  visible={ocrVisible || ocrLoading}
                  zoom={zoom}
                  fitScale={inlineFitScale}
                  onCopyLine={(txt) => showToast("info", `已复制：${txt.slice(0, 40)}`)}
                />
              </SliceCanvasBox>
              {nineSliceOpen && nineSlicePreviewOpen && loadedImgEl && (
                <NineSliceStretchPreview
                  image={loadedImgEl}
                  guides={nineSlice}
                  canvasBg={canvasBg}
                  onClose={() => setNineSlicePreviewOpen(false)}
                />
              )}
              <SliceMetricsHud
                width={imgMeta?.width ?? entry.meta.psd?.width}
                height={imgMeta?.height ?? entry.meta.psd?.height}
                bounds={sliceBounds}
                showTrimBox={showTrimBox}
                pixelSample={pixelSample}
                channelMode={channelMode}
                tileMode={tileMode}
              />
            </div>
          ) : spineBundle && !spineViewRawText ? (
            <SpinePreviewCanvas
              bundle={spineBundle}
              defaultBg={canvasBg}
              compact
              onExpandFullscreen={() => setSpineFullscreen(true)}
              onToast={showToast}
            />
          ) : isFont ? (
            <FontPreviewBox
              url={blobUrl(entry.sha256, entry.rel_path)}
              fileName={fileName}
            />
          ) : entry.storage_state !== "metadata_only" &&
            (entry.asset_kind === "audio" || isAudioAsset(entry.rel_path)) ? (
            <div className="flex-1 bg-bg-base/80 flex flex-col items-center justify-center p-5 gap-3 text-center">
              <div className="w-12 h-12 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
                <Music className="w-6 h-6 text-indigo-400" />
              </div>
              <div className="text-xs font-mono text-text-primary truncate max-w-full">
                {fileName}
              </div>
              {entry.meta.audio && (
                <div className="text-[11px] font-mono text-text-muted">
                  {entry.meta.audio.format.toUpperCase()}
                  {entry.meta.audio.sample_rate ? ` · ${entry.meta.audio.sample_rate} Hz` : ""}
                  {entry.meta.audio.channels ? ` · ${entry.meta.audio.channels}ch` : ""}
                  {entry.meta.audio.duration_secs != null
                    ? ` · ${entry.meta.audio.duration_secs.toFixed(2)}s`
                    : ""}
                </div>
              )}
              <audio
                key={entry.sha256}
                controls
                preload="metadata"
                src={blobUrl(entry.sha256, entry.rel_path)}
                className="w-full max-w-sm mt-1"
              />
            </div>
          ) : entry.storage_state !== "metadata_only" && isVideoAsset(entry.rel_path) ? (
            <div className="flex-1 bg-neutral-950 flex flex-col items-center justify-center p-2 gap-1.5 overflow-hidden">
              <div className="w-full flex items-center gap-1.5 px-1 text-[10.5px] text-zinc-300">
                <Video className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span className="font-mono truncate">{fileName}</span>
              </div>
              <video
                key={entry.sha256}
                controls
                preload="metadata"
                src={blobUrl(entry.sha256, entry.rel_path)}
                className="w-full flex-1 min-h-0 object-contain rounded"
              />
            </div>
          ) : isText ? (
            <TextPreviewBox
              url={blobUrl(entry.sha256, entry.rel_path)}
              relPath={entry.rel_path}
              showToast={showToast}
            />
          ) : entry.storage_state === "metadata_only" ? (
            <div
              onContextMenu={(e) => onContextMenu(e, entry)}
              className="flex-1 checkerboard-bg flex items-center justify-center p-4"
            >
              <div className="text-center text-xs text-text-muted space-y-2.5">
                <Database className="w-8 h-8 mx-auto text-violet-400" />
                <div>仅元数据记录（未占用本地仓库体积）</div>
                <div className="flex items-center justify-center gap-2">
                  {isPsdAsset(entry) && (
                    <button
                      onClick={onBackfillPsd}
                      disabled={refreshingPsd}
                      className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium cursor-pointer"
                    >
                      {refreshingPsd ? "解析中..." : "生成 PSD 预览"}
                    </button>
                  )}
                  <button
                    onClick={handlePull}
                    disabled={pulling}
                    className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    {pulling ? <Loader2 className="w-3 h-3 animate-spin" /> : <DownloadCloud className="w-3 h-3" />}
                    补拉完整原文件
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div
              onContextMenu={(e) => onContextMenu(e, entry)}
              className="flex-1 bg-bg-base/70 flex flex-col items-center justify-center p-4 text-center text-xs text-text-muted gap-2"
            >
              <FileQuestion className="w-9 h-9 text-text-muted/70" />
              <div className="font-mono text-[11px]">{entry.mime_type}</div>
              <div className="text-[10.5px] text-text-muted/80">暂不支持此二进制格式内联预览</div>
            </div>
          )}
        </div>

        {/* Horizontal Drag-Resize Splitter between Preview Canvas and Metadata Details */}
        {imgUrl && nineSliceOpen && (
          <NineSliceControlBar
            guides={nineSlice}
            width={imgMeta?.width ?? entry.meta.psd?.width ?? loadedImgEl?.naturalWidth ?? 0}
            height={imgMeta?.height ?? entry.meta.psd?.height ?? loadedImgEl?.naturalHeight ?? 0}
            symmetry={nineSliceSymmetry}
            previewOpen={nineSlicePreviewOpen}
            onSymmetryChange={setNineSliceSymmetry}
            onChange={handleNineSliceChange}
            onAutoDetect={handleAutoDetectNineSlice}
            onTogglePreview={() => setNineSlicePreviewOpen((v) => !v)}
            onCopyUnity={handleCopyUnityNineSlice}
            onApplyToNote={handleApplyNineSliceToNote}
            compact
          />
        )}
        <div
          onMouseDown={startVerticalResize}
          onDoubleClick={() => savePreviewHeight(PREVIEW_HEIGHT_DEFAULT)}
          title="上下拖拽调整预览区高度（双击复位默认高度）"
          className={`group h-2 shrink-0 cursor-row-resize flex items-center justify-center border-y transition ${
            resizingVertical
              ? "bg-indigo-500/25 border-indigo-500/60"
              : "bg-bg-base/70 border-border-subtle hover:bg-indigo-500/15 hover:border-indigo-500/45"
          }`}
        >
          <div
            className={`w-10 h-1 rounded-full transition ${
              resizingVertical
                ? "bg-indigo-400"
                : "bg-border-strong group-hover:bg-indigo-400"
            }`}
          />
        </div>

        {/* Scrollable Details: Metadata + Review/Notes + PSD Layers + Lint + Cross-Revision History */}
        <div className="flex-1 overflow-y-auto divide-y divide-border-subtle/70">
          {/* Metadata Grid */}
          <div className="p-3 space-y-2 text-[11px]">
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
              <div>
                <div className="text-[10px] text-text-muted">分辨率 / 类型</div>
                <div className="font-mono text-text-primary flex items-center gap-1.5 mt-0.5">
                  {imgMeta ? (
                    <>
                      <span>
                        {imgMeta.width}×{imgMeta.height}
                      </span>
                      {isAligned4 ? (
                        <span className="px-1 py-0.2 rounded bg-emerald-500/15 text-emerald-300 text-[9.5px]">
                          4×对齐
                        </span>
                      ) : isEven ? (
                        <span className="px-1 py-0.2 rounded bg-amber-500/15 text-amber-300 text-[9.5px]">
                          仅偶数
                        </span>
                      ) : (
                        <span className="px-1 py-0.2 rounded bg-rose-500/15 text-rose-300 text-[9.5px]">
                          非偶数
                        </span>
                      )}
                    </>
                  ) : (
                    <span>{entry.asset_kind}</span>
                  )}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-text-muted">文件大小</div>
                <div className="font-mono text-text-primary mt-0.5">
                  {formatBytes(entry.size)}
                  {entry.storage_state === "metadata_only" && (
                    <span className="ml-1 text-[9.5px] text-violet-300">(仅元数据)</span>
                  )}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-text-muted">源修改时间</div>
                <div className="font-mono text-text-secondary mt-0.5">
                  {formatDateTime(entry.source_mtime_ms)}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-text-muted">内容指纹 (SHA-256)</div>
                <div className="font-mono text-text-secondary mt-0.5 flex items-center gap-1">
                  <span>#{entry.sha256.slice(0, 12)}</span>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(entry.sha256);
                      showToast("info", "已复制 SHA-256 指纹");
                    }}
                    title="复制完整指纹"
                    className="text-text-muted hover:text-text-primary cursor-pointer"
                  >
                    <Copy className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>
              {imgMeta?.transparent_margin_pct != null && (
                <div>
                  <div className="text-[10px] text-text-muted">透明留白占比</div>
                  <div className="font-mono text-text-secondary mt-0.5">
                    {imgMeta.transparent_margin_pct.toFixed(1)}%
                  </div>
                </div>
              )}
              {imgMeta && (
                <div>
                  <div className="text-[10px] text-text-muted">色彩通道</div>
                  <div className="font-mono text-text-secondary mt-0.5">
                    {imgMeta.color_type} {imgMeta.has_alpha ? "· Alpha" : ""}
                  </div>
                </div>
              )}
            </div>

            {/* Dominant Colors Palette */}
            {imgMeta?.dominant_colors && imgMeta.dominant_colors.length > 0 && (
              <div className="pt-1.5 flex items-center gap-1.5 flex-wrap">
                <span className="text-[10px] text-text-muted">主色调:</span>
                {imgMeta.dominant_colors.map((hex) => (
                  <button
                    key={hex}
                    onClick={() => {
                      navigator.clipboard.writeText(hex).catch(() => {});
                      showToast("info", `已复制主色色值 ${hex}`);
                    }}
                    title={`点击复制 ${hex}`}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-bg-base border border-border-subtle hover:border-indigo-500/50 font-mono text-[10px] text-text-secondary cursor-pointer"
                  >
                    <span
                      style={{ backgroundColor: hex }}
                      className="w-2.5 h-2.5 rounded-full border border-white/25"
                    />
                    {hex}
                  </button>
                ))}
              </div>
            )}

            {/* Single-Asset Semantic Tags */}
            {onUpdateTags && (
              <div className="pt-1.5 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-text-muted inline-flex items-center gap-1">
                    <Tag className="w-3 h-3 text-indigo-400" />
                    资产语义标签
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {(entry.tags ?? []).map((t) => (
                    <span
                      key={t}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 text-[10px]"
                    >
                      #{t}
                      <button
                        onClick={() =>
                          onUpdateTags(
                            entry,
                            (entry.tags ?? []).filter((x) => x !== t),
                          )
                        }
                        title="移除标签"
                        className="hover:text-rose-300 cursor-pointer"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  ))}
                  <div className="inline-flex items-center gap-1 bg-bg-base border border-border-subtle rounded-full px-2 py-0.5">
                    <input
                      value={tagDraft}
                      onChange={(e) => setTagDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && tagDraft.trim()) {
                          const next = Array.from(
                            new Set([...(entry.tags ?? []), tagDraft.trim().replace(/^#+/, "")]),
                          );
                          setTagDraft("");
                          onUpdateTags(entry, next);
                        }
                      }}
                      placeholder="+ 标签 (Enter)"
                      className="w-20 bg-transparent text-[10px] text-text-primary placeholder:text-text-muted focus:outline-none"
                    />
                    {tagDraft.trim() && (
                      <button
                        onClick={() => {
                          const next = Array.from(
                            new Set([...(entry.tags ?? []), tagDraft.trim().replace(/^#+/, "")]),
                          );
                          setTagDraft("");
                          onUpdateTags(entry, next);
                        }}
                        className="text-indigo-400 hover:text-indigo-200 cursor-pointer"
                      >
                        <Plus className="w-2.5 h-2.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Review State, Notes, Unity Sync Path & Agent Verdict */}
          <div className="p-3 space-y-2 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="font-medium text-text-secondary">审核与同步状态</span>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => onUpdateReview(entry, { status: "approved" })}
                  title="标记为已放行"
                  className={`px-1.5 py-0.5 rounded border text-[10px] inline-flex items-center gap-0.5 cursor-pointer ${
                    entry.review_status === "approved"
                      ? REVIEW_STATUS_TOKENS.approved.activeBtnClass
                      : "bg-bg-base border-border-subtle text-text-secondary hover:text-sky-300"
                  }`}
                >
                  <CheckCircle2 className="w-2.5 h-2.5" />
                  放行
                </button>
                <button
                  onClick={() => onUpdateReview(entry, { status: "rejected" })}
                  title="标记为已打回返修"
                  className={`px-1.5 py-0.5 rounded border text-[10px] inline-flex items-center gap-0.5 cursor-pointer ${
                    entry.review_status === "rejected"
                      ? REVIEW_STATUS_TOKENS.rejected.activeBtnClass
                      : "bg-bg-base border-border-subtle text-text-secondary hover:text-rose-300"
                  }`}
                >
                  <RotateCcw className="w-2.5 h-2.5" />
                  打回
                </button>
                <button
                  onClick={() => onUpdateReview(entry, { status: "synced" })}
                  title="标记为已同步"
                  className={`px-1.5 py-0.5 rounded border text-[10px] inline-flex items-center gap-0.5 cursor-pointer ${
                    entry.review_status === "synced"
                      ? REVIEW_STATUS_TOKENS.synced.activeBtnClass
                      : "bg-bg-base border-border-subtle text-text-secondary hover:text-emerald-300"
                  }`}
                >
                  <CheckCheck className="w-2.5 h-2.5" />
                  已同步
                </button>
                <button
                  onClick={() => onUpdateReview(entry, { status: "ignored" })}
                  title="标记为已忽略"
                  className={`px-1.5 py-0.5 rounded border text-[10px] inline-flex items-center gap-0.5 cursor-pointer ${
                    entry.review_status === "ignored"
                      ? REVIEW_STATUS_TOKENS.ignored.activeBtnClass
                      : "bg-bg-base border-border-subtle text-text-secondary hover:text-zinc-200"
                  }`}
                >
                  <XCircle className="w-2.5 h-2.5" />
                  忽略
                </button>
                {entry.review_status && entry.review_status !== "pending" && (
                  <button
                    onClick={() => onUpdateReview(entry, { status: "pending" })}
                    title="重置为待审"
                    className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            </div>

            {entry.human_note && (
              <div className="px-2 py-1.5 rounded-lg bg-bg-base border border-border-subtle text-[10.5px] text-text-secondary">
                <span className="text-text-muted">人工备注：</span>
                {entry.human_note}
              </div>
            )}

            {(entry.consumer_note || entry.last_consumer_note) && (
              <div className="px-2 py-1.5 rounded-lg bg-sky-500/8 border border-sky-500/25 text-[10.5px] text-sky-200 font-mono break-all">
                <span className="text-sky-400 font-sans">Unity 同步记录：</span>
                {entry.consumer_note || entry.last_consumer_note}
              </div>
            )}

            {entry.agent_review && (
              <div className="px-2.5 py-2 rounded-lg bg-violet-500/10 border border-violet-500/30 space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px]">
                  <span className="inline-flex items-center gap-1 font-medium text-violet-300">
                    <Bot className="w-3 h-3" />
                    AI 审核 ({entry.agent_review.tool})
                  </span>
                  <span className="font-mono text-[10px] text-text-muted">
                    {entry.agent_review.verdict} · {entry.agent_review.risk}
                  </span>
                </div>
                <div className="text-[10.5px] text-text-secondary leading-relaxed">
                  {entry.agent_review.summary}
                </div>
                {entry.agent_review.findings.length > 0 && (
                  <ul className="space-y-0.5 text-[10px] text-text-secondary/90 pl-3 list-disc">
                    {entry.agent_review.findings.map((f, idx) => (
                      <li key={idx}>{f}</li>
                    ))}
                  </ul>
                )}
                {(entry.agent_review.has_raw_output || entry.agent_review.raw_output) && (
                  <div className="pt-0.5">
                    <button
                      onClick={async () => {
                        if (rawAiOpen) {
                          setRawAiOpen(false);
                          return;
                        }
                        setRawAiOpen(true);
                        if (entry.agent_review?.raw_output) {
                          setRawAiText(entry.agent_review.raw_output);
                          return;
                        }
                        if (!entry.agent_review) return;
                        setRawAiLoading(true);
                        try {
                          const txt = await api.getAgentReviewRawOutput(entry.agent_review.id);
                          setRawAiText(txt);
                        } catch (e) {
                          setRawAiText(`读取失败: ${String(e)}`);
                        } finally {
                          setRawAiLoading(false);
                        }
                      }}
                      className="text-[10px] text-indigo-400 hover:text-indigo-300 cursor-pointer"
                    >
                      {rawAiOpen ? "收起原始模型输出" : "查看原始模型输出（诊断排障）"}
                    </button>
                    {rawAiOpen && (
                      <div className="mt-1">
                        {rawAiLoading ? (
                          <div className="text-[10px] text-text-muted py-1">正在加载原始输出...</div>
                        ) : (
                          <pre className="max-h-40 overflow-auto rounded bg-bg-base/90 border border-border-subtle p-2 text-[10px] font-mono text-text-secondary whitespace-pre-wrap break-all select-text">
                            {rawAiText || "(无原始输出)"}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* PSD Layer Info */}
          {psdMeta && psdMeta.layer_count > 0 && (
            <div className="p-3 bg-sky-500/6 text-[11px] text-sky-300 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium flex items-center gap-1">
                  <Layers className="w-3.5 h-3.5" />
                  PSD · {psdMeta.color_mode} {psdMeta.depth}-bit · {psdMeta.layer_count} 图层
                </span>
                {psdMeta.layer_names.length > 12 && (
                  <button
                    onClick={() => setLayersExpanded((v) => !v)}
                    className="text-[10px] text-sky-400 hover:underline cursor-pointer"
                  >
                    {layersExpanded ? "收起" : `展开全部 (${psdMeta.layer_names.length})`}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1 max-h-32 overflow-y-auto">
                {(layersExpanded ? psdMeta.layer_names : psdMeta.layer_names.slice(0, 12)).map(
                  (l, i) => (
                    <span
                      key={i}
                      className="px-1.5 py-0.5 rounded bg-bg-elevated text-text-secondary font-mono text-[10px]"
                    >
                      {l}
                    </span>
                  ),
                )}
              </div>
            </div>
          )}

          {/* Spine Skeleton / Atlas Metadata */}
          {entry.meta.spine && (
            <div className="p-3 bg-violet-500/8 text-[11px] text-violet-200 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium flex items-center gap-1.5 text-violet-300">
                  <Sparkles className="w-3.5 h-3.5" />
                  Spine 资产详查
                  {entry.meta.spine.spine_version && (
                    <span className="px-1.5 py-0.2 rounded bg-violet-500/20 border border-violet-400/35 font-mono text-[9.5px]">
                      v{entry.meta.spine.spine_version}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-1.5 font-mono text-[10px] text-violet-300/90">
                  {entry.meta.spine.atlas_pages.length > 0 && (
                    <span>{entry.meta.spine.atlas_pages.length} 页图集</span>
                  )}
                  {(entry.meta.spine.region_count ?? 0) > 0 && (
                    <span>{entry.meta.spine.region_count} 切片</span>
                  )}
                  {(entry.meta.spine.bone_count ?? 0) > 0 && (
                    <span>{entry.meta.spine.bone_count} 骨骼</span>
                  )}
                  {(entry.meta.spine.slot_count ?? 0) > 0 && (
                    <span>{entry.meta.spine.slot_count} 插槽</span>
                  )}
                </div>
              </div>
              {entry.meta.spine.atlas_pages.length > 0 && (
                <div className="space-y-0.5">
                  <div className="text-[10px] text-text-muted">引用图集页 (Pages)</div>
                  <div className="flex flex-wrap gap-1">
                    {entry.meta.spine.atlas_pages.map((p, i) => (
                      <span
                        key={i}
                        className="px-1.5 py-0.5 rounded bg-bg-elevated text-text-secondary font-mono text-[10px]"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {(entry.meta.spine.skin_names?.length ?? 0) > 0 && (
                <div className="space-y-0.5">
                  <div className="text-[10px] text-text-muted">
                    皮肤列表 ({entry.meta.spine.skin_names!.length})
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {entry.meta.spine.skin_names!.map((s, i) => (
                      <span
                        key={i}
                        className="px-1.5 py-0.5 rounded bg-bg-elevated text-sky-300 font-mono text-[10px]"
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {(entry.meta.spine.animation_names?.length ?? 0) > 0 && (
                <div className="space-y-0.5">
                  <div className="text-[10px] text-text-muted">
                    动作列表 ({entry.meta.spine.animation_names!.length})
                  </div>
                  <div className="flex flex-wrap gap-1 max-h-28 overflow-y-auto">
                    {entry.meta.spine.animation_names!.map((a, i) => (
                      <span
                        key={i}
                        className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-400/25 text-violet-200 font-mono text-[10px]"
                      >
                        {a}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Lint Warnings */}
          {entry.lint_warnings.length > 0 && (
            <div className="p-3 bg-amber-500/8 text-[11px] text-amber-200 space-y-1">
              <div className="font-medium flex items-center gap-1 text-amber-300">
                <ShieldAlert className="w-3.5 h-3.5" />
                切图体检告警 ({entry.lint_warnings.length})
              </div>
              {entry.lint_warnings.map((w, i) => (
                <div key={i} className="text-[10.5px] leading-relaxed">
                  • {w.message}
                </div>
              ))}
            </div>
          )}

          {/* Cross-Revision Single File History */}
          <div className="p-3 space-y-2 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <button
                onClick={() => setHistoryOpen((v) => !v)}
                className="flex-1 flex items-center gap-1.5 text-left cursor-pointer"
              >
                <span className="font-medium text-text-secondary inline-flex items-center gap-1.5">
                  <History className="w-3.5 h-3.5 text-indigo-400" />
                  单文件版本演变 ({history.length})
                </span>
              </button>
              <div className="flex items-center gap-2 shrink-0">
                {exportableHistory.length > 1 && (
                  <button
                    onClick={handleExportAllHistoryPoints}
                    disabled={exportingHistory}
                    title="按版本号子目录（如 r002/、r003/）一次性导出该文件的全部历史版本"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600/15 hover:bg-emerald-600/30 disabled:opacity-50 border border-emerald-500/35 text-emerald-300 text-[10px] font-medium cursor-pointer"
                  >
                    {exportingHistory ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <Download className="w-2.5 h-2.5" />
                    )}
                    导全部版本
                  </button>
                )}
                <button
                  onClick={() => setHistoryOpen((v) => !v)}
                  className="text-[10px] text-text-muted hover:text-text-primary cursor-pointer"
                >
                  {historyOpen ? "收起" : "展开"}
                </button>
              </div>
            </div>

            {historyOpen && (
              <div className="space-y-1.5">
                {historyLoading ? (
                  <div className="flex items-center gap-1.5 text-[10.5px] text-text-muted py-1">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    加载演变记录...
                  </div>
                ) : history.length === 0 ? (
                  <div className="text-[10.5px] text-text-muted">暂无跨版本变更记录</div>
                ) : (
                  history.map((pt) => {
                    const badgeColor =
                      pt.change_type === "added"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : pt.change_type === "modified"
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-rose-500/20 text-rose-300";
                    const changeText =
                      pt.change_type === "added"
                        ? "新增"
                        : pt.change_type === "modified"
                          ? "修改"
                          : "删除";
                    const canExport =
                      pt.change_type !== "deleted" && pt.storage_state !== "metadata_only";
                    const isCurrentContent = Boolean(pt.sha256 && pt.sha256 === entry.sha256);
                    return (
                      <div
                        key={pt.revision_id}
                        onContextMenu={(e) => handleHistoryRowContextMenu(e, pt)}
                        className={`p-2 rounded-lg border flex items-center justify-between gap-2 transition ${
                          isCurrentContent
                            ? "bg-indigo-950/25 border-indigo-500/35"
                            : "bg-bg-base/80 border-border-subtle hover:border-border-strong"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono font-semibold text-text-primary">
                              {formatRevSeq(pt.seq_no)}
                            </span>
                            <span className={`px-1.5 py-0.2 rounded text-[9.5px] font-medium ${badgeColor}`}>
                              {changeText}
                            </span>
                            {isCurrentContent && (
                              <span className="px-1 py-0.2 rounded bg-indigo-500/20 text-indigo-300 text-[9px]">
                                当前
                              </span>
                            )}
                            {pt.width && pt.height && (
                              <span className="text-[10px] font-mono text-text-muted">
                                {pt.width}×{pt.height}
                              </span>
                            )}
                            {pt.size != null && (
                              <span className="text-[10px] font-mono text-text-muted">
                                {formatBytes(pt.size)}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-text-muted truncate mt-0.5">
                            {pt.revision_note || formatDateTime(pt.revision_created_at)}
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {canExport && (
                            <button
                              onClick={() => handleExportHistoryPoint(pt, true)}
                              title={`直接导出 ${formatRevSeq(pt.seq_no)} 的此文件（右键可选保留目录层级）`}
                              className="inline-flex items-center gap-0.5 px-2 py-1 rounded-md bg-emerald-600/15 hover:bg-emerald-600/30 border border-emerald-500/35 text-emerald-300 text-[10px] font-medium cursor-pointer"
                            >
                              <Download className="w-2.5 h-2.5" />
                              导出
                            </button>
                          )}
                          <button
                            onClick={() =>
                              onJumpToDiff(
                                pt.prev_revision_id ?? "empty",
                                pt.revision_id,
                                entry.rel_path,
                              )
                            }
                            title={`跳转到变更对比：${
                              pt.prev_seq_no ? formatRevSeq(pt.prev_seq_no) : "空库"
                            } → ${formatRevSeq(pt.seq_no)}`}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded-md bg-indigo-600/15 hover:bg-indigo-600/30 border border-indigo-500/35 text-indigo-300 text-[10px] font-medium cursor-pointer"
                          >
                            看 Diff
                            <ArrowUpRight className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>

        {/* Bottom Action Bar */}
        <div className="p-2.5 border-t border-border-subtle bg-bg-surface space-y-1.5">
          <div className="flex items-center gap-1.5">
            {entry.storage_state === "metadata_only" ? (
              <button
                onClick={handlePull}
                disabled={pulling}
                className="flex-1 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {pulling ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <DownloadCloud className="w-3.5 h-3.5" />
                )}
                从 NAS 补拉原文件
              </button>
            ) : (
              <>
                {onSyncSingle && (
                  <button
                    onClick={() => onSyncSingle(entry.rel_path)}
                    title="按项目引擎映射规则将此文件直接同步到目标 Unity 工程"
                    className="flex-1 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Rocket className="w-3.5 h-3.5" />
                    同步到引擎
                  </button>
                )}
                <button
                  onClick={() => onExportSingle(entry.rel_path)}
                  className="flex-1 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  导出此文件
                </button>
              </>
            )}

            <button
              onClick={handleRevealNas}
              title="在资源管理器中定位 NAS 源文件"
              className="p-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>

            {imgUrl && (
              <button
                onClick={() =>
                  copyImageUrlToClipboard(imgUrl)
                    .then(() => showToast("success", "已复制预览图到剪贴板"))
                    .catch((err) => showToast("error", `复制失败: ${String(err)}`))
                }
                title="复制预览图到剪贴板"
                className="p-2 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            )}

            {isPsdAsset(entry) && !entry.preview_key && (
              <button
                onClick={onBackfillPsd}
                disabled={refreshingPsd}
                title="补生成 PSD 预览"
                className="p-2 rounded-lg bg-sky-600/20 hover:bg-sky-600/35 border border-sky-500/40 text-sky-300 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
      )}

      {/* Fullscreen Spine Live Animation Modal */}
      {spineFullscreen && spineBundle && (
        <div
          className="fixed inset-0 z-50 bg-black/88 backdrop-blur-sm flex flex-col p-5"
          onClick={() => setSpineFullscreen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex-1 min-h-0 rounded-2xl border border-white/15 overflow-hidden flex flex-col shadow-2xl bg-[#101219]"
          >
            <div className="px-4 py-2 bg-neutral-950/90 border-b border-white/10 flex items-center justify-between gap-3 text-xs text-white">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono font-semibold truncate">{spineBundle.skeletonRelPath}</span>
                <span className="text-[11px] font-mono text-white/55 truncate">
                  图集: {spineBundle.atlasRelPath}
                </span>
              </div>
              <button
                onClick={() => setSpineFullscreen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer shrink-0"
                title="关闭全屏 Spine 预览"
              >
                <Minimize2 className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0">
              <SpinePreviewCanvas
                bundle={spineBundle}
                defaultBg={canvasBg}
                onToast={showToast}
              />
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen QuickLook Lightbox */}
      {lightboxOpen && imgUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/88 backdrop-blur-sm flex flex-col select-none"
          onClick={() => onSetLightboxOpen(false)}
        >
          {/* Top HUD */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="px-4 py-2.5 bg-neutral-950/90 border-b border-white/10 flex items-center justify-between gap-4 text-xs text-white"
          >
            <div className="min-w-0 flex items-center gap-2.5">
              <span className="font-mono font-semibold truncate">{entry.rel_path}</span>
              {imgMeta && (
                <span className="px-2 py-0.5 rounded bg-white/10 font-mono text-[11px] shrink-0">
                  {imgMeta.width}×{imgMeta.height}
                </span>
              )}
              <span className="text-white/60 font-mono text-[11px] shrink-0">
                {formatBytes(entry.size)}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <div className="flex items-center gap-1 bg-white/10 rounded-lg px-2 py-1">
                <button
                  onClick={() => setLbZoom((z) => Math.max(0.15, Number((z / 1.25).toFixed(2))))}
                  className="p-0.5 hover:text-indigo-300 cursor-pointer"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <span className="font-mono w-11 text-center">
                  {Math.round(lbZoom * lbFitScale * 100)}%
                </span>
                <button
                  onClick={() => setLbZoom((z) => Math.min(10, Number((z * 1.25).toFixed(2))))}
                  className="p-0.5 hover:text-indigo-300 cursor-pointer"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => {
                    setLbZoom(1);
                    setLbPan({ x: 0, y: 0 });
                  }}
                  className="px-1.5 text-[11px] text-white/75 hover:text-white cursor-pointer"
                >
                  适应
                </button>
                <button
                  onClick={() => {
                    setLbZoom(Math.max(0.15, Math.min(10, Number((1 / Math.max(0.05, lbFitScale)).toFixed(3)))));
                    setLbPan({ x: 0, y: 0 });
                  }}
                  className="px-1.5 text-[11px] font-mono text-white/75 hover:text-white cursor-pointer"
                >
                  1:1
                </button>
              </div>

              <button
                onClick={toggleTrimBox}
                title="显示非透明实体包围盒与四周透明留白"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  showTrimBox
                    ? "bg-amber-500/20 border-amber-400/50 text-amber-300"
                    : "bg-white/10 border-white/15 text-white/75 hover:text-white"
                }`}
              >
                <BoxSelect className="w-3.5 h-3.5" />
                实体框
              </button>
              <button
                onClick={toggleCrosshair}
                title="显示中心十字准星"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  showCrosshair
                    ? "bg-sky-500/20 border-sky-400/50 text-sky-300"
                    : "bg-white/10 border-white/15 text-white/75 hover:text-white"
                }`}
              >
                <Crosshair className="w-3.5 h-3.5" />
                十字线
              </button>
              <div
                className="inline-flex items-center rounded-lg border border-white/15 bg-white/10 p-0.5 text-[11px] font-mono"
                title="RGBA / R / G / B / Alpha 单通道检视"
              >
                {(
                  [
                    ["rgba", "全彩", "bg-indigo-500/50 text-white"],
                    ["r", "R", "bg-rose-500/50 text-white"],
                    ["g", "G", "bg-emerald-500/50 text-white"],
                    ["b", "B", "bg-sky-500/50 text-white"],
                    ["alpha", "A", "bg-pink-500/50 text-white"],
                  ] as [ChannelViewMode, string, string][]
                ).map(([ch, lbl, activeCls]) => (
                  <button
                    key={ch}
                    onClick={() => setChannelMode(ch)}
                    className={`px-1.5 py-0.5 rounded cursor-pointer transition ${
                      channelMode === ch ? activeCls : "text-white/70 hover:text-white"
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <button
                onClick={() => setTileMode((m) => (m === 1 ? 2 : m === 2 ? 3 : 1))}
                title="无缝贴图平铺预览（循环切换 1× / 2×2 / 3×3）"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  tileMode > 1
                    ? "bg-teal-500/25 border-teal-400/55 text-teal-200"
                    : "bg-white/10 border-white/15 text-white/75 hover:text-white"
                }`}
              >
                <Repeat className="w-3.5 h-3.5" />
                {tileMode === 1 ? "平铺" : `${tileMode}×${tileMode}`}
              </button>
              {onPlaySpriteSheet && (
                <button
                  onClick={() => {
                    onSetLightboxOpen(false);
                    onPlaySpriteSheet(entry);
                  }}
                  title="按雪碧图切分播放帧动画"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border bg-white/10 border-white/15 text-white/75 hover:text-white text-[11px] cursor-pointer"
                >
                  <Film className="w-3.5 h-3.5" />
                  帧播放
                </button>
              )}
              <button
                onClick={() => {
                  setEyedropperOn((v) => !v);
                  setPixelSample(null);
                }}
                title="像素吸管取色"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  eyedropperOn
                    ? "bg-cyan-500/25 border-cyan-400/55 text-cyan-200"
                    : "bg-white/10 border-white/15 text-white/75 hover:text-white"
                }`}
              >
                <Pipette className="w-3.5 h-3.5" />
                吸管
              </button>
              <button
                onClick={() => {
                  setNineSliceOpen((v) => {
                    const next = !v;
                    if (next) setNineSlicePreviewOpen(true);
                    return next;
                  });
                }}
                title="开启/关闭交互式九宫格编辑（拖动绿线、智能识别与拉伸预览）"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  nineSliceOpen
                    ? "bg-emerald-500/25 border-emerald-400/55 text-emerald-200"
                    : "bg-white/10 border-white/15 text-white/75 hover:text-white"
                }`}
              >
                <Grid3X3 className="w-3.5 h-3.5" />
                九宫格
              </button>
              <button
                onClick={() => handleToggleOrRunOcr(false)}
                disabled={ocrLoading}
                title="PP-OCRv5 标注图文字识别并偏移叠层对比"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] cursor-pointer ${
                  ocrVisible || ocrLoading
                    ? "bg-emerald-500/25 border-emerald-400/60 text-emerald-200"
                    : "bg-white/10 border-white/15 text-white/75 hover:text-white"
                }`}
              >
                {ocrLoading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ScanText className="w-3.5 h-3.5" />
                )}
                OCR 对比
              </button>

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
                    canvasBg === bg ? "border-indigo-400 ring-1 ring-indigo-400" : "border-white/30"
                  }`}
                />
              ))}

              <button
                onClick={() => onSetLightboxOpen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                title="关闭全屏 (Esc / Space)"
              >
                <Minimize2 className="w-4 h-4" />
              </button>
            </div>
          </div>

          {nineSliceOpen && (
            <div onClick={(e) => e.stopPropagation()} className="dark bg-[#141824] text-white">
              <NineSliceControlBar
                guides={nineSlice}
                width={imgMeta?.width ?? entry.meta.psd?.width ?? loadedImgEl?.naturalWidth ?? 0}
                height={imgMeta?.height ?? entry.meta.psd?.height ?? loadedImgEl?.naturalHeight ?? 0}
                symmetry={nineSliceSymmetry}
                previewOpen={nineSlicePreviewOpen}
                onSymmetryChange={setNineSliceSymmetry}
                onChange={handleNineSliceChange}
                onAutoDetect={handleAutoDetectNineSlice}
                onTogglePreview={() => setNineSlicePreviewOpen((v) => !v)}
                onCopyUnity={handleCopyUnityNineSlice}
                onApplyToNote={handleApplyNineSliceToNote}
              />
            </div>
          )}

          {(ocrVisible || ocrLoading) && (
            <div onClick={(e) => e.stopPropagation()} className="dark bg-[#0e1518] text-white">
              <OcrOverlayControlBar
                result={ocrResult}
                loading={ocrLoading}
                onRefresh={() => handleToggleOrRunOcr(true)}
                onClose={() => setOcrVisible(ocrKey, false)}
                onCopyAll={(txt) => {
                  navigator.clipboard.writeText(txt);
                  showToast("info", `已复制全部 ${ocrResult?.lines.length ?? 0} 行 OCR 文字`);
                }}
                onCopyLine={(txt) => showToast("info", `已复制：${txt.slice(0, 40)}`)}
              />
            </div>
          )}

          {/* Center Image Stage */}
          <div
            ref={bindLbStage}
            onClick={(e) => e.stopPropagation()}
            onWheel={(e) => {
              e.preventDefault();
              const f = e.deltaY < 0 ? 1.18 : 1 / 1.18;
              const nextZoom = Math.min(10, Math.max(0.15, Number((lbZoom * f).toFixed(3))));
              if (lbStageDomRef.current) {
                setLbPan((p) =>
                  zoomAroundCursor(
                    lbZoom,
                    nextZoom,
                    p,
                    e.clientX,
                    e.clientY,
                    lbStageDomRef.current!.getBoundingClientRect(),
                  ),
                );
              }
              setLbZoom(nextZoom);
            }}
            onDoubleClick={() => {
              setLbZoom(1);
              setLbPan({ x: 0, y: 0 });
            }}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              setLbDragging(true);
              lbDragRef.current = { x: e.clientX, y: e.clientY, px: lbPan.x, py: lbPan.y };
            }}
            onMouseMove={(e) => {
              if (!lbDragging) return;
              setLbPan({
                x: lbDragRef.current.px + (e.clientX - lbDragRef.current.x),
                y: lbDragRef.current.py + (e.clientY - lbDragRef.current.y),
              });
            }}
            onMouseUp={() => setLbDragging(false)}
            onMouseLeave={() => {
              setLbDragging(false);
              setPixelSample(null);
            }}
            onContextMenu={(e) => onContextMenu(e, entry)}
            className={`relative flex-1 flex items-center justify-center overflow-hidden p-10 bg-[#101219] ${
              eyedropperOn ? "cursor-crosshair" : lbDragging ? "cursor-grabbing" : "cursor-grab"
            }`}
          >
            <button
              onClick={(e) => {
                e.stopPropagation();
                onStepEntry(-1);
              }}
              title="上一张 (←)"
              className="absolute left-4 top-1/2 -translate-y-1/2 z-10 p-3 rounded-full bg-black/55 hover:bg-black/80 text-white border border-white/15 cursor-pointer"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>

            <SliceCanvasBox
              src={imgUrl}
              alt={entry.rel_path}
              canvasBg={canvasBg}
              stageWidth={lbStageMeasure.width}
              stageHeight={lbStageMeasure.height}
              knownWidth={imgMeta?.width ?? entry.meta.psd?.width}
              knownHeight={imgMeta?.height ?? entry.meta.psd?.height}
              zoom={lbZoom}
              pan={lbPan}
              pixelated={lbZoom * lbFitScale >= 2}
              showTrimBox={showTrimBox}
              showCrosshair={showCrosshair}
              channelMode={channelMode}
                tileMode={tileMode}
              nineSlice={nineSliceOpen ? nineSlice : null}
              nineSliceSymmetry={nineSliceSymmetry}
              onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
              onImageReady={setLoadedImgEl}
              eyedropperActive={eyedropperOn}
              onPixelHover={setPixelSample}
              onPixelClick={handlePixelClick}
              paddingPx={48}
              onBoundsReady={setSliceBounds}
            >
              <OcrCanvasOverlay
                result={ocrResult}
                loading={ocrLoading}
                visible={ocrVisible || ocrLoading}
                zoom={lbZoom}
                fitScale={lbFitScale}
                onCopyLine={(txt) => showToast("info", `已复制：${txt.slice(0, 40)}`)}
              />
            </SliceCanvasBox>

            {nineSliceOpen && nineSlicePreviewOpen && loadedImgEl && (
              <NineSliceStretchPreview
                image={loadedImgEl}
                guides={nineSlice}
                canvasBg={canvasBg}
                onClose={() => setNineSlicePreviewOpen(false)}
              />
            )}

            <SliceMetricsHud
              width={imgMeta?.width ?? entry.meta.psd?.width}
              height={imgMeta?.height ?? entry.meta.psd?.height}
              bounds={sliceBounds}
              showTrimBox={showTrimBox}
              pixelSample={pixelSample}
              channelMode={channelMode}
                tileMode={tileMode}
            />

            <button
              onClick={(e) => {
                e.stopPropagation();
                onStepEntry(1);
              }}
              title="下一张 (→)"
              className="absolute right-4 top-1/2 -translate-y-1/2 z-10 p-3 rounded-full bg-black/55 hover:bg-black/80 text-white border border-white/15 cursor-pointer"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
};
