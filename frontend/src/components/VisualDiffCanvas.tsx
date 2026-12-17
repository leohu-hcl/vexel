import React, { useEffect, useRef, useState } from "react";
import {
  BoxSelect,
  Columns2,
  Copy,
  Crosshair,
  Database,
  Download,
  DownloadCloud,
  FileQuestion,
  FolderOpen,
  Grid,
  Grid3X3,
  Layers,
  Loader2,
  MapPin,
  Maximize2,
  MoveHorizontal,
  Music,
  Palette,
  Pipette,
  Repeat,
  RotateCcw,
  ScanEye,
  ScanText,
  Sparkles,
  Video,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api, blobUrl, formatBytes, previewUrl } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import { makeOcrAssetKey, useOcrStore } from "../store/useOcrStore";
import type { AssetAnnotation, DiffItem, PixelDiffSummary } from "../types";
import { OcrCanvasOverlay, OcrOverlayControlBar } from "./OcrCanvasOverlay";
import {
  AnnotationCanvasOverlay,
  AnnotationControlBar,
  composeAnnotatedImageToClipboard,
  type DraftAnnotationShape,
} from "./AnnotationTools";
import { copyImageUrlToClipboard, openContextMenu } from "./ContextMenu";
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
  type SliceAnchorAlign,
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
  loadSavedNineSlice,
  NineSliceControlBar,
  NineSliceStretchPreview,
  parseNineSliceFromNote,
  saveNineSlicePreset,
} from "./NineSliceTools";
import { SpinePreviewCanvas } from "./SpinePreviewCanvas";
import { resolveSpineBundleForEntry, type SpineBundleSpec } from "./spineRuntime";

export type DiffViewMode = "side" | "swipe" | "overlay" | "pixel";
export type CanvasBg = "checker" | "dark" | "light" | "gray";

interface Props {
  projectId?: string;
  revisionSelector?: string;
  item: DiffItem;
  defaultBg?: string;
  onPullMetadataBlob?: () => Promise<void>;
  pullingBlob?: boolean;
  onRefreshPsdPreview?: () => Promise<void>;
  refreshingPsd?: boolean;
  onExportNew?: () => void;
  onExportOld?: () => void;
  onOpenNas?: () => void;
  onApplyNineSliceNote?: (guides: NineSliceGuides) => void;
  onRejectItem?: () => void;
  onToast?: (kind: "success" | "info" | "error", text: string) => void;
}

