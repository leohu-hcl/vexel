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
  Layers,
  Loader2,
  Maximize2,
  MoveHorizontal,
  Palette,
  RotateCcw,
  ScanEye,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api, blobUrl, formatBytes, previewUrl } from "../api/tauri";
import type { DiffItem, PixelDiffSummary } from "../types";
import { copyImageUrlToClipboard, openContextMenu } from "./ContextMenu";
import {
  type AlphaBounds,
  loadBoolPref,
  saveBoolPref,
  SLICE_PREF_KEYS,
  SliceCanvasBox,
  SliceMetricsHud,
  useMeasuredStage,
} from "./SliceInspectFrame";

export type DiffViewMode = "side" | "swipe" | "overlay" | "pixel";
export type CanvasBg = "checker" | "dark" | "light" | "gray";

interface Props {
  item: DiffItem;
  defaultBg?: string;
  onPullMetadataBlob?: () => Promise<void>;
  pullingBlob?: boolean;
  onRefreshPsdPreview?: () => Promise<void>;
  refreshingPsd?: boolean;
  onExportNew?: () => void;
  onExportOld?: () => void;
  onOpenNas?: () => void;
  onToast?: (kind: "success" | "info" | "error", text: string) => void;
}

export const VisualDiffCanvas: React.FC<Props> = ({
  item,
  defaultBg = "checker",
  onPullMetadataBlob,
  pullingBlob = false,
  onRefreshPsdPreview,
  refreshingPsd = false,
  onExportNew,
  onExportOld,
  onOpenNas,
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

  // Reset pan/zoom and pixel diff cache when switching item
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setSwipePct(50);
    setPixelDiff(null);
    setPixelError(null);
  }, [item.rel_path, item.content_fingerprint]);

  // Keyboard shortcuts: 1/2/3/4 switch mode, Space flash-compare old image
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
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
    setZoom((z) => Math.max(0.15, Math.min(16, Number((z * factor).toFixed(2)))));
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
          {/* Slice Guides */}
          <div className="flex items-center gap-1">
            <button
              onClick={toggleTrimBox}
              title="显示非透明实体包围盒与四周透明留白像素"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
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
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[10.5px] cursor-pointer transition ${
                showCenterGuide
                  ? "bg-sky-500/18 border-sky-400/50 text-sky-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <Crosshair className="w-3 h-3" />
              十字线
            </button>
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
              title="重置缩放与居中"
            >
              {Math.round(zoom * 100)}%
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
        onContextMenu={handleStageContextMenu}
        onMouseLeave={() => {
          endDrag();
          setCrosshair(null);
        }}
        className="relative flex-1 min-h-0 overflow-hidden bg-[#101219] cursor-grab active:cursor-grabbing"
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
                  pixelated={pixelated && zoom >= 2}
                  showTrimBox={showTrimBox}
                  showCrosshair={showCenterGuide}
                  paddingPx={32}
                  onBoundsReady={panel.isNew ? setActiveBounds : undefined}
                />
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
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCenterGuide}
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
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCenterGuide}
                paddingPx={36}
                onBoundsReady={setActiveBounds}
              />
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
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom >= 2}
                showTrimBox={false}
                showCrosshair={false}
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
                zoom={zoom}
                pan={pan}
                pixelated={pixelated && zoom >= 2}
                showTrimBox={showTrimBox}
                showCrosshair={showCenterGuide}
                opacity={spaceFlashOld ? 0 : overlayOpacity / 100}
                paddingPx={36}
                onBoundsReady={setActiveBounds}
                className="transition-opacity duration-75"
              />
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
              pixelated={pixelated && zoom >= 2}
              showTrimBox={showTrimBox}
              showCrosshair={showCenterGuide}
              opacity={item.change_type === "deleted" ? 0.75 : 1}
              paddingPx={36}
              onBoundsReady={setActiveBounds}
            />
          </div>
        )}

        {/* Bottom-left Slice Dimensions & Trim Metrics HUD */}
        {(canCompareImages || canShowSingleImage) && mode !== "pixel" && (
          <SliceMetricsHud
            width={newUrl ? newKnownW : oldKnownW}
            height={newUrl ? newKnownH : oldKnownH}
            bounds={activeBounds}
            showTrimBox={showTrimBox}
          />
        )}
      </div>
    </div>
  );
};