export const VisualDiffCanvas: React.FC<Props> = ({
  projectId,
  revisionSelector = "latest",
  item,
  defaultBg = "checker",
  onPullMetadataBlob,
  pullingBlob = false,
  onRefreshPsdPreview,
  refreshingPsd = false,
  onExportNew,
  onExportOld,
  onOpenNas,
  onApplyNineSliceNote,
  onRejectItem,
  onToast,
}) => {
  const isPsdFile =
    item.asset_kind === "psd" ||
    /\.(psd|psb)$/i.test(item.rel_path);

  const oldUrl = item.old_preview_key
    ? previewUrl(item.old_preview_key)
    : item.asset_kind === "image" &&
        item.old_sha256 &&
        item.old_storage_state !== "metadata_only"
      ? blobUrl(item.old_sha256, item.old_path ?? item.rel_path)
      : null;

  const newUrl = item.new_preview_key
    ? previewUrl(item.new_preview_key)
    : item.asset_kind === "image" &&
        item.new_sha256 &&
        item.new_storage_state !== "metadata_only"
      ? blobUrl(item.new_sha256, item.rel_path)
      : null;

  const canCompareImages = item.change_type === "modified" && !!oldUrl && !!newUrl;
  const canShowSingleImage = !canCompareImages && (!!newUrl || !!oldUrl);
  const ocrTargetSha = item.change_type === "deleted" ? item.old_sha256 : item.new_sha256;
  const ocrTargetPath = item.change_type === "deleted" ? (item.old_path ?? item.rel_path) : item.rel_path;
  const ocrKey = makeOcrAssetKey(projectId, ocrTargetSha, item.rel_path);
  const ocrResult = useOcrStore((s) => s.resultsByKey[ocrKey] ?? null);
  const ocrVisible = useOcrStore((s) => !!s.visibleByKey[ocrKey]);
  const ocrLoading = useOcrStore((s) => !!s.loadingByKey[ocrKey]);
  const runOcrForAsset = useOcrStore((s) => s.runOcrForAsset);
  const toggleOcrVisible = useOcrStore((s) => s.toggleVisible);
  const setOcrVisible = useOcrStore((s) => s.setVisible);
  const canRunOcr = !!projectId && (canCompareImages || canShowSingleImage);

  const handleToggleOrRunOcr = (force = false) => {
    if (!projectId || !canRunOcr) return;
    if (!force && ocrResult) {
      toggleOcrVisible(ocrKey);
      return;
    }
    void runOcrForAsset({
      projectId,
      revisionSelector,
      relPath: ocrTargetPath,
      sha256: ocrTargetSha,
      force,
      showToast: onToast,
    });
  };

  const [mode, setMode] = useState<DiffViewMode>("swipe");
  const [bg, setBg] = useState<CanvasBg>((defaultBg as CanvasBg) || "checker");
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [pixelated, setPixelated] = useState<boolean>(true);
  const [swipePct, setSwipePct] = useState<number>(50);
  const [overlayOpacity, setOverlayOpacity] = useState<number>(55);
  const [spaceFlashOld, setSpaceFlashOld] = useState<boolean>(false);
  const [crosshair, setCrosshair] = useState<{ x: number; y: number } | null>(null);
  const [showTrimBox, setShowTrimBox] = useState<boolean>(() =>
    loadBoolPref(SLICE_PREF_KEYS.trim, true),
  );
  const [showCenterGuide, setShowCenterGuide] = useState<boolean>(() =>
    loadBoolPref(SLICE_PREF_KEYS.crosshair, false),
  );
  const [activeBounds, setActiveBounds] = useState<AlphaBounds | null>(null);
  const [anchorAlign, setAnchorAlign] = useState<SliceAnchorAlign>("center");
  const [channelMode, setChannelMode] = useState<ChannelViewMode>("rgba");
  const [tileMode, setTileMode] = useState<TilePreviewMode>(1);
  const [eyedropperOn, setEyedropperOn] = useState<boolean>(false);
  const [altHeld, setAltHeld] = useState<boolean>(false);
  const [pixelSample, setPixelSample] = useState<PixelSample | null>(null);
  const [nineSliceOpen, setNineSliceOpen] = useState<boolean>(false);
  const [nineSliceSymmetry, setNineSliceSymmetry] = useState<NineSliceSymmetry>("hv");
  const [nineSlicePreviewOpen, setNineSlicePreviewOpen] = useState<boolean>(true);
  const [primaryImgEl, setPrimaryImgEl] = useState<HTMLImageElement | null>(null);
  const [annotateMode, setAnnotateMode] = useState<boolean>(false);
  const [annotations, setAnnotations] = useState<AssetAnnotation[]>([]);
  const [showHistoryPins, setShowHistoryPins] = useState<boolean>(false);
  const [spineDiffSide, setSpineDiffSide] = useState<"new" | "old">("new");
  const revisionEntries = useVaultStore((s) => s.revisionEntries);
  const [nineSlice, setNineSlice] = useState<NineSliceGuides>({
    top: 16,
    right: 16,
    bottom: 16,
    left: 16,
  });

  const eyedropperActive = eyedropperOn || (altHeld && !nineSliceOpen && !annotateMode);

  // Load current + historical annotations for this asset
  useEffect(() => {
    if (!projectId) {
      setAnnotations([]);
      return;
    }
    let cancelled = false;
    api
      .listAnnotations(projectId, item.rel_path)
      .then((rows) => {
        if (cancelled) return;
        setAnnotations(rows);
        const hasUnresolvedHist = rows.some(
          (a) => a.content_fingerprint !== item.content_fingerprint && !a.resolved,
        );
        setShowHistoryPins(hasUnresolvedHist);
      })
      .catch(() => {
        if (!cancelled) setAnnotations([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, item.rel_path, item.content_fingerprint]);

  const currentAnnotations = React.useMemo(
    () => annotations.filter((a) => a.content_fingerprint === item.content_fingerprint),
    [annotations, item.content_fingerprint],
  );
  const historyAnnotations = React.useMemo(
    () => annotations.filter((a) => a.content_fingerprint !== item.content_fingerprint),
    [annotations, item.content_fingerprint],
  );

  const handleCreateAnnotation = async (shape: DraftAnnotationShape, comment: string) => {
    if (!projectId) return;
    try {
      const created = await api.addAnnotation({
        project_id: projectId,
        rel_path: item.rel_path,
        content_fingerprint: item.content_fingerprint,
        kind: shape.kind,
        x: shape.x,
        y: shape.y,
        w: shape.w,
        h: shape.h,
        comment,
        author: "human",
      });
      setAnnotations((prev) => [...prev, created]);
      onToast?.("success", `已添加批注 #${created.seq_no}`);
    } catch (e) {
      onToast?.("error", `添加批注失败: ${String(e)}`);
    }
  };

  const handleToggleAnnotationResolved = async (ann: AssetAnnotation) => {
    try {
      await api.updateAnnotation(ann.id, null, !ann.resolved);
      setAnnotations((prev) =>
        prev.map((a) => (a.id === ann.id ? { ...a, resolved: !a.resolved } : a)),
      );
    } catch (e) {
      onToast?.("error", `更新批注状态失败: ${String(e)}`);
    }
  };

  const handleDeleteAnnotation = async (ann: AssetAnnotation) => {
    try {
      await api.deleteAnnotation(ann.id);
      setAnnotations((prev) => prev.filter((a) => a.id !== ann.id));
    } catch (e) {
      onToast?.("error", `删除批注失败: ${String(e)}`);
    }
  };

  const handleCopyAnnotatedImage = async () => {
    if (!primaryImgEl) {
      onToast?.("info", "图片尚未加载完成，请稍后再试");
      return;
    }
    try {
      await composeAnnotatedImageToClipboard(
        primaryImgEl,
        item.rel_path,
        currentAnnotations,
        item.human_note,
      );
      onToast?.("success", "已合成带编号红框返修图到剪贴板，可直接 Ctrl+V 发给美术");
    } catch (e) {
      onToast?.("error", `合成返修图失败: ${String(e)}`);
    }
  };

  const toggleTrimBox = () => {
    setShowTrimBox((p) => {
      const next = !p;
      saveBoolPref(SLICE_PREF_KEYS.trim, next);
      return next;
    });
  };
  const toggleCenterGuide = () => {
    setShowCenterGuide((p) => {
      const next = !p;
      saveBoolPref(SLICE_PREF_KEYS.crosshair, next);
      return next;
    });
  };

  // Pixel diff state
  const [threshold, setThreshold] = useState<number>(2);
  const [pixelDiff, setPixelDiff] = useState<PixelDiffSummary | null>(null);
  const [pixelLoading, setPixelLoading] = useState<boolean>(false);
  const [pixelError, setPixelError] = useState<string | null>(null);

  const draggingPan = useRef<{ active: boolean; sx: number; sy: number; px: number; py: number }>({
    active: false,
    sx: 0,
    sy: 0,
    px: 0,
    py: 0,
  });
  const draggingSwipe = useRef<boolean>(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const stageMeasure = useMeasuredStage();
  const setStageNode = React.useCallback(
    (node: HTMLDivElement | null) => {
      stageRef.current = node;
      stageMeasure.ref(node);
    },
    [stageMeasure.ref],
  );

  const oldKnownW = item.old_meta?.image?.width ?? item.old_meta?.psd?.width ?? null;
  const oldKnownH = item.old_meta?.image?.height ?? item.old_meta?.psd?.height ?? null;
  const newKnownW = item.new_meta?.image?.width ?? item.new_meta?.psd?.width ?? null;
  const newKnownH = item.new_meta?.image?.height ?? item.new_meta?.psd?.height ?? null;

  // Compute unified shared fitScale for Swipe/Overlay so differently sized images stay pixel-scale locked
  const refMaxW = Math.max(oldKnownW ?? 0, newKnownW ?? 0);
  const refMaxH = Math.max(oldKnownH ?? 0, newKnownH ?? 0);
  const sharedFitted = computeFittedSliceBox(
    stageMeasure.width,
    stageMeasure.height,
    refMaxW,
    refMaxH,
    36,
  );
  const primaryW = newUrl ? newKnownW : oldKnownW;
  const primaryH = newUrl ? newKnownH : oldKnownH;
  const primaryFitScale =
    (canCompareImages && (mode === "swipe" || mode === "overlay")
      ? sharedFitted?.fitScale
      : computeFittedSliceBox(
          mode === "side" ? Math.max(80, Math.floor(stageMeasure.width / 2)) : stageMeasure.width,
          stageMeasure.height,
          primaryW ?? 0,
          primaryH ?? 0,
          mode === "side" ? 32 : 36,
        )?.fitScale) ?? 1;
  const actualPixelPct = Math.round(zoom * primaryFitScale * 100);
  const hasDimDiff =
    canCompareImages &&
    oldKnownW !== null &&
    newKnownW !== null &&
    (oldKnownW !== newKnownW || oldKnownH !== newKnownH);

  // Reset pan/zoom, pixel diff cache, and restore saved/note 9-slice guides when switching item
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setSwipePct(50);
    setPixelDiff(null);
    setPixelError(null);
    setPixelSample(null);
    setPrimaryImgEl(null);
    setSpineDiffSide("new");
    const fromNote = parseNineSliceFromNote(item.human_note);
    const fromSaved = loadSavedNineSlice(item.rel_path);
    const initial =
      fromNote ?? fromSaved ?? defaultNineSliceForSize(primaryW, primaryH);
    setNineSlice(
      primaryW && primaryH ? clampNineSlice(initial, primaryW, primaryH) : initial,
    );
  }, [item.rel_path, item.content_fingerprint, item.human_note, primaryW, primaryH]);

  const handleNineSliceChange = React.useCallback(
    (next: NineSliceGuides) => {
      setNineSlice(next);
      saveNineSlicePreset(item.rel_path, next);
    },
    [item.rel_path],
  );

  const handleAutoDetectNineSlice = React.useCallback(() => {
    const activeSrc = newUrl ?? oldUrl;
    if (!primaryImgEl || !activeSrc) {
      onToast?.("info", "图片尚未加载完成，请稍后再试");
      return;
    }
    const detected = autoDetectNineSlice(primaryImgEl, activeSrc);
    if (!detected) {
      onToast?.("error", "无法读取图片像素数据");
      return;
    }
    handleNineSliceChange(detected.guides);
    const g = detected.guides;
    onToast?.(
      "success",
      detected.confident
        ? `已智能定位九宫格：L ${g.left} · B ${g.bottom} · R ${g.right} · T ${g.top}`
        : `未检测到纯平拉伸带，已按经验比例预置：L ${g.left} · B ${g.bottom} · R ${g.right} · T ${g.top}（可直接拖动绿线微调）`,
    );
  }, [primaryImgEl, newUrl, oldUrl, handleNineSliceChange, onToast]);

  const handleCopyUnityNineSlice = React.useCallback(() => {
    const txt = formatUnityNineSliceCopy(nineSlice);
    navigator.clipboard.writeText(txt).catch(() => {});
    onToast?.("success", `已复制 Unity Sprite Border：${txt}`);
  }, [nineSlice, onToast]);

  // Keyboard shortcuts: 1/2/3/4 switch mode, Space flash-compare old image, Alt temp eyedropper
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (useVaultStore.getState().hasAnyModalOpen()) return;
      if (e.key === "Alt") {
        setAltHeld(true);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (canCompareImages) {
        if (e.key === "1") setMode("side");
        else if (e.key === "2") setMode("swipe");
        else if (e.key === "3") setMode("overlay");
        else if (e.key === "4") setMode("pixel");
      }
      if (e.code === "Space" && canCompareImages) {
        e.preventDefault();
        setSpaceFlashOld(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        setSpaceFlashOld(false);
      }
      if (e.key === "Alt") {
        setAltHeld(false);
        setPixelSample(null);
      }
    };
    const onBlur = () => {
      setSpaceFlashOld(false);
      setAltHeld(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [canCompareImages]);

  // Trigger native Rust RGBA pixel diff when mode === "pixel"
  useEffect(() => {
    if (!canCompareImages || mode !== "pixel") return;
    if (!item.old_sha256 || !item.new_sha256) return;

    let cancelled = false;
    setPixelLoading(true);
    setPixelError(null);
    const timer = setTimeout(() => {
      api
        .computePixelDiff(
          item.old_path ?? item.rel_path,
          item.old_sha256!,
          item.rel_path,
          item.new_sha256!,
          threshold,
        )
        .then((res) => {
          if (!cancelled) {
            setPixelDiff(res);
            setPixelLoading(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setPixelError(String(err));
            setPixelLoading(false);
          }
        });
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canCompareImages, mode, item.rel_path, item.old_path, item.old_sha256, item.new_sha256, threshold]);

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
    const nextZoom = Math.max(0.15, Math.min(16, Number((zoom * factor).toFixed(3))));
    if (stageRef.current && mode !== "side") {
      const rect = stageRef.current.getBoundingClientRect();
      setPan((p) => zoomAroundCursor(zoom, nextZoom, p, e.clientX, e.clientY, rect));
    }
    setZoom(nextZoom);
  };

  const handlePixelClick = (sample: PixelSample) => {
    const txt =
      sample.a < 255
        ? `${sample.hex} / rgba(${sample.r}, ${sample.g}, ${sample.b}, ${(sample.a / 255).toFixed(2)})`
        : sample.hex;
    navigator.clipboard.writeText(sample.hex).catch(() => {});
    onToast?.("info", `已复制像素色值 ${txt} @ (${sample.x}, ${sample.y})`);
  };

  const startPan = (e: React.MouseEvent) => {
    if (draggingSwipe.current || e.button !== 0) return;
    draggingPan.current = {
      active: true,
      sx: e.clientX,
      sy: e.clientY,
      px: pan.x,
      py: pan.y,
    };
  };

  const moveStage = (e: React.MouseEvent) => {
    if (draggingSwipe.current && stageRef.current) {
      const rect = stageRef.current.getBoundingClientRect();
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSwipePct(Math.max(0, Math.min(100, pct)));
      return;
    }
    if (draggingPan.current.active) {
      setPan({
        x: draggingPan.current.px + (e.clientX - draggingPan.current.sx),
        y: draggingPan.current.py + (e.clientY - draggingPan.current.sy),
      });
    }
  };

  const endDrag = () => {
    draggingPan.current.active = false;
    draggingSwipe.current = false;
  };

  const handleCopyCurrentImage = async (target: "active" | "old" | "new" | "pixel") => {
    let url: string | null = null;
    if (target === "pixel" && pixelDiff) {
      url = `data:image/png;base64,${pixelDiff.png_base64}`;
    } else if (target === "old") {
      url = oldUrl;
    } else if (target === "new") {
      url = newUrl;
    } else {
      if (canCompareImages && mode === "pixel" && pixelDiff) {
        url = `data:image/png;base64,${pixelDiff.png_base64}`;
      } else {
        url = newUrl ?? oldUrl;
      }
    }
    if (!url) return;
    try {
      await copyImageUrlToClipboard(url);
      onToast?.("success", "已复制画面到剪贴板，可直接 Ctrl+V 粘贴到飞书/微信");
    } catch (err) {
      onToast?.("error", `复制图片失败: ${String(err)}`);
    }
  };

  const handleStageContextMenu = (e: React.MouseEvent) => {
    openContextMenu(e, [
      ...(canCompareImages
        ? [
            { type: "header" as const, label: "Diff 对比模式" },
            {
              label: "并排对比",
              shortcut: "1",
              checked: mode === "side",
              icon: <Columns2 className="w-3.5 h-3.5" />,
              onClick: () => setMode("side"),
            },
            {
              label: "卷帘对比",
              shortcut: "2",
              checked: mode === "swipe",
              icon: <MoveHorizontal className="w-3.5 h-3.5" />,
              onClick: () => setMode("swipe"),
            },
            {
              label: "洋葱皮叠图（长按 Space 闪看）",
              shortcut: "3",
              checked: mode === "overlay",
              icon: <Layers className="w-3.5 h-3.5" />,
              onClick: () => setMode("overlay"),
            },
            {
              label: "像素差异高亮",
              shortcut: "4",
              checked: mode === "pixel",
              icon: <ScanEye className="w-3.5 h-3.5" />,
              onClick: () => setMode("pixel"),
            },
            { type: "separator" as const },
          ]
        : []),
      {
        label: "缩放视角",
        icon: <ZoomIn className="w-3.5 h-3.5" />,
        children: [
          {
            label: "适配居中 (100%)",
            onClick: () => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            },
          },
          { label: "200%", onClick: () => setZoom(2) },
          { label: "400%（查看像素细节）", onClick: () => setZoom(4) },
          { label: "800%", onClick: () => setZoom(8) },
        ],
      },
      {
        label: "画布底色",
        icon: <Palette className="w-3.5 h-3.5" />,
        children: [
          { label: "透明棋盘格", checked: bg === "checker", onClick: () => setBg("checker") },
          { label: "纯黑（适合白色图标）", checked: bg === "dark", onClick: () => setBg("dark") },
          { label: "中性灰", checked: bg === "gray", onClick: () => setBg("gray") },
          { label: "纯白", checked: bg === "light", onClick: () => setBg("light") },
        ],
      },
      {
        label: "高倍像素锐利模式",
        checked: pixelated,
        icon: <Grid className="w-3.5 h-3.5" />,
        onClick: () => setPixelated((p) => !p),
      },
      ...(canRunOcr
        ? [
            { type: "separator" as const },
            {
              label: ocrResult
                ? ocrVisible
                  ? `隐藏 OCR 对比叠层 (${ocrResult.lines.length} 行)`
                  : `显示 OCR 对比叠层 (${ocrResult.lines.length} 行)`
                : "OCR 文字识别并叠层对比 (PP-OCRv5)",
              icon: <ScanText className="w-3.5 h-3.5 text-emerald-400" />,
              checked: ocrVisible && !!ocrResult,
              onClick: () => handleToggleOrRunOcr(false),
              ...(ocrResult
                ? {
                    children: [
                      {
                        label: ocrVisible ? "隐藏叠层" : "显示叠层对比",
                        icon: <ScanText className="w-3.5 h-3.5 text-emerald-400" />,
                        onClick: () => toggleOcrVisible(ocrKey),
                      },
                      {
                        label: "复制全部识别文字",
                        icon: <Copy className="w-3.5 h-3.5 text-sky-400" />,
                        onClick: () => {
                          navigator.clipboard.writeText(
                            ocrResult.lines.map((l) => l.text).join("\n"),
                          );
                          onToast?.("info", `已复制 ${ocrResult.lines.length} 行 OCR 文字`);
                        },
                      },
                      {
                        label: "重新运行 OCR 识别（忽略缓存）",
                        icon: <RotateCcw className="w-3.5 h-3.5 text-amber-400" />,
                        onClick: () => handleToggleOrRunOcr(true),
                      },
                    ],
                  }
                : {}),
            },
          ]
        : []),
      { type: "separator" },
      {
        label:
          canCompareImages && mode === "pixel" && pixelDiff
            ? "复制像素差异图到剪贴板"
            : "复制当前图片到剪贴板",
        icon: <Copy className="w-3.5 h-3.5 text-indigo-400" />,
        onClick: () => handleCopyCurrentImage("active"),
      },
      ...(canCompareImages && oldUrl
        ? [
            {
              label: "复制旧版图片到剪贴板",
              icon: <Copy className="w-3.5 h-3.5" />,
              onClick: () => handleCopyCurrentImage("old"),
            },
          ]
        : []),
      { type: "separator" },
      ...(onExportNew
        ? [
            {
              label: "导出新版图片...",
              icon: <Download className="w-3.5 h-3.5" />,
              onClick: onExportNew,
            },
          ]
        : []),
      ...(onExportOld
        ? [
            {
              label: "取回旧版图片...",
              icon: <RotateCcw className="w-3.5 h-3.5" />,
              onClick: onExportOld,
            },
          ]
        : []),
      ...(onOpenNas
        ? [
            {
              label: "在资源管理器中定位 NAS 源文件",
              icon: <FolderOpen className="w-3.5 h-3.5" />,
              onClick: onOpenNas,
            },
          ]
        : []),
    ]);
  };

  // Non-stored metadata-only big file view (only when no rendered preview exists, e.g. video/zip or legacy unrefreshed PSD)
  if (
    !canCompareImages &&
    !canShowSingleImage &&
    (item.new_storage_state === "metadata_only" ||
      (item.change_type === "deleted" && item.old_storage_state === "metadata_only"))
  ) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-bg-base/40">
        <div className="w-14 h-14 rounded-2xl bg-violet-500/15 border border-violet-500/30 flex items-center justify-center mb-3">
          <Database className="w-7 h-7 text-violet-400" />
        </div>
        <h4 className="text-sm font-semibold text-text-primary">
          {isPsdFile
            ? "PSD 尚未生成预览图（旧版本快照或文件暂不可访问）"
            : "大文件 / 源文件（仅记录元数据，未占本地空间）"}
        </h4>
        <p className="text-xs text-text-muted mt-1.5 max-w-md leading-relaxed">
          {isPsdFile
            ? `该 PSD（${formatBytes(item.new_size ?? item.old_size ?? 0)}）未占本地仓库空间；点击下方按钮可直接解析生成轻量 PNG 预览与图层信息，无需拷贝完整原文件。`
            : `根据项目的大文件防爆盘策略，该文件仅记录了路径、体积（${formatBytes(item.new_size ?? item.old_size ?? 0)}）和修改时间变更，未将本体拷贝进本地 CAS。`}
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {isPsdFile && item.change_type !== "deleted" && onRefreshPsdPreview && (
            <button
              onClick={onRefreshPsdPreview}
              disabled={refreshingPsd}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-medium transition cursor-pointer"
            >
              {refreshingPsd ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              {refreshingPsd ? "正在解析 PSD 预览..." : "立即生成本版全部 PSD 预览"}
            </button>
          )}
          {item.change_type !== "deleted" && onPullMetadataBlob && (
            <button
              onClick={onPullMetadataBlob}
              disabled={pullingBlob}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-xs font-medium transition cursor-pointer"
            >
              {pullingBlob ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <DownloadCloud className="w-3.5 h-3.5" />
              )}
              {pullingBlob ? "正在从 NAS 补拉实体..." : "补拉完整原文件入库"}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Inline Audio / Video playback diff for non-image media assets
  const isAudioFile =
    item.asset_kind === "audio" || /\.(wav|mp3|ogg|flac|m4a|aac)$/i.test(item.rel_path);
  const isVideoFile = /\.(mp4|webm|mov)$/i.test(item.rel_path);
  const oldMediaUrl =
    (isAudioFile || isVideoFile) &&
    item.old_sha256 &&
    item.old_storage_state !== "metadata_only"
      ? blobUrl(item.old_sha256, item.old_path ?? item.rel_path)
      : null;
  const newMediaUrl =
    (isAudioFile || isVideoFile) &&
    item.new_sha256 &&
    item.new_storage_state !== "metadata_only"
      ? blobUrl(item.new_sha256, item.rel_path)
      : null;

  if (!canCompareImages && !canShowSingleImage && (oldMediaUrl || newMediaUrl)) {
    const oldAud = item.old_meta?.audio;
    const newAud = item.new_meta?.audio;
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 bg-bg-base/40 gap-4 overflow-y-auto">
        <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
          {isVideoFile ? (
            <Video className="w-5 h-5 text-sky-400" />
          ) : (
            <Music className="w-5 h-5 text-indigo-400" />
          )}
          <span>{isVideoFile ? "视频资源对比预览" : "音频资源对比试听"}</span>
        </div>

        <div
          className={`w-full max-w-4xl grid gap-4 ${
            oldMediaUrl && newMediaUrl ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1 max-w-xl"
          }`}
        >
          {oldMediaUrl && (
            <div className="rounded-xl border border-border-subtle bg-bg-surface p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-amber-300">旧版 (Before)</span>
                <span className="font-mono text-[11px] text-text-muted">
                  {formatBytes(item.old_size ?? 0)}
                  {oldAud?.duration_secs != null ? ` · ${oldAud.duration_secs.toFixed(2)}s` : ""}
                  {oldAud?.sample_rate ? ` · ${oldAud.sample_rate}Hz` : ""}
                </span>
              </div>
              {isVideoFile ? (
                <video
                  key={`old-${item.old_sha256}`}
                  controls
                  preload="metadata"
                  src={oldMediaUrl}
                  className="w-full max-h-72 rounded-lg bg-black object-contain"
                />
              ) : (
                <audio
                  key={`old-${item.old_sha256}`}
                  controls
                  preload="metadata"
                  src={oldMediaUrl}
                  className="w-full"
                />
              )}
            </div>
          )}

          {newMediaUrl && (
            <div className="rounded-xl border border-indigo-500/35 bg-bg-surface p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-emerald-300">新版 (After)</span>
                <span className="font-mono text-[11px] text-text-muted">
                  {formatBytes(item.new_size ?? 0)}
                  {newAud?.duration_secs != null ? ` · ${newAud.duration_secs.toFixed(2)}s` : ""}
                  {newAud?.sample_rate ? ` · ${newAud.sample_rate}Hz` : ""}
                </span>
              </div>
              {isVideoFile ? (
                <video
                  key={`new-${item.new_sha256}`}
                  controls
                  preload="metadata"
                  src={newMediaUrl}
                  className="w-full max-h-72 rounded-lg bg-black object-contain"
                />
              ) : (
                <audio
                  key={`new-${item.new_sha256}`}
                  controls
                  preload="metadata"
                  src={newMediaUrl}
                  className="w-full"
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Live Spine WebGL Animation Preview for Spine bundles (.json / .skel / .skel.bytes / .atlas / .atlas.txt)
  const spineDiffBundle: SpineBundleSpec | null = React.useMemo(() => {
    if (canCompareImages || canShowSingleImage) return null;
    const activeSha =
      spineDiffSide === "old" && item.old_sha256 ? item.old_sha256 : item.new_sha256 ?? item.old_sha256;
    const activeRel =
      spineDiffSide === "old" && item.old_path ? item.old_path : item.rel_path;
    const activeStorage =
      spineDiffSide === "old" ? item.old_storage_state : item.new_storage_state ?? item.old_storage_state;
    if (!activeSha || activeStorage === "metadata_only") return null;

    const syntheticEntry = {
      revision_id: "",
      rel_path: activeRel,
      sha256: activeSha,
      size: item.new_size ?? item.old_size ?? 0,
      source_mtime_ms: 0,
      storage_state: "stored" as const,
      asset_kind: item.asset_kind,
      mime_type: item.mime_type,
      meta: (spineDiffSide === "old" ? item.old_meta : item.new_meta) ?? item.new_meta ?? item.old_meta ?? {},
      lint_warnings: [],
      thumb_key: null,
    };
    const patchedList = [
      syntheticEntry,
      ...revisionEntries.filter((e) => e.rel_path !== activeRel),
    ];
    return resolveSpineBundleForEntry(syntheticEntry, patchedList);
  }, [canCompareImages, canShowSingleImage, item, spineDiffSide, revisionEntries]);

  if (!canCompareImages && !canShowSingleImage && spineDiffBundle) {
    const canSwitchOldNew =
      item.change_type === "modified" &&
      !!item.old_sha256 &&
      !!item.new_sha256 &&
      item.old_storage_state !== "metadata_only" &&
      item.new_storage_state !== "metadata_only";
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#101219]">
        {canSwitchOldNew && (
          <div className="px-3 py-1.5 border-b border-border-subtle bg-bg-surface flex items-center justify-between gap-2 text-xs">
            <span className="text-violet-300 font-medium">
              Spine 实时动画差异预览（同目录图集自动配对）
            </span>
            <div className="flex items-center bg-bg-base border border-border-subtle rounded-lg p-0.5 text-[11px]">
              <button
                onClick={() => setSpineDiffSide("old")}
                className={`px-2.5 py-0.5 rounded-md cursor-pointer transition ${
                  spineDiffSide === "old"
                    ? "bg-amber-600 text-white font-medium"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                旧版 (Before)
              </button>
              <button
                onClick={() => setSpineDiffSide("new")}
                className={`px-2.5 py-0.5 rounded-md cursor-pointer transition ${
                  spineDiffSide === "new"
                    ? "bg-indigo-600 text-white font-medium"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                新版 (After)
              </button>
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0">
          <SpinePreviewCanvas
            bundle={spineDiffBundle}
            defaultBg={bg}
            onToast={onToast}
          />
        </div>
      </div>
    );
  }

  // Generic non-image asset fallback
  if (!canCompareImages && !canShowSingleImage) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-bg-base/40">
        <div className="w-14 h-14 rounded-2xl bg-bg-elevated border border-border-strong flex items-center justify-center mb-3">
          <FileQuestion className="w-7 h-7 text-text-muted" />
        </div>
        <h4 className="text-sm font-semibold text-text-primary">
          {isPsdFile ? "PSD 暂无预览缓存" : "非图片资源（通用追踪器）"}
        </h4>
        <p className="text-xs text-text-muted mt-1 max-w-md">
          MIME: {item.mime_type} · 已完整纳入版本控制，支持跨版本追踪、哈希重命名检测、导出与 Agent 取用。
        </p>
        {isPsdFile && item.change_type !== "deleted" && onRefreshPsdPreview && (
          <button
            onClick={onRefreshPsdPreview}
            disabled={refreshingPsd}
            className="mt-3 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-medium transition cursor-pointer"
          >
            {refreshingPsd ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            {refreshingPsd ? "正在解析 PSD 预览..." : "立即解析生成 PSD 预览"}
          </button>
        )}
        <div className="mt-4 grid grid-cols-2 gap-3 text-left text-xs bg-bg-surface border border-border-subtle rounded-xl p-3.5 min-w-[300px]">
          <div>
            <div className="text-[10px] text-text-muted">旧版 SHA-256</div>
            <div className="font-mono text-[11px] text-text-secondary truncate">
              {item.old_sha256 ? item.old_sha256.slice(0, 16) : "-"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-text-muted">新版 SHA-256</div>
            <div className="font-mono text-[11px] text-text-secondary truncate">
              {item.new_sha256 ? item.new_sha256.slice(0, 16) : "-"}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 select-none">
      {/* Toolbar */}
      <div className="px-3 py-1.5 border-b border-border-subtle bg-bg-surface/80 flex flex-wrap items-center justify-between gap-2">
        {/* Mode Switcher */}
        {canCompareImages ? (
          <div className="flex items-center bg-bg-base border border-border-subtle rounded-lg p-0.5 text-[11px]">
            {(
              [
                ["side", "1 并排", <Columns2 key="s" className="w-3 h-3" />],
                ["swipe", "2 卷帘", <MoveHorizontal key="w" className="w-3 h-3" />],
                ["overlay", "3 叠图", <Layers key="o" className="w-3 h-3" />],
                ["pixel", "4 像素差异", <ScanEye key="p" className="w-3 h-3" />],
              ] as const
            ).map(([m, label, icon]) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`flex items-center gap-1 px-2 py-1 rounded-md transition cursor-pointer ${
                  mode === m
                    ? "bg-indigo-600 text-white font-medium shadow-sm"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                {icon}
                {label}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-xs text-text-secondary">
            <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
            {item.change_type === "renamed"
              ? "内容哈希完全一致（仅路径/文件名变更）"
              : item.change_type === "deleted"
                ? "已删除资源预览（取自旧版快照）"
                : "新增图片预览"}
          </div>
        )}

        {/* Right Controls: PSD Meta Badge, Background & Zoom */}
        <div className="flex items-center gap-2">
          {isPsdFile && item.new_storage_state === "metadata_only" && onPullMetadataBlob && (
            <button
              onClick={onPullMetadataBlob}
              disabled={pullingBlob}
              title="当前为轻量 PNG 预览（未拷贝原 PSD 占盘）；点击可从 NAS 补拉完整 PSD 原文件存档"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-violet-500/15 hover:bg-violet-500/25 border border-violet-500/35 text-violet-300 text-[10.5px] font-medium cursor-pointer disabled:opacity-50"
            >
              {pullingBlob ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <DownloadCloud className="w-3 h-3" />
              )}
              {item.new_meta?.psd?.preview_source === "embedded_thumb"
                ? "内嵌预览 · 补拉高清原文件"
                : "合成预览 · 补拉原文件"}
            </button>
          )}
          {/* Slice Guides + Alpha + Eyedropper + 9-Slice */}
          <div className="flex items-center gap-1 flex-wrap">
            <button
              onClick={toggleTrimBox}
              title="显示非透明实体包围盒与四周透明留白像素"
              className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                showTrimBox
                  ? "bg-amber-500/18 border-amber-400/50 text-amber-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <BoxSelect className="w-3 h-3" />
              实体框
            </button>
            <button
              onClick={toggleCenterGuide}
              title="显示切图中心十字准星"
              className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                showCenterGuide
                  ? "bg-sky-500/18 border-sky-400/50 text-sky-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <Crosshair className="w-3 h-3" />
              十字线
            </button>
            <div
              className="inline-flex items-center rounded-md border border-border-subtle bg-bg-base p-0.5 text-[10px] font-mono"
              title="RGB / Alpha 单通道检视（排查 ORM / Mask 贴图与微透明噪点）"
            >
              {(
                [
                  ["rgba", "全", "text-text-primary bg-indigo-600/25 border-indigo-400/50"],
                  ["r", "R", "text-rose-300 bg-rose-500/25 border-rose-400/50"],
                  ["g", "G", "text-emerald-300 bg-emerald-500/25 border-emerald-400/50"],
                  ["b", "B", "text-sky-300 bg-sky-500/25 border-sky-400/50"],
                  ["alpha", "A", "text-pink-300 bg-pink-500/25 border-pink-400/50"],
                ] as [ChannelViewMode, string, string][]
              ).map(([ch, lbl, activeCls]) => (
                <button
                  key={ch}
                  onClick={() => setChannelMode(ch)}
                  className={`px-1.5 py-0.5 rounded border cursor-pointer transition ${
                    channelMode === ch
                      ? activeCls
                      : "border-transparent text-text-muted hover:text-text-primary"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <button
              onClick={() =>
                setTileMode((m) => (m === 1 ? 2 : m === 2 ? 3 : 1))
              }
              title="无缝贴图平铺预览（循环切换 1× / 2×2 / 3×3，检查接缝穿帮）"
              className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                tileMode > 1
                  ? "bg-teal-500/20 border-teal-400/55 text-teal-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <Repeat className="w-3 h-3" />
              {tileMode === 1 ? "平铺" : `${tileMode}×${tileMode}`}
            </button>
            <button
              onClick={() => {
                setEyedropperOn((v) => !v);
                setPixelSample(null);
              }}
              title="像素吸管取色（也可随时按住 Alt 悬停取色，左键点击复制 HEX）"
              className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                eyedropperActive
                  ? "bg-cyan-500/20 border-cyan-400/55 text-cyan-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <Pipette className="w-3 h-3" />
              吸管
            </button>
            <button
              onClick={() => setNineSliceOpen((v) => !v)}
              title="开启/关闭交互式 UI 九宫格（9-Slice）编辑器：支持画布拖拽、智能识别、实时拉伸预览与写入备注"
              className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                nineSliceOpen
                  ? "bg-emerald-500/20 border-emerald-400/55 text-emerald-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <Grid3X3 className="w-3 h-3" />
              九宫格
            </button>
            {projectId && (
              <button
                onClick={() => {
                  setAnnotateMode((v) => {
                    const next = !v;
                    if (next) setEyedropperOn(false);
                    return next;
                  });
                }}
                title="画布图钉/红框批注模式（单击打红圈，拖拽画红框，支持一键合成返修图发给美术）"
                className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                  annotateMode || currentAnnotations.length > 0
                    ? "bg-rose-500/20 border-rose-400/55 text-rose-300"
                    : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
                }`}
              >
                <MapPin className="w-3 h-3" />
                批注
                {currentAnnotations.length > 0 && (
                  <span className="px-1 rounded-full bg-rose-500 text-white text-[9.5px] font-bold">
                    {currentAnnotations.length}
                  </span>
                )}
              </button>
            )}
            {canRunOcr && (
              <button
                onClick={() => handleToggleOrRunOcr(false)}
                disabled={ocrLoading}
                title="PP-OCRv5 标注图文字识别并偏移叠层对比（画布右键也可触发）"
                className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                  ocrVisible || ocrLoading
                    ? "bg-emerald-500/25 border-emerald-400/60 text-emerald-200"
                    : "bg-bg-base border-border-subtle text-text-muted hover:text-emerald-300"
                }`}
              >
                {ocrLoading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <ScanText className="w-3 h-3" />
                )}
                OCR
                {ocrResult && (
                  <span className="px-1 rounded-full bg-emerald-500/30 text-emerald-100 text-[9.5px] font-mono">
                    {ocrResult.lines.length}
                  </span>
                )}
              </button>
            )}
          </div>

          {/* Background Switcher */}
          <div className="flex items-center gap-1 bg-bg-base border border-border-subtle rounded-lg p-0.5">
            {(
              [
                ["checker", "棋盘", "checkerboard-bg"],
                ["dark", "黑", "bg-[#090a0e]"],
                ["gray", "灰", "bg-[#64748b]"],
                ["light", "白", "bg-white"],
              ] as const
            ).map(([val, title, swatch]) => (
              <button
                key={val}
                title={`画布底色: ${title}`}
                onClick={() => setBg(val)}
                className={`w-5 h-5 rounded border transition cursor-pointer ${swatch} ${
                  bg === val ? "border-indigo-400 ring-1 ring-indigo-400" : "border-border-strong/60"
                }`}
              />
            ))}
          </div>

          {/* Zoom Controls */}
          <div className="flex items-center gap-0.5 bg-bg-base border border-border-subtle rounded-lg px-1 py-0.5 text-[11px]">
            <button
              onClick={() => setZoom((z) => Math.max(0.25, Number((z / 1.25).toFixed(2))))}
              className="p-1 text-text-muted hover:text-text-primary cursor-pointer"
              title="缩小"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className="px-1.5 font-mono text-text-primary hover:bg-bg-hover rounded cursor-pointer"
              title={`点击适配窗口（当前实际像素比例 ${actualPixelPct}%）`}
            >
              {actualPixelPct}%
            </button>
            <button
              onClick={() => {
                const oneToOne = Math.max(0.15, Math.min(16, Number((1 / Math.max(0.05, primaryFitScale)).toFixed(3))));
                setZoom(oneToOne);
                setPan({ x: 0, y: 0 });
              }}
              className={`px-1.5 py-0.5 rounded font-mono text-[10px] cursor-pointer ${
                Math.abs(actualPixelPct - 100) <= 1
                  ? "bg-indigo-600/25 text-indigo-300 font-semibold"
                  : "text-text-muted hover:text-text-primary hover:bg-bg-hover"
              }`}
              title="切换为真实 1:1 物理像素大小"
            >
              1:1
            </button>
            <button
              onClick={() => setZoom((z) => Math.min(16, Number((z * 1.25).toFixed(2))))}
              className="p-1 text-text-muted hover:text-text-primary cursor-pointer"
              title="放大"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className="p-1 text-text-muted hover:text-text-primary cursor-pointer"
              title="适配居中"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
            <button
              onClick={() => setPixelated((p) => !p)}
              title="高倍缩放时保持像素锐利（关闭插值模糊）"
              className={`p-1 rounded cursor-pointer ${
                pixelated ? "text-indigo-400 bg-indigo-500/15" : "text-text-muted hover:text-text-primary"
              }`}
            >
              <Grid className="w-3 h-3" />
            </button>
          </div>
        </div>
      </div>

      {/* Anchor Alignment Sub-toolbar for Swipe/Overlay when dimensions differ */}
      {canRunOcr && (ocrVisible || ocrLoading) && (
        <OcrOverlayControlBar
          result={ocrResult}
          loading={ocrLoading}
          onRefresh={() => handleToggleOrRunOcr(true)}
          onClose={() => setOcrVisible(ocrKey, false)}
          onCopyAll={(txt) => {
            navigator.clipboard.writeText(txt);
            onToast?.("info", `已复制全部 ${ocrResult?.lines.length ?? 0} 行 OCR 文字`);
          }}
          onCopyLine={(txt) => onToast?.("info", `已复制：${txt.slice(0, 40)}`)}
        />
      )}

      {canCompareImages && (mode === "swipe" || mode === "overlay") && hasDimDiff && (
        <div className="px-3 py-1 border-b border-border-subtle bg-rose-500/6 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-rose-300 font-medium">
            已锁定新旧图同比例渲染（{oldKnownW}×{oldKnownH} vs {newKnownW}×{newKnownH}）
          </span>
          <div className="flex items-center gap-1">
            <span className="text-text-muted">对齐锚点:</span>
            {(
              [
                ["center", "居中"],
                ["top-left", "左上角"],
                ["bottom-center", "底边居中"],
              ] as [SliceAnchorAlign, string][]
            ).map(([val, lbl]) => (
              <button
                key={val}
                onClick={() => setAnchorAlign(val)}
                className={`px-2 py-0.5 rounded border text-[10.5px] cursor-pointer transition ${
                  anchorAlign === val
                    ? "bg-indigo-600/25 border-indigo-500/50 text-indigo-200 font-medium"
                    : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Interactive 9-Slice Control Sub-toolbar */}
      {nineSliceOpen && (
        <NineSliceControlBar
          guides={nineSlice}
          width={primaryW ?? primaryImgEl?.naturalWidth ?? 0}
          height={primaryH ?? primaryImgEl?.naturalHeight ?? 0}
          symmetry={nineSliceSymmetry}
          previewOpen={nineSlicePreviewOpen}
          onSymmetryChange={setNineSliceSymmetry}
          onChange={handleNineSliceChange}
          onAutoDetect={handleAutoDetectNineSlice}
          onTogglePreview={() => setNineSlicePreviewOpen((v) => !v)}
          onCopyUnity={handleCopyUnityNineSlice}
          onApplyToNote={
            onApplyNineSliceNote ? () => onApplyNineSliceNote(nineSlice) : undefined
          }
        />
      )}

      {/* Visual Pin / Rework Annotation Control Bar */}
      {projectId && (
        <AnnotationControlBar
          annotateMode={annotateMode}
          currentAnnotations={currentAnnotations}
          historyAnnotations={historyAnnotations}
          showHistory={showHistoryPins}
          reviewStatus={item.review_status}
          onToggleHistory={() => setShowHistoryPins((v) => !v)}
          onToggleResolved={handleToggleAnnotationResolved}
          onDelete={handleDeleteAnnotation}
          onCopyAnnotatedImage={handleCopyAnnotatedImage}
          onRejectAsset={onRejectItem}
        />
      )}

      {/* Mode-specific Sub-toolbar */}
      {canCompareImages && mode === "overlay" && (
        <div className="px-3 py-1.5 border-b border-border-subtle bg-bg-surface/50 flex items-center gap-3 text-xs">
          <span className="text-text-muted">新版透明度</span>
          <input
            type="range"
            min={0}
            max={100}
            value={spaceFlashOld ? 0 : overlayOpacity}
            onChange={(e) => setOverlayOpacity(Number(e.target.value))}
            className="w-40 accent-indigo-500"
          />
          <span className="font-mono text-[11px] text-text-primary w-9">
            {spaceFlashOld ? 0 : overlayOpacity}%
          </span>
          <span
            className={`ml-auto px-2 py-0.5 rounded-full text-[11px] border ${
              spaceFlashOld
                ? "bg-amber-500/20 border-amber-400 text-amber-300 font-semibold"
                : "bg-bg-elevated border-border-subtle text-text-muted"
            }`}
          >
            {spaceFlashOld ? "正在闪看：旧版" : "提示：长按 Space 键闪切旧版"}
          </span>
        </div>
      )}

      {canCompareImages && mode === "pixel" && (
        <div className="px-3 py-1.5 border-b border-border-subtle bg-bg-surface/50 flex flex-wrap items-center gap-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-text-muted">色差容差</span>
            <input
              type="range"
              min={0}
              max={30}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="w-28 accent-indigo-500"
            />
            <span className="font-mono text-[11px] w-6">{threshold}</span>
          </div>

          {pixelDiff && !pixelLoading && (
            <div className="flex items-center gap-2 ml-auto text-[11px]">
              <span className="px-2 py-0.5 rounded-full bg-pink-500/20 border border-pink-500/40 text-pink-300 font-mono font-semibold">
                变动像素 {pixelDiff.changed_pct.toFixed(2)}% ({pixelDiff.changed_pixels.toLocaleString()} px)
              </span>
              <span className="hidden xl:inline text-text-muted">
                <span className="text-pink-400">■</span>修改 <span className="text-emerald-400">■</span>扩大{" "}
                <span className="text-orange-400">■</span>裁切
              </span>
            </div>
          )}
        </div>
      )}

      {/* Main Viewport Stage */}
      <div
        ref={setStageNode}
        onWheel={handleWheel}
        onMouseDown={startPan}
        onMouseMove={moveStage}
        onMouseUp={endDrag}
        onDoubleClick={() => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        }}
        onContextMenu={handleStageContextMenu}
        onMouseLeave={() => {
          endDrag();
          setCrosshair(null);
          setPixelSample(null);
        }}
        className={`relative flex-1 min-h-0 overflow-hidden bg-[#101219] ${
          eyedropperActive ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing"
        }`}
      >
        {/* Mode 1: Side by Side */}
        {canCompareImages && mode === "side" && oldUrl && newUrl && (
          <div className="w-full h-full grid grid-cols-2 divide-x divide-indigo-500/40">
            {[
              { label: "旧版", url: oldUrl, w: oldKnownW, h: oldKnownH, isNew: false },
              { label: "新版", url: newUrl, w: newKnownW, h: newKnownH, isNew: true },
            ].map((panel) => (
              <div
                key={panel.label}
                onMouseMove={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setCrosshair({
                    x: ((e.clientX - r.left) / r.width) * 100,
                    y: ((e.clientY - r.top) / r.height) * 100,
                  });
                }}
                className="relative w-full h-full flex items-center justify-center overflow-hidden p-4"
              >
                <span className="absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded bg-black/65 text-white text-[11px] font-medium backdrop-blur-sm">
                  {panel.label}
                  {panel.w && panel.h ? ` · ${panel.w}×${panel.h}` : ""}
                </span>
                <SliceCanvasBox
                  src={panel.url}
                  alt={panel.label}
                  canvasBg={bg}
                  stageWidth={Math.max(80, Math.floor(stageMeasure.width / 2))}
                  stageHeight={stageMeasure.height}
                  knownWidth={panel.w}
                  knownHeight={panel.h}
                  zoom={zoom}
                  pan={pan}
                  pixelated={pixelated && zoom * primaryFitScale >= 2}
                  showTrimBox={showTrimBox}
                  showCrosshair={showCenterGuide}
                  channelMode={channelMode}
                tileMode={tileMode}
                  nineSlice={nineSliceOpen ? nineSlice : null}
                  nineSliceSymmetry={nineSliceSymmetry}
                  onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
                  onImageReady={panel.isNew ? setPrimaryImgEl : undefined}
                  eyedropperActive={eyedropperActive}
                  onPixelHover={setPixelSample}
                  onPixelClick={handlePixelClick}
                  paddingPx={32}
                  onBoundsReady={panel.isNew ? setActiveBounds : undefined}
                >
                  {panel.isNew && projectId && (
                    <AnnotationCanvasOverlay
                      active={annotateMode}
                      zoom={zoom}
                      currentAnnotations={currentAnnotations}
                      historyAnnotations={historyAnnotations}
                      showHistory={showHistoryPins}
                      onCreate={handleCreateAnnotation}
                      onToggleResolved={handleToggleAnnotationResolved}
                      onDelete={handleDeleteAnnotation}
                    />
                  )}
                  {panel.isNew && (
                    <OcrCanvasOverlay
                      result={ocrResult}
                      loading={ocrLoading}
                      visible={ocrVisible || ocrLoading}
                      zoom={zoom}
                      fitScale={primaryFitScale}
                      onCopyLine={(txt) => onToast?.("info", `已复制：${txt.slice(0, 40)}`)}
                    />
                  )}
                </SliceCanvasBox>
                {crosshair && (
                  <>
                    <div
                      style={{ left: `${crosshair.x}%` }}
                      className="absolute top-0 bottom-0 w-px bg-indigo-400/50 pointer-events-none"
                    />
                    <div
                      style={{ top: `${crosshair.y}%` }}
                      className="absolute left-0 right-0 h-px bg-indigo-400/50 pointer-events-none"
                    />
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Mode 2: Swipe Curtain */}
        {canCompareImages && mode === "swipe" && oldUrl && newUrl && (
          <div className="relative w-full h-full flex items-center justify-center">
            <span className="absolute top-2.5 left-2.5 z-20 px-2 py-0.5 rounded bg-black/65 text-white text-[11px] font-medium">
              旧版{oldKnownW && oldKnownH ? ` · ${oldKnownW}×${oldKnownH}` : ""}
            </span>
            <span className="absolute top-2.5 right-2.5 z-20 px-2 py-0.5 rounded bg-indigo-600/85 text-white text-[11px] font-medium">
              新版{newKnownW && newKnownH ? ` · ${newKnownW}×${newKnownH}` : ""}
            </span>

            {/* Base: Old Image */}
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <SliceCanvasBox
                src={oldUrl}
                alt="old"
                canvasBg={bg}
                stageWidth={stageMeasure.width}
                stageHeight={stageMeasure.height}
                knownWidth={oldKnownW}
                knownHeight={oldKnownH}
                forcedFitScale={sharedFitted?.fitScale ?? null}
                anchorRefBox={sharedFitted ? { width: sharedFitted.width, height: sharedFitted.height } : null}
                anchorAlign={anchorAlign}
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom * primaryFitScale >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCenterGuide}
                channelMode={channelMode}
                tileMode={tileMode}
                nineSlice={nineSliceOpen ? nineSlice : null}
                nineSliceSymmetry={nineSliceSymmetry}
                onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
                paddingPx={36}
              />
            </div>

            {/* Top clipped: New Image */}
            <div
              style={{ clipPath: `inset(0 0 0 ${swipePct}%)` }}
              className="absolute inset-0 flex items-center justify-center pointer-events-none"
            >
              <SliceCanvasBox
                src={newUrl}
                alt="new"
                canvasBg={bg}
                stageWidth={stageMeasure.width}
                stageHeight={stageMeasure.height}
                knownWidth={newKnownW}
                knownHeight={newKnownH}
                forcedFitScale={sharedFitted?.fitScale ?? null}
                anchorRefBox={sharedFitted ? { width: sharedFitted.width, height: sharedFitted.height } : null}
                anchorAlign={anchorAlign}
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom * primaryFitScale >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCenterGuide}
                channelMode={channelMode}
                tileMode={tileMode}
                nineSlice={nineSliceOpen ? nineSlice : null}
                nineSliceSymmetry={nineSliceSymmetry}
                onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
                onImageReady={setPrimaryImgEl}
                eyedropperActive={eyedropperActive}
                onPixelHover={setPixelSample}
                onPixelClick={handlePixelClick}
                paddingPx={36}
                onBoundsReady={setActiveBounds}
              >
                {projectId && (
                  <AnnotationCanvasOverlay
                    active={annotateMode}
                    zoom={zoom}
                    currentAnnotations={currentAnnotations}
                    historyAnnotations={historyAnnotations}
                    showHistory={showHistoryPins}
                    onCreate={handleCreateAnnotation}
                    onToggleResolved={handleToggleAnnotationResolved}
                    onDelete={handleDeleteAnnotation}
                  />
                )}
                <OcrCanvasOverlay
                  result={ocrResult}
                  loading={ocrLoading}
                  visible={ocrVisible || ocrLoading}
                  zoom={zoom}
                  fitScale={primaryFitScale}
                  onCopyLine={(txt) => onToast?.("info", `已复制：${txt.slice(0, 40)}`)}
                />
              </SliceCanvasBox>
            </div>

            {/* Draggable Handle */}
            <div
              style={{ left: `${swipePct}%` }}
              onMouseDown={(e) => {
                e.stopPropagation();
                draggingSwipe.current = true;
              }}
              className="absolute top-0 bottom-0 w-0.5 bg-indigo-400 shadow-[0_0_12px_rgba(99,102,241,0.9)] cursor-ew-resize z-30"
            >
              <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-indigo-600 border-2 border-white shadow-lg flex items-center justify-center text-white">
                <MoveHorizontal className="w-3.5 h-3.5" />
              </div>
            </div>
          </div>
        )}

        {/* Mode 3: Onion-Skin Overlay */}
        {canCompareImages && mode === "overlay" && oldUrl && newUrl && (
          <div className="relative w-full h-full flex items-center justify-center">
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <SliceCanvasBox
                src={oldUrl}
                alt="old"
                canvasBg={bg}
                stageWidth={stageMeasure.width}
                stageHeight={stageMeasure.height}
                knownWidth={oldKnownW}
                knownHeight={oldKnownH}
                forcedFitScale={sharedFitted?.fitScale ?? null}
                anchorRefBox={sharedFitted ? { width: sharedFitted.width, height: sharedFitted.height } : null}
                anchorAlign={anchorAlign}
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom * primaryFitScale >= 2}
                showTrimBox={false}
                showCrosshair={false}
                channelMode={channelMode}
                tileMode={tileMode}
                paddingPx={36}
              />
            </div>
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <SliceCanvasBox
                src={newUrl}
                alt="new"
                canvasBg={bg}
                stageWidth={stageMeasure.width}
                stageHeight={stageMeasure.height}
                knownWidth={newKnownW}
                knownHeight={newKnownH}
                forcedFitScale={sharedFitted?.fitScale ?? null}
                anchorRefBox={sharedFitted ? { width: sharedFitted.width, height: sharedFitted.height } : null}
                anchorAlign={anchorAlign}
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom * primaryFitScale >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCenterGuide}
                channelMode={channelMode}
                tileMode={tileMode}
                nineSlice={nineSliceOpen ? nineSlice : null}
                nineSliceSymmetry={nineSliceSymmetry}
                onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
                onImageReady={setPrimaryImgEl}
                eyedropperActive={eyedropperActive}
                onPixelHover={setPixelSample}
                onPixelClick={handlePixelClick}
                opacity={spaceFlashOld ? 0 : overlayOpacity / 100}
                paddingPx={36}
                onBoundsReady={setActiveBounds}
                className="transition-opacity duration-75"
              >
                {projectId && (
                  <AnnotationCanvasOverlay
                    active={annotateMode}
                    zoom={zoom}
                    currentAnnotations={currentAnnotations}
                    historyAnnotations={historyAnnotations}
                    showHistory={showHistoryPins}
                    onCreate={handleCreateAnnotation}
                    onToggleResolved={handleToggleAnnotationResolved}
                    onDelete={handleDeleteAnnotation}
                  />
                )}
                <OcrCanvasOverlay
                  result={ocrResult}
                  loading={ocrLoading}
                  visible={ocrVisible || ocrLoading}
                  zoom={zoom}
                  fitScale={primaryFitScale}
                  onCopyLine={(txt) => onToast?.("info", `已复制：${txt.slice(0, 40)}`)}
                />
              </SliceCanvasBox>
            </div>
          </div>
        )}

        {/* Mode 4: Pixel Diff Mask */}
        {canCompareImages && mode === "pixel" && (
          <div className="relative w-full h-full flex items-center justify-center">
            {pixelLoading ? (
              <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-black/70 text-white text-xs">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                正在进行逐像素 RGBA 差异计算...
              </div>
            ) : pixelError ? (
              <div className="px-4 py-2 rounded-lg bg-rose-950/90 text-rose-200 text-xs">
                像素对比失败: {pixelError}
              </div>
            ) : pixelDiff ? (
              <SliceCanvasBox
                src={`data:image/png;base64,${pixelDiff.png_base64}`}
                alt="pixel diff"
                canvasBg={bg}
                stageWidth={stageMeasure.width}
                stageHeight={stageMeasure.height}
                knownWidth={Math.max(oldKnownW ?? 0, newKnownW ?? 0) || null}
                knownHeight={Math.max(oldKnownH ?? 0, newKnownH ?? 0) || null}
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom >= 2}
                showTrimBox={false}
                showCrosshair={showCenterGuide}
                paddingPx={36}
              />
            ) : null}
          </div>
        )}

        {/* Single Image View (Added / Deleted / Renamed) */}
        {canShowSingleImage && (
          <div className="relative w-full h-full flex items-center justify-center">
            <SliceCanvasBox
              src={(newUrl ?? oldUrl)!}
              alt={item.rel_path}
              canvasBg={bg}
              stageWidth={stageMeasure.width}
              stageHeight={stageMeasure.height}
              knownWidth={newUrl ? newKnownW : oldKnownW}
              knownHeight={newUrl ? newKnownH : oldKnownH}
              zoom={zoom}
              pan={pan}
              pixelated={pixelated && zoom * primaryFitScale >= 2}
              showTrimBox={showTrimBox}
              showCrosshair={showCenterGuide}
              channelMode={channelMode}
                tileMode={tileMode}
              nineSlice={nineSliceOpen ? nineSlice : null}
              nineSliceSymmetry={nineSliceSymmetry}
              onNineSliceChange={nineSliceOpen ? handleNineSliceChange : undefined}
              onImageReady={setPrimaryImgEl}
              eyedropperActive={eyedropperActive}
              onPixelHover={setPixelSample}
              onPixelClick={handlePixelClick}
              opacity={item.change_type === "deleted" ? 0.75 : 1}
              paddingPx={36}
              onBoundsReady={setActiveBounds}
            >
              {projectId && (
                <AnnotationCanvasOverlay
                  active={annotateMode}
                  zoom={zoom}
                  currentAnnotations={currentAnnotations}
                  historyAnnotations={historyAnnotations}
                  showHistory={showHistoryPins}
                  onCreate={handleCreateAnnotation}
                  onToggleResolved={handleToggleAnnotationResolved}
                  onDelete={handleDeleteAnnotation}
                />
              )}
              <OcrCanvasOverlay
                result={ocrResult}
                loading={ocrLoading}
                visible={ocrVisible || ocrLoading}
                zoom={zoom}
                fitScale={primaryFitScale}
                onCopyLine={(txt) => onToast?.("info", `已复制：${txt.slice(0, 40)}`)}
              />
            </SliceCanvasBox>
          </div>
        )}

        {/* Live 9-Patch Stretch Preview PiP */}
        {nineSliceOpen &&
          nineSlicePreviewOpen &&
          primaryImgEl &&
          (canCompareImages || canShowSingleImage) &&
          mode !== "pixel" && (
            <NineSliceStretchPreview
              image={primaryImgEl}
              guides={nineSlice}
              canvasBg={bg}
              onClose={() => setNineSlicePreviewOpen(false)}
            />
          )}

        {/* Bottom-left Slice Dimensions & Trim Metrics HUD + Bottom-right Pixel Sample */}
        {(canCompareImages || canShowSingleImage) && mode !== "pixel" && (
          <SliceMetricsHud
            width={newUrl ? newKnownW : oldKnownW}
            height={newUrl ? newKnownH : oldKnownH}
            bounds={activeBounds}
            showTrimBox={showTrimBox}
            pixelSample={pixelSample}
            channelMode={channelMode}
                tileMode={tileMode}
          />
        )}
      </div>
    </div>
  );
};
