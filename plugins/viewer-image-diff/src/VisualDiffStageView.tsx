import { Component, type ErrorInfo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Download,
  GitCompareArrows,
  Grid3X3,
  HardDriveDownload,
  Layers,
  Loader2,
  Minus,
  Palette,
  PanelLeft,
  Plus,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import {
  Button,
  EmptyState,
  FloatingHud,
  HudButton,
  HudDivider,
  InspectorSection,
  Kbd,
  ResizablePane,
  SegmentedControl,
  Slider,
  StatusPill,
} from "@vexel/ui-kit";
import type {
  AssetEntry,
  ComparePair,
  ContextMenuEntry,
  PluginContext,
  RegisteredCanvasTool,
  RegisteredViewer,
  StagePreviewOverride,
} from "@vexel/sdk";
import type {
  AdhocDiffSummary,
  LargeCacheProgressEvent,
  LargeCacheState,
  LargeFileCacheResult,
} from "@vexel/contracts/workspace";
import type { PixelDiffOutput } from "./types";

type DiffMode = "side" | "wipe" | "onion" | "pixel";
type CanvasBg = "checker" | "studio" | "dark" | "light";

const BG_CLASSES: Record<CanvasBg, string> = {
  checker: "vx-checkerboard",
  studio: "bg-[#191a1d]",
  dark: "bg-[#050506]",
  light: "bg-[#d4d6dc]",
};

const BG_LABEL_KEYS: Record<CanvasBg, string> = {
  checker: "stage.bg.checker",
  studio: "stage.bg.studio",
  dark: "stage.bg.dark",
  light: "stage.bg.light",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

function getLargeCacheState(entry: AssetEntry | null): LargeCacheState | null {
  if (!entry) return null;
  const v = entry.extra?.largeCacheState;
  if (v === "cached" || v === "stale" || v === "uncached") return v;
  return null;
}

function getLargeThresholdMb(entry: AssetEntry | null): number {
  const v = entry?.extra?.largeCacheThresholdMb;
  return typeof v === "number" && v > 0 ? v : 50;
}

function SlotErrorFallback({
  ctx,
  pluginId,
  label,
  errorMessage,
  onRetry,
  onDisablePlugin,
}: {
  ctx: PluginContext;
  pluginId: string;
  label: string;
  errorMessage: string;
  onRetry: () => void;
  onDisablePlugin?: (pluginId: string) => void;
}) {
  const { t } = ctx.i18n.useTranslation();
  return (
    <div className="flex-1 h-full flex flex-col items-center justify-center gap-2.5 p-6 bg-vx-ground/92 text-center">
      <AlertTriangle className="w-5 h-5 text-vx-danger" />
      <div className="text-[12.5px] font-semibold text-vx-ink">
        {t("slotError.title", { label })}
      </div>
      <div className="vx-mono text-[10.5px] text-vx-ink-muted">{pluginId}</div>
      <div className="vx-mono text-[11px] text-vx-ink-soft max-w-md break-all">
        {errorMessage}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {t("slotError.retry")}
        </Button>
        {onDisablePlugin && (
          <Button
            size="sm"
            variant="danger"
            icon={<PowerOff className="w-3 h-3" />}
            onClick={() => onDisablePlugin(pluginId)}
          >
            {t("slotError.disablePlugin")}
          </Button>
        )}
      </div>
    </div>
  );
}

class SlotErrorBoundary extends Component<
  {
    ctx: PluginContext;
    pluginId: string;
    label: string;
    onDisablePlugin?: (pluginId: string) => void;
    children: ReactNode;
  },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      `[Vexel Stage Slot] plugin=${this.props.pluginId} slot=${this.props.label} error:`,
      error,
      info.componentStack,
    );
  }

  render() {
    if (this.state.error) {
      return (
        <SlotErrorFallback
          ctx={this.props.ctx}
          pluginId={this.props.pluginId}
          label={this.props.label}
          errorMessage={this.state.error.message}
          onRetry={() => this.setState({ error: null })}
          onDisablePlugin={this.props.onDisablePlugin}
        />
      );
    }
    return this.props.children;
  }
}

export function VisualDiffStageView({
  ctx,
  panelId,
  isFocused,
}: {
  ctx: PluginContext;
  panelId?: string;
  isFocused?: boolean;
}) {
  const { t, locale, formatNumber } = ctx.i18n.useTranslation();
  const resolveText = (value: string | (() => string)) =>
    typeof value === "function" ? value() : value;
  const [asset, setAsset] = useState<AssetEntry | null>(() => ctx.host.selection.getAsset());
  const [compare, setCompare] = useState<ComparePair | null>(() => ctx.host.selection.getCompare());
  const [inspectList, setInspectList] = useState<AssetEntry[]>(() =>
    ctx.host.selection.getInspectList(),
  );
  const [previewOverride, setPreviewOverride] = useState<StagePreviewOverride | null>(() =>
    ctx.host.selection.getPreviewOverride(),
  );
  const [prevViewId, setPrevViewId] = useState<string | null>(() => ctx.host.getPreviousViewId());
  const [adhocDiff, setAdhocDiff] = useState<AdhocDiffSummary | null>(null);
  const [activeWsId, setActiveWsId] = useState<string | null>(() => ctx.host.workspaces.activeId());

  const stageRootRef = useRef<HTMLDivElement | null>(null);

  // Pluggable viewer & canvas tool contributions from other L3 plugins
  const [contribTick, setContribTick] = useState(0);
  const [viewerOverrideId, setViewerOverrideId] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const singleImgRef = useRef<HTMLImageElement | null>(null);

  const [mode, setMode] = useState<DiffMode>("wipe");
  const [bg, setBg] = useState<CanvasBg>("checker");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [pixelated, setPixelated] = useState(false);
  const [wipePct, setWipePct] = useState(50);
  const [onionOpacity, setOnionOpacity] = useState(0.5);
  const [flashOld, setFlashOld] = useState(false);
  const [crosshair, setCrosshair] = useState<{ x: number; y: number } | null>(null);
  const [tolerance, setTolerance] = useState(4);
  const [pixelDiff, setPixelDiff] = useState<PixelDiffOutput | null>(null);
  const [pixelLoading, setPixelLoading] = useState(false);
  const [queueOpen, setQueueOpen] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [hydrating, setHydrating] = useState(false);
  const [cachingLarge, setCachingLarge] = useState(false);
  const [cacheProgress, setCacheProgress] = useState<LargeCacheProgressEvent | null>(null);
  const activeTransferIdRef = useRef<string | null>(null);
  const [imgError, setImgError] = useState(false);
  const [imgRetryTick, setImgRetryTick] = useState(0);

  const draggingPan = useRef<{ startX: number; startY: number; ox: number; oy: number } | null>(
    null,
  );
  const wipeBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const subSel = ctx.host.selection.subscribe(() => {
      setAsset(ctx.host.selection.getAsset());
      setCompare(ctx.host.selection.getCompare());
      setInspectList(ctx.host.selection.getInspectList());
      setPreviewOverride(ctx.host.selection.getPreviewOverride());
      setPrevViewId(ctx.host.getPreviousViewId());
    });
    const subProg = ctx.host.onEvent<LargeCacheProgressEvent>("vexel://large-cache-progress", (ev) => {
      if (activeTransferIdRef.current && ev.transferId === activeTransferIdRef.current) {
        setCacheProgress(ev);
      }
    });
    const subWs = ctx.host.workspaces.subscribe(() => {
      setActiveWsId(ctx.host.workspaces.activeId());
    });
    const subContrib = ctx.host.contributions.subscribe(() => {
      setContribTick((t) => t + 1);
    });
    return () => {
      subSel.dispose();
      subProg.dispose();
      subWs.dispose();
      subContrib.dispose();
    };
  }, [ctx]);

  // Reset per-asset viewer override & natural dimensions when asset changes
  useEffect(() => {
    setViewerOverrideId(null);
    setNaturalSize({ width: asset?.width ?? 0, height: asset?.height ?? 0 });
  }, [asset?.assetRef.workspaceId, asset?.assetRef.relPath]);

  const matchedViewers: RegisteredViewer[] = useMemo(() => {
    void contribTick;
    if (!asset) return [];
    return ctx.host.contributions.matchViewers(asset);
  }, [asset, contribTick, ctx]);

  const hasVersioning = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("versioning.openTimeline");
  }, [contribTick, ctx]);

  const hasLaunchpad = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("workspace.openGallery");
  }, [contribTick, ctx]);

  const activeToolId = useMemo(() => {
    void contribTick;
    return ctx.host.contributions.getActiveCanvasToolId();
  }, [contribTick, ctx]);

  const matchingCanvasTools: RegisteredCanvasTool[] = useMemo(() => {
    void contribTick;
    if (!asset) return [];
    return ctx.host.contributions.listCanvasTools().filter(({ tool }) => {
      if (tool.when) return tool.when(asset);
      return asset.kind === "image" || asset.kind === "psd";
    });
  }, [asset, contribTick, ctx]);

  const activeToolEntry = useMemo(
    () => matchingCanvasTools.find(({ tool }) => tool.id === activeToolId) ?? null,
    [matchingCanvasTools, activeToolId],
  );

  const selectedViewer = useMemo(() => {
    if (matchedViewers.length === 0) return null;
    if (viewerOverrideId) {
      const hit = matchedViewers.find((v) => v.viewer.id === viewerOverrideId);
      if (hit) return hit;
    }
    return matchedViewers[0];
  }, [matchedViewers, viewerOverrideId]);

  const toggleCanvasTool = (entry: RegisteredCanvasTool) => {
    const isCurrentlyActive = activeToolId === entry.tool.id;
    const nextId = isCurrentlyActive ? null : entry.tool.id;
    ctx.host.contributions.setActiveCanvasToolId(nextId);
    entry.tool.onToggle?.(!isCurrentlyActive);
  };

  // If active workspace is an ad-hoc diff folder, load its paired change queue
  useEffect(() => {
    const ws = ctx.host.workspaces.list().find((w) => w.id === activeWsId);
    if (!ws || ws.sourceKind !== "adhoc") {
      setAdhocDiff(null);
      return;
    }
    let alive = true;
    ctx.host
      .call<AdhocDiffSummary>("local", "loadAdhocDiff", { workspaceId: ws.id })
      .then((res) => {
        if (!alive) return;
        setAdhocDiff(res);
        if (!ctx.host.selection.getCompare() && res.items[0]) {
          ctx.host.selection.setCompare({
            left: res.items[0].oldAsset ?? null,
            right: res.items[0].newAsset ?? null,
            leftLabel: res.leftLabel,
            rightLabel: res.rightLabel,
            title: res.items[0].relPath,
          });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeWsId, ctx]);

  const isDiffMode = Boolean(compare?.left || compare?.right);

  const inspectIdx = useMemo(() => {
    if (!asset || inspectList.length < 2) return -1;
    return inspectList.findIndex(
      (it) =>
        it.assetRef.workspaceId === asset.assetRef.workspaceId &&
        it.assetRef.relPath === asset.assetRef.relPath &&
        (it.assetRef.revisionId ?? null) === (asset.assetRef.revisionId ?? null),
    );
  }, [asset, inspectList]);

  const adhocIdx = useMemo(() => {
    if (!adhocDiff || !compare?.title) return -1;
    return adhocDiff.items.findIndex((it) => it.relPath === compare.title);
  }, [adhocDiff, compare?.title]);

  const stepAdhocDiff = (delta: -1 | 1) => {
    if (!adhocDiff || adhocDiff.items.length < 2 || adhocIdx < 0) return;
    const nextIdx = adhocIdx + delta;
    if (nextIdx < 0 || nextIdx >= adhocDiff.items.length) return;
    const item = adhocDiff.items[nextIdx];
    ctx.host.selection.setCompare({
      left: item.oldAsset ?? null,
      right: item.newAsset ?? null,
      leftLabel: adhocDiff.leftLabel,
      rightLabel: adhocDiff.rightLabel,
      title: item.relPath,
    });
  };

  const backLabel = useMemo(() => {
    void contribTick;
    void locale;
    if (!prevViewId) return t("stage.back");
    const prev = ctx.host.contributions.listViews().find((v) => v.id === prevViewId);
    if (!prev) return t("stage.back");
    return t("stage.backTo", { target: prev.shortLabel ?? prev.title });
  }, [prevViewId, contribTick, ctx, t, locale]);

  // Keyboard shortcuts: Esc back/close, Left/Right prev/next asset, 1-4 diff modes, 0 reset view, Space flash old
  // Isolated to this panel when focused so side-by-side dock layouts never hijack sibling views.
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (!stageRootRef.current || stageRootRef.current.offsetParent === null) return;
      if (isFocused === false) return;
      if (ctx.host.layout && !ctx.host.layout.isPanelFocused(panelId ?? "image-diff")) return;
      if (ctx.host.isOverlayOpen()) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "Escape") {
        if (!isDiffMode && activeToolId) {
          e.preventDefault();
          ctx.host.contributions.setActiveCanvasToolId(null);
          return;
        }
        if (prevViewId && prevViewId !== "image-diff") {
          e.preventDefault();
          ctx.host.goBack();
          return;
        }
        if (isDiffMode) {
          e.preventDefault();
          ctx.host.selection.setCompare(null);
          return;
        }
      }

      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !activeToolEntry?.tool.capturesArrowKeys) {
        const delta: -1 | 1 = e.key === "ArrowLeft" ? -1 : 1;
        if (!isDiffMode && inspectList.length > 1) {
          e.preventDefault();
          ctx.host.selection.stepInspect(delta);
          return;
        }
        if (isDiffMode && adhocDiff && adhocDiff.items.length > 1 && adhocIdx >= 0) {
          e.preventDefault();
          stepAdhocDiff(delta);
          return;
        }
      }

      if (isDiffMode) {
        if (e.key === "1") setMode("side");
        else if (e.key === "2") setMode("wipe");
        else if (e.key === "3") setMode("onion");
        else if (e.key === "4") setMode("pixel");
        else if (e.code === "Space" && mode === "onion") {
          e.preventDefault();
          setFlashOld(true);
        }
      } else if (!selectedViewer && asset) {
        const keyLower = e.key.toLowerCase();
        const hitTool = matchingCanvasTools.find(
          ({ tool }) => tool.shortcut && tool.shortcut.toLowerCase() === keyLower,
        );
        if (hitTool) {
          e.preventDefault();
          toggleCanvasTool(hitTool);
          return;
        }
      }

      if (e.key === "0") {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setFlashOld(false);
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    };
  }, [
    mode,
    isDiffMode,
    selectedViewer,
    asset,
    matchingCanvasTools,
    activeToolId,
    activeToolEntry,
    prevViewId,
    inspectList.length,
    adhocDiff,
    adhocIdx,
    isFocused,
    panelId,
    ctx,
  ]);

  // Compute Rust RGBA pixel diff when in mode 4
  useEffect(() => {
    if (mode !== "pixel" || !compare?.left || !compare?.right) {
      setPixelDiff(null);
      return;
    }
    let alive = true;
    setPixelLoading(true);
    ctx.host
      .call<PixelDiffOutput>("media", "pixelDiff", {
        workspaceIdA: compare.left.assetRef.workspaceId,
        relPathA: compare.left.assetRef.relPath,
        sha256A:
          compare.left.assetRef.locator.kind === "cas"
            ? compare.left.assetRef.locator.sha256
            : undefined,
        workspaceIdB: compare.right.assetRef.workspaceId,
        relPathB: compare.right.assetRef.relPath,
        sha256B:
          compare.right.assetRef.locator.kind === "cas"
            ? compare.right.assetRef.locator.sha256
            : undefined,
        tolerance,
      })
      .then((res) => {
        if (alive) setPixelDiff(res);
      })
      .catch((err) => {
        if (alive) {
          ctx.host.toast("error", ctx.i18n.t("stage.toast.pixelDiffFailed", { error: String(err) }));
        }
      })
      .finally(() => {
        if (alive) setPixelLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [mode, compare, tolerance, ctx]);

  const onWheelZoom = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
    setZoom((z) => Math.max(0.15, Math.min(16, Number((z * factor).toFixed(3)))));
  };

  const startPan = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    draggingPan.current = { startX: e.clientX, startY: e.clientY, ox: pan.x, oy: pan.y };
  };

  const movePan = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setCrosshair({
      x: Math.round(((e.clientX - rect.left) / Math.max(1, rect.width)) * 100),
      y: Math.round(((e.clientY - rect.top) / Math.max(1, rect.height)) * 100),
    });
    if (!draggingPan.current) return;
    setPan({
      x: draggingPan.current.ox + (e.clientX - draggingPan.current.startX),
      y: draggingPan.current.oy + (e.clientY - draggingPan.current.startY),
    });
  };

  const endPan = () => {
    draggingPan.current = null;
  };

  const startWipeDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const update = (cx: number) => {
      const box = wipeBoxRef.current?.getBoundingClientRect();
      if (!box || box.width <= 0) return;
      setWipePct(Math.max(0, Math.min(100, ((cx - box.left) / box.width) * 100)));
    };
    update(e.clientX);
    const onM = (ev: PointerEvent) => update(ev.clientX);
    const onU = () => {
      window.removeEventListener("pointermove", onM);
      window.removeEventListener("pointerup", onU);
      window.removeEventListener("pointercancel", onU);
    };
    window.addEventListener("pointermove", onM);
    window.addEventListener("pointerup", onU);
    window.addEventListener("pointercancel", onU);
  };

  const leftUrl = compare?.left ? ctx.host.assetUrl("preview", compare.left.assetRef) : null;
  const rightUrl = compare?.right ? ctx.host.assetUrl("preview", compare.right.assetRef) : null;
  const singleUrlBase = asset ? ctx.host.assetUrl("preview", asset.assetRef) : null;
  const singleUrl = singleUrlBase
    ? imgRetryTick > 0
      ? `${singleUrlBase}${singleUrlBase.includes("?") ? "&" : "?"}r=${imgRetryTick}`
      : singleUrlBase
    : null;

  useEffect(() => {
    setImgError(false);
    setImgRetryTick(0);
  }, [singleUrlBase]);

  const activeOverride =
    asset &&
    previewOverride &&
    previewOverride.workspaceId === asset.assetRef.workspaceId &&
    previewOverride.relPath === asset.assetRef.relPath &&
    (previewOverride.revisionId ?? null) === (asset.assetRef.revisionId ?? null)
      ? previewOverride
      : null;

  const displaySingleUrl = activeOverride ? activeOverride.url : singleUrl;
  const largeCacheState = getLargeCacheState(asset);
  const showLargeCacheControl = Boolean(
    asset && !asset.assetRef.revisionId && (largeCacheState || asset.sizeBytes >= 50 * 1024 * 1024),
  );

  const handleCacheLargeAsset = async (target: AssetEntry | null, force = false) => {
    if (!target || cachingLarge) return;
    const transferId = `stg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    activeTransferIdRef.current = transferId;
    setCachingLarge(true);
    setCacheProgress({
      transferId,
      workspaceId: target.assetRef.workspaceId,
      relPath: target.assetRef.relPath,
      copiedBytes: 0,
      totalBytes: target.sizeBytes,
      percent: 0,
      bytesPerSec: 0,
      phase: "copying",
    });
    try {
      const res = await ctx.host.call<LargeFileCacheResult>("asset", "cacheLargeFile", {
        workspaceId: target.assetRef.workspaceId,
        relPath: target.assetRef.relPath,
        transferId,
        force,
      });
      ctx.host.selection.setAsset(res.entry);
      setImgError(false);
      setImgRetryTick((t) => t + 1);
      if (res.status === "up_to_date") {
        ctx.host.toast("info", t("stage.toast.largeCacheUpToDate"));
      } else if (res.status === "updated") {
        ctx.host.toast(
          "success",
          res.oldShaRemoved
            ? t("stage.toast.largeCacheUpdatedFreed", {
                size: formatBytes(res.entry.sizeBytes),
                freed: formatBytes(res.freedBytes),
              })
            : t("stage.toast.largeCacheUpdated", {
                size: formatBytes(res.entry.sizeBytes),
              }),
        );
      } else {
        ctx.host.toast(
          "success",
          t("stage.toast.largeCacheDownloaded", { size: formatBytes(res.entry.sizeBytes) }),
        );
      }
    } catch (err) {
      ctx.host.toast("error", t("stage.toast.largeCacheFailed", { error: String(err) }));
    } finally {
      activeTransferIdRef.current = null;
      setCachingLarge(false);
      setCacheProgress(null);
    }
  };

  const handleDownloadAsset = async (target: AssetEntry | null) => {
    if (!target || exporting) return;
    const defaultName = target.assetRef.relPath.split("/").pop() ?? target.assetRef.relPath;
    const destPath = await ctx.host.saveFile(t("stage.saveCopyDialogTitle"), defaultName);
    if (!destPath) return;
    setExporting(true);
    try {
      const res = await ctx.host.call<{ destPath: string; sizeBytes: number }>(
        "asset",
        "exportFile",
        {
          workspaceId: target.assetRef.workspaceId,
          relPath: target.assetRef.relPath,
          sha256:
            target.assetRef.locator.kind === "cas" ? target.assetRef.locator.sha256 : undefined,
          destPath,
        },
      );
      ctx.host.toast(
        "success",
        t("stage.toast.saveCopySuccess", {
          size: formatBytes(res.sizeBytes),
          destPath: res.destPath,
        }),
      );
    } catch (err) {
      ctx.host.toast("error", t("stage.toast.saveCopyFailed", { error: String(err) }));
    } finally {
      setExporting(false);
    }
  };

  const handleHydrateAsset = async (target: AssetEntry | null) => {
    if (!target || !target.assetRef.revisionId || hydrating || !hasVersioning) return;
    setHydrating(true);
    try {
      const updated = await ctx.host.call<AssetEntry>("snapshot", "hydrate", {
        workspaceId: target.assetRef.workspaceId,
        revId: target.assetRef.revisionId,
        relPath: target.assetRef.relPath,
      });
      ctx.host.selection.setAsset(updated);
      setImgError(false);
      setImgRetryTick((t) => t + 1);
      ctx.host.toast("success", t("stage.toast.hydrateSuccess", { relPath: target.assetRef.relPath }));
    } catch (err) {
      ctx.host.toast("error", t("stage.toast.hydrateFailed", { error: String(err) }));
    } finally {
      setHydrating(false);
    }
  };

  const imgStyle: React.CSSProperties = {
    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
    imageRendering: pixelated || zoom >= 3 ? "pixelated" : "auto",
  };

  const cycleBg = () => {
    const order: CanvasBg[] = ["checker", "studio", "dark", "light"];
    setBg(order[(order.indexOf(bg) + 1) % order.length]);
  };

  const isVisualAsset = asset ? asset.kind === "image" || asset.kind === "psd" : false;
  const imageLayerTools = matchingCanvasTools.filter(({ tool }) => (tool.layer ?? "image") === "image");
  const stageLayerTools = matchingCanvasTools.filter(({ tool }) => tool.layer === "stage");
  const singleFileName = asset ? asset.assetRef.relPath.split("/").pop() ?? asset.assetRef.relPath : "";
  const dispW = naturalSize.width || asset?.width || 0;
  const dispH = naturalSize.height || asset?.height || 0;

  const handleStageContextMenu = (e: React.MouseEvent) => {
    if (!isDiffMode && (!isVisualAsset || Boolean(selectedViewer))) return;
    e.preventDefault();
    e.stopPropagation();

    const entries: ContextMenuEntry[] = [
      {
        type: "header",
        label: isDiffMode
          ? compare?.title || t("stage.contextMenu.headerCompare")
          : singleFileName || t("stage.contextMenu.headerSingle"),
      },
      {
        label: t("stage.contextMenu.resetView"),
        icon: <RotateCcw className="w-3.5 h-3.5 text-vx-studio" />,
        shortcut: "0",
        onClick: () => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        },
      },
      {
        label: t("stage.contextMenu.zoomIn"),
        icon: <Plus className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => setZoom((z) => Math.min(16, Number((z * 1.25).toFixed(3)))),
      },
      {
        label: t("stage.contextMenu.zoomOut"),
        icon: <Minus className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => setZoom((z) => Math.max(0.15, Number((z / 1.25).toFixed(3)))),
      },
      { type: "separator" },
      {
        label: t("stage.contextMenu.pixelated"),
        icon: <Grid3X3 className="w-3.5 h-3.5 text-vx-ink-soft" />,
        checked: pixelated,
        onClick: () => setPixelated((v) => !v),
      },
      {
        label: t("stage.contextMenu.background"),
        icon: <Palette className="w-3.5 h-3.5 text-vx-ink-soft" />,
        submenu: (["checker", "studio", "dark", "light"] as CanvasBg[]).map((item) => ({
          label: t(BG_LABEL_KEYS[item]),
          checked: bg === item,
          onClick: () => setBg(item),
        })),
      },
      ...(isDiffMode
        ? [
            { type: "separator" as const },
            {
              label: t("stage.contextMenu.diffMode"),
              icon: <GitCompareArrows className="w-3.5 h-3.5 text-vx-studio" />,
              submenu: (
                [
                  ["side", t("stage.mode.side"), "1"],
                  ["wipe", t("stage.mode.wipe"), "2"],
                  ["onion", t("stage.mode.onion"), "3"],
                  ["pixel", t("stage.mode.pixel"), "4"],
                ] as [DiffMode, string, string][]
              ).map(([m, label, shortcut]) => ({
                label,
                shortcut,
                checked: mode === m,
                onClick: () => setMode(m),
              })),
            },
            {
              label: t("stage.contextMenu.exitCompare"),
              icon: <Layers className="w-3.5 h-3.5 text-vx-ink-soft" />,
              onClick: () => ctx.host.selection.setCompare(null),
            },
          ]
        : [
            ...(activeOverride
              ? [
                  { type: "separator" as const },
                  {
                    label: t("stage.contextMenu.restoreComposite"),
                    icon: <RotateCcw className="w-3.5 h-3.5 text-[#ff8ab5]" />,
                    onClick: () => ctx.host.selection.setPreviewOverride(null),
                  },
                ]
              : []),
            ...(asset
              ? [
                  { type: "separator" as const },
                  {
                    label: t("stage.contextMenu.saveCopy"),
                    icon: <Download className="w-3.5 h-3.5 text-vx-ink-soft" />,
                    disabled: exporting,
                    onClick: () => void handleDownloadAsset(asset),
                  },
                ]
              : []),
          ]),
    ];

    ctx.host.showScopedContextMenu(
      "stage.canvas",
      { asset, compare, isDiffMode, mode, zoom, bg, pixelated },
      e.clientX,
      e.clientY,
      entries,
    );
  };

  return (
    <div ref={stageRootRef} className="flex-1 h-full flex min-h-0 overflow-hidden">
      {/* Ad-hoc Multi-File Folder Diff Queue (resizable & collapsible) */}
      {adhocDiff && adhocDiff.items.length > 1 && queueOpen && (
        <ResizablePane
          side="right"
          defaultWidth={216}
          minWidth={168}
          maxWidth={420}
          storageKey="vexel.pane.stageDiffQueue"
          className="bg-vx-rail border-r border-vx-line-strong"
        >
          <div className="h-9 px-3 border-b border-vx-line-strong flex items-center justify-between gap-2">
            <span className="vx-eyebrow text-vx-ink-soft">
              {t("stage.diffQueueTitle", { count: adhocDiff.items.length })}
            </span>
            <button
              type="button"
              onClick={() => setQueueOpen(false)}
              title={t("stage.collapseDiffQueue")}
              className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120"
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-1.5 flex flex-col gap-0.5">
            {adhocDiff.items.map((item) => {
              const active = compare?.title === item.relPath;
              return (
                <button
                  key={item.relPath}
                  type="button"
                  onClick={() =>
                    ctx.host.selection.setCompare({
                      left: item.oldAsset ?? null,
                      right: item.newAsset ?? null,
                      leftLabel: adhocDiff.leftLabel,
                      rightLabel: adhocDiff.rightLabel,
                      title: item.relPath,
                    })
                  }
                  className={`h-7 px-2 rounded-[6px] flex items-center justify-between gap-2 text-left text-[11.5px] cursor-pointer transition-colors duration-120 ${
                    active
                      ? "bg-white/[0.075] text-vx-ink font-medium shadow-[inset_2px_0_0_var(--vx-studio)]"
                      : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
                  }`}
                >
                  <span className="truncate">{item.relPath}</span>
                  <span
                    className={`vx-mono text-[9.5px] uppercase shrink-0 ${
                      item.change === "added"
                        ? "text-[#6ee7b7]"
                        : item.change === "deleted"
                          ? "text-[#fca5a5]"
                          : "text-[#fcd34d]"
                    }`}
                  >
                    {item.change.slice(0, 3)}
                  </span>
                </button>
              );
            })}
          </div>
        </ResizablePane>
      )}

      {/* Main Studio Inspection / Diff Viewport */}
      <div
        onContextMenu={handleStageContextMenu}
        className={`flex-1 min-w-0 relative flex flex-col overflow-hidden ${BG_CLASSES[bg]}`}
      >
        {/* Top-left Floating Back & Prev/Next Asset Navigation Pill */}
        {(asset || isDiffMode) && (
          <div className="absolute top-3 left-3 z-30 flex items-center gap-0.5 h-[34px] rounded-[10px] border border-white/[0.11] bg-vx-hud px-1 shadow-[0_10px_26px_rgba(0,0,0,0.45)]">
            {adhocDiff && adhocDiff.items.length > 1 && !queueOpen && (
              <>
                <button
                  type="button"
                  onClick={() => setQueueOpen(true)}
                  title={t("stage.expandDiffQueue")}
                  className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120"
                >
                  <PanelLeft className="w-3.5 h-3.5" />
                </button>
                <span className="w-px h-3.5 bg-vx-line mx-0.5" />
              </>
            )}
            <button
              type="button"
              onClick={() => ctx.host.goBack()}
              title={`${backLabel} (Esc)`}
              className="h-6 px-2 rounded-[6px] inline-flex items-center gap-1.5 text-[11px] font-medium text-vx-ink hover:bg-white/[0.06] cursor-pointer whitespace-nowrap transition-colors duration-120"
            >
              <ArrowLeft className="w-3.5 h-3.5 text-vx-studio" />
              <span>{backLabel}</span>
              <Kbd>Esc</Kbd>
            </button>

            {!isDiffMode && inspectIdx >= 0 && inspectList.length > 1 && (
              <>
                <span className="w-px h-3.5 bg-vx-line mx-0.5" />
                <button
                  type="button"
                  disabled={inspectIdx <= 0}
                  title={t("stage.prevAsset")}
                  onClick={() => ctx.host.selection.stepInspect(-1)}
                  className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors duration-120"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="vx-mono text-[10.5px] text-vx-ink-soft px-1 whitespace-nowrap">
                  {inspectIdx + 1}/{inspectList.length}
                </span>
                <button
                  type="button"
                  disabled={inspectIdx >= inspectList.length - 1}
                  title={t("stage.nextAsset")}
                  onClick={() => ctx.host.selection.stepInspect(1)}
                  className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors duration-120"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </>
            )}

            {isDiffMode && adhocDiff && adhocDiff.items.length > 1 && adhocIdx >= 0 && (
              <>
                <span className="w-px h-3.5 bg-vx-line mx-0.5" />
                <button
                  type="button"
                  disabled={adhocIdx <= 0}
                  title={t("stage.prevDiffItem")}
                  onClick={() => stepAdhocDiff(-1)}
                  className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors duration-120"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="vx-mono text-[10.5px] text-vx-ink-soft px-1 whitespace-nowrap">
                  {adhocIdx + 1}/{adhocDiff.items.length}
                </span>
                <button
                  type="button"
                  disabled={adhocIdx >= adhocDiff.items.length - 1}
                  title={t("stage.nextDiffItem")}
                  onClick={() => stepAdhocDiff(1)}
                  className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors duration-120"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        )}

        {/* Top Floating Mode Switcher when comparing */}
        {isDiffMode && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2">
            <div className="rounded-[10px] border border-white/[0.11] bg-vx-hud p-1 shadow-[0_10px_26px_rgba(0,0,0,0.45)]">
              <SegmentedControl
                value={mode}
                onChange={setMode}
                className="border-0 bg-transparent p-0"
                options={[
                  { value: "side", label: t("stage.mode.side"), shortcut: "1" },
                  { value: "wipe", label: t("stage.mode.wipe"), shortcut: "2" },
                  { value: "onion", label: t("stage.mode.onion"), shortcut: "3" },
                  { value: "pixel", label: t("stage.mode.pixel"), shortcut: "4" },
                ]}
              />
            </div>
            {pixelDiff?.dimensionChanged && (
              <StatusPill tone="lint">
                <AlertTriangle className="w-3 h-3 text-vx-danger" />
                <span className="vx-mono">
                  {pixelDiff.widthA}×{pixelDiff.heightA} → {pixelDiff.widthB}×{pixelDiff.heightB}
                </span>
              </StatusPill>
            )}
          </div>
        )}

        {/* Top-right Action & Viewer Switcher Bar */}
        {!isDiffMode && asset && (
          <div className="absolute top-3 right-3 z-30 flex items-center gap-1.5">
            {matchedViewers.length > 1 && (
              <div className="flex items-center gap-0.5 h-[34px] rounded-[10px] border border-white/[0.11] bg-vx-hud p-1 shadow-[0_10px_26px_rgba(0,0,0,0.45)]">
                {matchedViewers.map(({ viewer }) => {
                  const active = selectedViewer?.viewer.id === viewer.id;
                  return (
                    <button
                      key={viewer.id}
                      type="button"
                      onClick={() => setViewerOverrideId(viewer.id)}
                      className={`h-6 px-2.5 rounded-[6px] text-[11px] font-medium cursor-pointer transition-colors duration-120 ${
                        active
                          ? "bg-vx-elevated text-vx-ink"
                          : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06]"
                      }`}
                    >
                      {resolveText(viewer.title)}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-0.5 h-[34px] rounded-[10px] border border-white/[0.11] bg-vx-hud p-1 shadow-[0_10px_26px_rgba(0,0,0,0.45)]">
              {activeOverride && (
                <>
                  <button
                    type="button"
                    onClick={() => ctx.host.selection.setPreviewOverride(null)}
                    title={t("stage.restoreCompositeTitle")}
                    className="h-6 px-2.5 rounded-[6px] inline-flex items-center gap-1.5 text-[11px] font-medium text-[#ff8ab5] hover:bg-vx-guide/18 cursor-pointer whitespace-nowrap transition-colors duration-120"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>{t("stage.restoreComposite")}</span>
                  </button>
                  <span className="w-px h-3.5 bg-vx-line mx-0.5" />
                </>
              )}

              {showLargeCacheControl && (
                <button
                  type="button"
                  disabled={cachingLarge}
                  onClick={() => void handleCacheLargeAsset(asset)}
                  title={
                    largeCacheState === "cached"
                      ? t("stage.largeCacheCheckTitle")
                      : t("stage.largeCacheDownloadTitle")
                  }
                  className={`h-6 px-2.5 rounded-[6px] inline-flex items-center gap-1.5 text-[11px] font-medium disabled:opacity-50 cursor-pointer whitespace-nowrap transition-colors duration-120 ${
                    largeCacheState === "stale"
                      ? "text-[#fde68a] hover:bg-vx-warn/18"
                      : largeCacheState === "cached"
                        ? "text-[#6ee7b7] hover:bg-vx-ok/15"
                        : "text-[#8fd3ff] hover:bg-vx-studio/18"
                  }`}
                >
                  {cachingLarge ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : largeCacheState === "cached" ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : largeCacheState === "stale" ? (
                    <RefreshCw className="w-3.5 h-3.5" />
                  ) : (
                    <HardDriveDownload className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {cachingLarge
                      ? t("stage.largeCacheDownloading", {
                          percent: (cacheProgress?.percent ?? 0).toFixed(0),
                        })
                      : largeCacheState === "stale"
                        ? t("stage.largeCacheUpdate")
                        : largeCacheState === "cached"
                          ? t("stage.largeCacheCachedCheck")
                          : t("stage.largeCacheDownload")}
                  </span>
                </button>
              )}

              {hasVersioning && asset.metadataOnly && asset.assetRef.revisionId && (
                <button
                  type="button"
                  disabled={hydrating}
                  onClick={() => void handleHydrateAsset(asset)}
                  title={t("stage.hydrateTitle")}
                  className="h-6 px-2.5 rounded-[6px] inline-flex items-center gap-1.5 text-[11px] font-medium text-[#8fd3ff] hover:bg-vx-studio/18 disabled:opacity-50 cursor-pointer whitespace-nowrap transition-colors duration-120"
                >
                  {hydrating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <HardDriveDownload className="w-3.5 h-3.5" />
                  )}
                  <span>{hydrating ? t("stage.hydrating") : t("stage.hydrateAction")}</span>
                </button>
              )}
              <button
                type="button"
                disabled={exporting}
                onClick={() => void handleDownloadAsset(asset)}
                title={t("stage.saveCopyTitle")}
                className="h-6 px-2.5 rounded-[6px] inline-flex items-center gap-1.5 text-[11px] font-medium text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] disabled:opacity-50 cursor-pointer whitespace-nowrap transition-colors duration-120"
              >
                {exporting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-vx-studio" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>{exporting ? t("stage.exporting") : t("stage.saveCopy")}</span>
              </button>
            </div>
          </div>
        )}

        {/* Active Single-Slot Large File Transfer Progress Pill */}
        {!isDiffMode && cacheProgress && (
          <div className="absolute top-14 left-1/2 -translate-x-1/2 z-30 w-[340px] rounded-[10px] border border-vx-studio/45 bg-vx-hud/96 px-3.5 py-2.5 shadow-[0_14px_34px_rgba(0,0,0,0.55)] flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] vx-mono">
              <span className="text-vx-ink flex items-center gap-1.5 truncate">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-vx-studio shrink-0" />
                <span className="truncate">
                  {cacheProgress.phase === "finalizing"
                    ? t("stage.cacheProgressFinalizing")
                    : t("stage.cacheProgressDownloading", { name: singleFileName })}
                </span>
              </span>
              <span className="text-[#8fd3ff] shrink-0">{cacheProgress.percent.toFixed(1)}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
              <div
                className="h-full bg-vx-studio transition-[width] duration-100 ease-out"
                style={{ width: `${Math.max(0, Math.min(100, cacheProgress.percent))}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[10px] vx-mono text-vx-ink-muted">
              <span>
                {formatBytes(cacheProgress.copiedBytes)} / {formatBytes(cacheProgress.totalBytes)}
              </span>
              <span>{formatSpeed(cacheProgress.bytesPerSec)}</span>
            </div>
          </div>
        )}

        {/* Large File Cache Status Notice Pill */}
        {!isDiffMode && !cacheProgress && asset && (
          largeCacheState === "stale" ? (
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2.5 px-3 h-8 rounded-[10px] border border-vx-warn/45 bg-vx-hud/95 shadow-[0_10px_26px_rgba(0,0,0,0.45)] text-[11px] text-[#fde68a] whitespace-nowrap">
              <span>{t("stage.noticeLargeCacheStale")}</span>
              <button
                type="button"
                disabled={cachingLarge}
                onClick={() => void handleCacheLargeAsset(asset)}
                className="text-vx-ink underline font-medium cursor-pointer disabled:opacity-50"
              >
                {t("stage.updateNow")}
              </button>
            </div>
          ) : largeCacheState === "uncached" && asset.kind === "psd" ? (
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2.5 px-3 h-8 rounded-[10px] border border-vx-studio/35 bg-vx-hud/95 shadow-[0_10px_26px_rgba(0,0,0,0.45)] text-[11px] text-vx-ink-soft whitespace-nowrap">
              <span>
                {t("stage.noticeLargePsdUncached", { thresholdMb: getLargeThresholdMb(asset) })}
              </span>
              <button
                type="button"
                disabled={cachingLarge}
                onClick={() => void handleCacheLargeAsset(asset)}
                className="text-[#8fd3ff] hover:underline font-medium cursor-pointer disabled:opacity-50"
              >
                {t("stage.downloadToCache")}
              </button>
            </div>
          ) : asset.metadataOnly ? (
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2.5 px-3 h-8 rounded-[10px] border border-vx-studio/35 bg-vx-hud/95 shadow-[0_10px_26px_rgba(0,0,0,0.45)] text-[11px] text-vx-ink-soft whitespace-nowrap">
              <span>{t("stage.noticeMetadataOnly")}</span>
              {hasVersioning && asset.assetRef.revisionId && (
                <button
                  type="button"
                  disabled={hydrating}
                  onClick={() => void handleHydrateAsset(asset)}
                  className="text-[#8fd3ff] hover:underline font-medium cursor-pointer disabled:opacity-50"
                >
                  {hydrating ? t("stage.fetching") : t("stage.hydrateNow")}
                </button>
              )}
            </div>
          ) : null
        )}

        {/* Viewport Content */}
        {!isDiffMode && !asset ? (
          <EmptyState
            icon={<GitCompareArrows className="w-5 h-5" />}
            title={t("stage.emptyTitle")}
            description={t("stage.emptyDescription")}
            action={
              hasLaunchpad ? (
                <Button
                  variant="primary"
                  size="md"
                  onClick={() => void ctx.host.intents.invoke("workspace.openGallery")}
                >
                  {t("stage.openGallery")}
                </Button>
              ) : undefined
            }
          />
        ) : !isDiffMode && asset && selectedViewer ? (
          /* Pluggable Specialized Format Viewer (Spine / Font / Audio / Video / Text / 3rd-party) */
          <div className="flex-1 min-h-0 flex flex-col bg-vx-ground">
            <SlotErrorBoundary
              key={`${selectedViewer.pluginId}:${selectedViewer.viewer.id}:${asset.assetRef.relPath}`}
              ctx={ctx}
              pluginId={selectedViewer.pluginId}
              label={resolveText(selectedViewer.viewer.title)}
              onDisablePlugin={(pid) => void ctx.host.disablePlugin(pid)}
            >
              <selectedViewer.viewer.Component
                asset={asset}
                compareAsset={null}
                streamUrl={ctx.host.assetUrl}
              />
            </SlotErrorBoundary>
          </div>
        ) : !isDiffMode && asset && isVisualAsset && displaySingleUrl ? (
          /* Single Image / PSD Canvas with 0px sharp artboard bounds & 1:1 pluggable CanvasTool overlays */
          <div
            onWheel={onWheelZoom}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={endPan}
            onPointerLeave={endPan}
            className="flex-1 relative flex items-center justify-center overflow-hidden cursor-grab active:cursor-grabbing"
          >
            <div
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
              className="relative inline-flex items-center justify-center"
            >
              {/* Figma-style sharp 0px artboard frame + top-left telemetry label */}
              <div
                style={{ transform: `scale(${1 / Math.max(0.4, zoom)})`, transformOrigin: "bottom left" }}
                className="absolute -top-6 left-0 flex items-center gap-2 whitespace-nowrap pointer-events-none select-none"
              >
                <span className="vx-mono text-[10.5px] font-medium text-[#67c2ff]">
                  {singleFileName}
                </span>
                {activeOverride && (
                  <span className="vx-mono text-[10px] px-1.5 py-0.5 rounded-[4px] leading-none bg-vx-guide/20 text-[#ff8ab5]">
                    {activeOverride.label ?? t("stage.liveLayerComposite")}
                  </span>
                )}
                {activeToolEntry && (
                  <span
                    className={`vx-mono text-[10px] px-1.5 py-0.5 rounded-[4px] leading-none ${
                      activeToolEntry.tool.tone === "guide"
                        ? "bg-vx-guide/18 text-[#ff8ab5]"
                        : "bg-vx-studio/18 text-[#67c2ff]"
                    }`}
                  >
                    {resolveText(activeToolEntry.tool.title)}
                  </span>
                )}
              </div>

              <div
                className={`relative inline-flex items-center justify-center rounded-none ${
                  activeToolEntry
                    ? "outline outline-[1.5px] outline-vx-studio"
                    : "outline outline-1 outline-white/[0.14]"
                }`}
              >
                {imgError ? (
                  <div className="min-w-[320px] max-w-[440px] p-6 bg-vx-rail/95 border border-vx-line rounded-[10px] flex flex-col items-center gap-3 text-center">
                    <AlertTriangle className="w-5 h-5 text-vx-danger" />
                    <div className="text-[12.5px] font-medium text-vx-ink">
                      {t("stage.decodeErrorTitle")}
                    </div>
                    <div className="text-[11px] text-vx-ink-muted leading-relaxed">
                      {t("stage.decodeErrorDescription")}
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      {showLargeCacheControl && (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={cachingLarge}
                          icon={
                            cachingLarge ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <HardDriveDownload className="w-3.5 h-3.5" />
                            )
                          }
                          onClick={() => void handleCacheLargeAsset(asset)}
                        >
                          {t("stage.largeCacheDownload")}
                        </Button>
                      )}
                      {hasVersioning && asset.metadataOnly && asset.assetRef.revisionId && (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={hydrating}
                          icon={
                            hydrating ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <HardDriveDownload className="w-3.5 h-3.5" />
                            )
                          }
                          onClick={() => void handleHydrateAsset(asset)}
                        >
                          {t("stage.hydrateAction")}
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={exporting}
                        icon={<Download className="w-3.5 h-3.5 text-vx-studio" />}
                        onClick={() => void handleDownloadAsset(asset)}
                      >
                        {t("stage.saveCopy")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<RefreshCw className="w-3.5 h-3.5" />}
                        onClick={() => {
                          setImgError(false);
                          setImgRetryTick((t) => t + 1);
                        }}
                      >
                        {t("stage.retry")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <img
                    ref={singleImgRef}
                    src={displaySingleUrl}
                    alt={asset.assetRef.relPath}
                    crossOrigin="anonymous"
                    draggable={false}
                    onLoad={(e) => {
                      setImgError(false);
                      setNaturalSize({
                        width: e.currentTarget.naturalWidth,
                        height: e.currentTarget.naturalHeight,
                      });
                    }}
                    onError={() => setImgError(true)}
                    style={{ imageRendering: pixelated || zoom >= 3 ? "pixelated" : "auto" }}
                    className="block max-w-[78vw] max-h-[74vh] object-contain select-none rounded-none"
                  />
                )}
                {!imgError && imageLayerTools.map(({ pluginId, tool }) => {
                  if (!tool.Overlay) return null;
                  const Overlay = tool.Overlay;
                  return (
                    <SlotErrorBoundary
                      key={`${pluginId}:${tool.id}`}
                      ctx={ctx}
                      pluginId={pluginId}
                      label={resolveText(tool.title)}
                      onDisablePlugin={(pid) => void ctx.host.disablePlugin(pid)}
                    >
                      <Overlay
                        asset={asset}
                        zoom={zoom}
                        active={activeToolId === tool.id}
                        naturalWidth={naturalSize.width || asset.width || 0}
                        naturalHeight={naturalSize.height || asset.height || 0}
                        imageEl={singleImgRef.current}
                        streamUrl={ctx.host.assetUrl}
                        onClose={() => ctx.host.contributions.setActiveCanvasToolId(null)}
                      />
                    </SlotErrorBoundary>
                  );
                })}
              </div>

              {dispW > 0 && dispH > 0 && (
                <div
                  style={{ transform: `translateX(-50%) scale(${1 / Math.max(0.4, zoom)})`, transformOrigin: "top center" }}
                  className="absolute -bottom-7 left-1/2 pointer-events-none select-none px-2 py-0.5 rounded-[4px] bg-vx-studio text-vx-ink vx-mono text-[10px] font-semibold whitespace-nowrap"
                >
                  {dispW} × {dispH} px
                </div>
              )}
            </div>

            {/* Stage-layer CanvasTool Overlays (e.g., Sequence Frame Player, unwarped by zoom/pan) */}
            {stageLayerTools.map(({ pluginId, tool }) => {
              if (!tool.Overlay || activeToolId !== tool.id) return null;
              const Overlay = tool.Overlay;
              return (
                <SlotErrorBoundary
                  key={`${pluginId}:${tool.id}`}
                  ctx={ctx}
                  pluginId={pluginId}
                  label={resolveText(tool.title)}
                  onDisablePlugin={(pid) => void ctx.host.disablePlugin(pid)}
                >
                  <Overlay
                    asset={asset}
                    zoom={zoom}
                    active
                    naturalWidth={naturalSize.width || asset.width || 0}
                    naturalHeight={naturalSize.height || asset.height || 0}
                    imageEl={singleImgRef.current}
                    streamUrl={ctx.host.assetUrl}
                    onClose={() => ctx.host.contributions.setActiveCanvasToolId(null)}
                  />
                </SlotErrorBoundary>
              );
            })}
          </div>
        ) : !isDiffMode && asset ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-vx-ground/92 p-8 text-center">
            <div className="text-[13px] font-medium text-vx-ink">{asset.assetRef.relPath}</div>
            <div className="text-[11.5px] text-vx-ink-muted">
              {t("stage.noViewerDescription", { kind: asset.kind.toUpperCase() })}
            </div>
            <div className="flex items-center gap-2 pt-1">
              {hasVersioning && asset.metadataOnly && asset.assetRef.revisionId && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={hydrating}
                  icon={<HardDriveDownload className="w-3.5 h-3.5 text-vx-studio" />}
                  onClick={() => void handleHydrateAsset(asset)}
                >
                  {t("stage.fetchToLocalCache")}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                disabled={exporting}
                icon={<Download className="w-3.5 h-3.5" />}
                onClick={() => void handleDownloadAsset(asset)}
              >
                {t("stage.downloadOriginal")}
              </Button>
            </div>
          </div>
        ) : mode === "side" ? (
          /* Mode 1: Side-by-Side with synchronized pan/zoom + synchronized crosshair */
          <div
            onWheel={onWheelZoom}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={endPan}
            onPointerLeave={() => {
              endPan();
              setCrosshair(null);
            }}
            className="flex-1 grid grid-cols-2 divide-x divide-vx-line-strong overflow-hidden cursor-grab active:cursor-grabbing"
          >
            {[
              { url: leftUrl, label: compare?.leftLabel ?? "OLD / Left" },
              { url: rightUrl, label: compare?.rightLabel ?? "NEW / Right" },
            ].map((side, idx) => (
              <div key={idx} className="relative flex items-center justify-center overflow-hidden">
                <span className="absolute top-14 left-3 z-10 vx-mono text-[10.5px] px-2 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground/85 text-vx-ink-soft">
                  {side.label}
                </span>
                {side.url ? (
                  <img
                    src={side.url}
                    alt={side.label}
                    draggable={false}
                    style={imgStyle}
                    className="max-w-[88%] max-h-[78%] object-contain select-none"
                  />
                ) : (
                  <span className="text-[12px] text-vx-ink-muted">{t("stage.noFileOnSide")}</span>
                )}
                {crosshair && (
                  <>
                    <div
                      style={{ left: `${crosshair.x}%` }}
                      className="pointer-events-none absolute top-0 bottom-0 w-px bg-vx-studio/55"
                    />
                    <div
                      style={{ top: `${crosshair.y}%` }}
                      className="pointer-events-none absolute left-0 right-0 h-px bg-vx-studio/55"
                    />
                  </>
                )}
              </div>
            ))}
          </div>
        ) : mode === "wipe" ? (
          /* Mode 2: Interactive Wipe Split */
          <div
            ref={wipeBoxRef}
            onWheel={onWheelZoom}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={endPan}
            onPointerLeave={endPan}
            className="flex-1 relative overflow-hidden cursor-grab active:cursor-grabbing"
          >
            {leftUrl && (
              <div
                style={{ clipPath: `inset(0 ${100 - wipePct}% 0 0)` }}
                className="absolute inset-0 flex items-center justify-center overflow-hidden pointer-events-none"
              >
                <img
                  src={leftUrl}
                  alt="old"
                  draggable={false}
                  style={imgStyle}
                  className="max-w-[82%] max-h-[76%] object-contain select-none"
                />
              </div>
            )}
            {rightUrl && (
              <div
                style={{ clipPath: `inset(0 0 0 ${wipePct}%)` }}
                className="absolute inset-0 flex items-center justify-center overflow-hidden pointer-events-none"
              >
                <img
                  src={rightUrl}
                  alt="new"
                  draggable={false}
                  style={imgStyle}
                  className="max-w-[82%] max-h-[76%] object-contain select-none"
                />
              </div>
            )}
            <div
              style={{ left: `${wipePct}%` }}
              onPointerDown={startWipeDrag}
              className="absolute top-0 bottom-0 -translate-x-1/2 z-10 w-4 flex items-center justify-center cursor-ew-resize"
            >
              <div className="h-full w-[1.5px] bg-vx-studio pointer-events-none" />
              <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-vx-studio text-vx-ink flex items-center justify-center text-[10px] font-bold vx-mono shadow-[0_4px_12px_rgba(0,0,0,0.45)] select-none">
                ⇄
              </div>
            </div>
            <span className="absolute top-14 left-4 z-10 vx-mono text-[10.5px] px-2 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground/85 text-vx-ink-soft pointer-events-none">
              OLD · {compare?.leftLabel ?? "Left"}
            </span>
            <span className="absolute top-14 right-4 z-10 vx-mono text-[10.5px] px-2 py-0.5 rounded-[4px] border border-vx-studio/40 bg-vx-studio/20 text-[#8fd3ff] pointer-events-none">
              NEW · {compare?.rightLabel ?? "Right"}
            </span>
          </div>
        ) : mode === "onion" ? (
          /* Mode 3: Onion Skin Overlay + Space Flash */
          <div
            onWheel={onWheelZoom}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={endPan}
            className="flex-1 relative flex items-center justify-center overflow-hidden cursor-grab active:cursor-grabbing"
          >
            {leftUrl && (
              <img
                src={leftUrl}
                alt="old"
                draggable={false}
                style={imgStyle}
                className="absolute max-w-[82%] max-h-[76%] object-contain select-none"
              />
            )}
            {rightUrl && (
              <img
                src={rightUrl}
                alt="new"
                draggable={false}
                style={{ ...imgStyle, opacity: flashOld ? 0 : onionOpacity }}
                className="absolute max-w-[82%] max-h-[76%] object-contain select-none transition-opacity duration-75"
              />
            )}
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 px-3 h-8 rounded-[10px] border border-white/[0.11] bg-vx-hud shadow-[0_10px_26px_rgba(0,0,0,0.45)] flex items-center gap-3 text-[11px]">
              <span className="text-vx-ink-soft">{t("stage.onionOpacity")}</span>
              <Slider
                min={0}
                max={100}
                value={Math.round(onionOpacity * 100)}
                onChange={(e) => setOnionOpacity(Number(e.target.value) / 100)}
                className="w-28"
              />
              <span className="vx-mono text-vx-ink w-9 text-right">
                {flashOld ? "OLD" : `${Math.round(onionOpacity * 100)}%`}
              </span>
              <span className="text-vx-ink-muted">{t("stage.onionFlashHint")}</span>
            </div>
          </div>
        ) : (
          /* Mode 4: Rust RGBA Pixel-by-Pixel Diff Highlight */
          <div
            onWheel={onWheelZoom}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={endPan}
            className="flex-1 relative flex items-center justify-center overflow-hidden cursor-grab active:cursor-grabbing"
          >
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 px-3 h-8 rounded-[10px] border border-white/[0.11] bg-vx-hud shadow-[0_10px_26px_rgba(0,0,0,0.45)] flex items-center gap-3 text-[11px]">
              <span className="text-vx-ink-soft">{t("pixelDiff.tolerance")}</span>
              <Slider
                tone="guide"
                min={0}
                max={48}
                value={tolerance}
                onChange={(e) => setTolerance(Number(e.target.value))}
                className="w-24"
              />
              <span className="vx-mono text-vx-ink w-6 text-right">{tolerance}</span>
              {pixelDiff && (
                <span className="vx-mono text-[#ff8ab5]">
                  {t("pixelDiff.summary", {
                    pct: pixelDiff.changedPct.toFixed(2),
                    pixels: formatNumber(pixelDiff.changedPixels),
                    delta: pixelDiff.maxChannelDelta,
                  })}
                </span>
              )}
            </div>

            {pixelLoading ? (
              <div className="flex items-center gap-2 text-[12px] text-vx-ink-soft">
                <Loader2 className="w-4 h-4 animate-spin text-vx-studio" />
                <span>{t("pixelDiff.computing")}</span>
              </div>
            ) : pixelDiff ? (
              <img
                src={ctx.host.assetUrl("raw", pixelDiff.diffAsset)}
                alt="pixel diff"
                crossOrigin="anonymous"
                draggable={false}
                style={imgStyle}
                className="max-w-[82%] max-h-[76%] object-contain select-none"
              />
            ) : (
              <span className="text-[12px] text-vx-ink-muted">{t("pixelDiff.needTwoImages")}</span>
            )}
          </div>
        )}

        {/* Bottom Figma Floating Studio HUD (shown on Image/PSD canvas & Diff modes) */}
        {(isDiffMode || (!selectedViewer && isVisualAsset)) && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20">
            <FloatingHud>
              <HudButton active={pixelated} onClick={() => setPixelated((v) => !v)}>
                <Grid3X3 className="w-3.5 h-3.5" />
                <span>{t("stage.hud.pixelated")}</span>
              </HudButton>
              <HudButton onClick={cycleBg} title={t("stage.hud.cycleBgTitle")}>
                <Palette className="w-3.5 h-3.5" />
                <span>{t(BG_LABEL_KEYS[bg])}</span>
              </HudButton>
              <HudDivider />
              <HudButton
                title={t("stage.hud.zoomOut")}
                onClick={() => setZoom((z) => Math.max(0.15, Number((z / 1.25).toFixed(3))))}
              >
                <Minus className="w-3 h-3" />
              </HudButton>
              <HudButton
                title={t("stage.hud.resetView")}
                onClick={() => {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
              >
                <span className="vx-mono text-[11px]">{Math.round(zoom * 100)}%</span>
              </HudButton>
              <HudButton
                title={t("stage.hud.zoomIn")}
                onClick={() => setZoom((z) => Math.min(16, Number((z * 1.25).toFixed(3))))}
              >
                <Plus className="w-3 h-3" />
              </HudButton>

              {/* Dynamically injected pluggable Canvas Tools from L3 plugins */}
              {!isDiffMode && matchingCanvasTools.length > 0 && (
                <>
                  <HudDivider />
                  {matchingCanvasTools.map((entry) => {
                    const active = activeToolId === entry.tool.id;
                    const toolTitle = resolveText(entry.tool.title);
                    return (
                      <HudButton
                        key={`${entry.pluginId}:${entry.tool.id}`}
                        active={active}
                        tone={entry.tool.tone ?? "default"}
                        title={
                          entry.tool.shortcut
                            ? `${toolTitle} (${entry.tool.shortcut})`
                            : toolTitle
                        }
                        onClick={() => toggleCanvasTool(entry)}
                      >
                        {entry.tool.icon}
                        <span>{toolTitle}</span>
                      </HudButton>
                    );
                  })}
                </>
              )}

              {isDiffMode && (
                <>
                  <HudDivider />
                  <HudButton onClick={() => ctx.host.selection.setCompare(null)}>
                    <Layers className="w-3.5 h-3.5" />
                    <span>{t("stage.hud.exitCompare")}</span>
                  </HudButton>
                </>
              )}
            </FloatingHud>
          </div>
        )}
      </div>
    </div>
  );
}

export function AssetTelemetryInspector({ ctx }: { ctx: PluginContext }) {
  const { t } = ctx.i18n.useTranslation();
  const [asset, setAsset] = useState<AssetEntry | null>(() => ctx.host.selection.getAsset());
  const [compare, setCompare] = useState<ComparePair | null>(() => ctx.host.selection.getCompare());
  const [exporting, setExporting] = useState(false);
  const [hydrating, setHydrating] = useState(false);
  const [cachingLarge, setCachingLarge] = useState(false);
  const [cacheProgress, setCacheProgress] = useState<LargeCacheProgressEvent | null>(null);
  const [hasVersioning, setHasVersioning] = useState<boolean>(() =>
    ctx.host.intents.canHandle("versioning.openTimeline"),
  );
  const transferIdRef = useRef<string | null>(null);

  useEffect(() => {
    const sub = ctx.host.selection.subscribe(() => {
      setAsset(ctx.host.selection.getAsset());
      setCompare(ctx.host.selection.getCompare());
    });
    const subProg = ctx.host.onEvent<LargeCacheProgressEvent>("vexel://large-cache-progress", (ev) => {
      if (transferIdRef.current && ev.transferId === transferIdRef.current) {
        setCacheProgress(ev);
      }
    });
    const subContrib = ctx.host.contributions.subscribe(() => {
      setHasVersioning(ctx.host.intents.canHandle("versioning.openTimeline"));
    });
    return () => {
      sub.dispose();
      subProg.dispose();
      subContrib.dispose();
    };
  }, [ctx]);

  const target = compare?.right ?? compare?.left ?? asset;
  const cacheState = getLargeCacheState(target);
  const showLargeCache = Boolean(
    target && !target.assetRef.revisionId && (cacheState || target.sizeBytes >= 50 * 1024 * 1024),
  );

  const handleCacheLarge = async () => {
    if (!target || cachingLarge) return;
    const tid = `ins_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    transferIdRef.current = tid;
    setCachingLarge(true);
    setCacheProgress({
      transferId: tid,
      workspaceId: target.assetRef.workspaceId,
      relPath: target.assetRef.relPath,
      copiedBytes: 0,
      totalBytes: target.sizeBytes,
      percent: 0,
      bytesPerSec: 0,
      phase: "copying",
    });
    try {
      const res = await ctx.host.call<LargeFileCacheResult>("asset", "cacheLargeFile", {
        workspaceId: target.assetRef.workspaceId,
        relPath: target.assetRef.relPath,
        transferId: tid,
      });
      ctx.host.selection.setAsset(res.entry);
      if (res.status === "up_to_date") {
        ctx.host.toast("info", t("telemetry.toast.cacheUpToDate"));
      } else if (res.status === "updated") {
        ctx.host.toast(
          "success",
          res.oldShaRemoved
            ? t("telemetry.toast.cacheUpdatedFreed", {
                size: formatBytes(res.entry.sizeBytes),
                freed: formatBytes(res.freedBytes),
              })
            : t("telemetry.toast.cacheUpdated", {
                size: formatBytes(res.entry.sizeBytes),
              }),
        );
      } else {
        ctx.host.toast(
          "success",
          t("telemetry.toast.cacheDownloaded", { size: formatBytes(res.entry.sizeBytes) }),
        );
      }
    } catch (err) {
      ctx.host.toast("error", t("telemetry.toast.cacheFailed", { error: String(err) }));
    } finally {
      transferIdRef.current = null;
      setCachingLarge(false);
      setCacheProgress(null);
    }
  };

  const handleDownload = async () => {
    if (!target || exporting) return;
    const defaultName = target.assetRef.relPath.split("/").pop() ?? target.assetRef.relPath;
    const destPath = await ctx.host.saveFile(t("stage.saveCopyDialogTitle"), defaultName);
    if (!destPath) return;
    setExporting(true);
    try {
      const res = await ctx.host.call<{ destPath: string; sizeBytes: number }>(
        "asset",
        "exportFile",
        {
          workspaceId: target.assetRef.workspaceId,
          relPath: target.assetRef.relPath,
          sha256:
            target.assetRef.locator.kind === "cas" ? target.assetRef.locator.sha256 : undefined,
          destPath,
        },
      );
      ctx.host.toast(
        "success",
        t("stage.toast.saveCopySuccess", {
          size: formatBytes(res.sizeBytes),
          destPath: res.destPath,
        }),
      );
    } catch (err) {
      ctx.host.toast("error", t("stage.toast.saveCopyFailed", { error: String(err) }));
    } finally {
      setExporting(false);
    }
  };

  const handleHydrate = async () => {
    if (!target || !target.assetRef.revisionId || hydrating || !hasVersioning) return;
    setHydrating(true);
    try {
      const updated = await ctx.host.call<AssetEntry>("snapshot", "hydrate", {
        workspaceId: target.assetRef.workspaceId,
        revId: target.assetRef.revisionId,
        relPath: target.assetRef.relPath,
      });
      ctx.host.selection.setAsset(updated);
      ctx.host.toast(
        "success",
        t("telemetry.toast.hydrateSuccess", { relPath: target.assetRef.relPath }),
      );
    } catch (err) {
      ctx.host.toast("error", t("telemetry.toast.hydrateFailed", { error: String(err) }));
    } finally {
      setHydrating(false);
    }
  };

  return (
    <InspectorSection
      title={t("inspector.telemetryTitle")}
      right={target ? <span className="vx-mono">{target.kind.toUpperCase()}</span> : null}
    >
      {!target ? (
        <div className="text-[11.5px] text-vx-ink-muted flex items-center gap-1.5">
          <Crosshair className="w-3.5 h-3.5" />
          <span>{t("telemetry.empty")}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2 text-[11.5px]">
          <div className="vx-mono text-[11px] text-vx-ink break-all">
            {target.assetRef.relPath}
          </div>
          {target.width && target.height ? (
            <div className="grid grid-cols-2 gap-1.5">
              <div className="h-[26px] px-2 rounded-[6px] border border-vx-line bg-vx-ground flex items-center justify-between vx-mono text-[11px]">
                <span className="text-[10px] text-vx-ink-muted">W</span>
                <span className="text-vx-ink">{target.width}</span>
              </div>
              <div className="h-[26px] px-2 rounded-[6px] border border-vx-line bg-vx-ground flex items-center justify-between vx-mono text-[11px]">
                <span className="text-[10px] text-vx-ink-muted">H</span>
                <span className="text-vx-ink">{target.height}</span>
              </div>
            </div>
          ) : null}
          <div className="flex justify-between text-vx-ink-soft">
            <span>{t("telemetry.size")}</span>
            <span className="vx-mono text-vx-ink">{formatBytes(target.sizeBytes)}</span>
          </div>
          <div className="flex justify-between text-vx-ink-soft">
            <span>MIME</span>
            <span className="vx-mono text-vx-ink-muted truncate max-w-[140px]">
              {target.mimeType}
            </span>
          </div>
          {cacheState && (
            <div className="flex items-center justify-between text-vx-ink-soft">
              <span>{t("telemetry.largeFileCache")}</span>
              <StatusPill
                tone={
                  cacheState === "cached"
                    ? "approved"
                    : cacheState === "stale"
                      ? "pending"
                      : "synced"
                }
              >
                {cacheState === "cached"
                  ? t("telemetry.cacheStatus.cached")
                  : cacheState === "stale"
                    ? t("telemetry.cacheStatus.stale")
                    : t("telemetry.cacheStatus.uncached")}
              </StatusPill>
            </div>
          )}
          {!cacheState && target.metadataOnly && (
            <div className="flex items-center justify-between text-vx-ink-soft">
              <span>{t("telemetry.localCache")}</span>
              <StatusPill tone="synced">{t("telemetry.metadataOnly")}</StatusPill>
            </div>
          )}
          {cacheProgress && (
            <div className="flex flex-col gap-1 pt-0.5">
              <div className="flex justify-between text-[10px] vx-mono text-vx-ink-muted">
                <span>
                  {formatBytes(cacheProgress.copiedBytes)} / {formatBytes(cacheProgress.totalBytes)}
                </span>
                <span className="text-[#8fd3ff]">{cacheProgress.percent.toFixed(0)}%</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full bg-vx-studio transition-[width] duration-100 ease-out"
                  style={{ width: `${Math.max(0, Math.min(100, cacheProgress.percent))}%` }}
                />
              </div>
            </div>
          )}
          <div className="pt-0.5 flex flex-col gap-1.5">
            {showLargeCache && (
              <Button
                variant={cacheState === "cached" ? "secondary" : "primary"}
                size="sm"
                className="w-full"
                disabled={cachingLarge}
                icon={
                  cachingLarge ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : cacheState === "cached" ? (
                    <RefreshCw className="w-3 h-3 text-[#6ee7b7]" />
                  ) : (
                    <HardDriveDownload className="w-3 h-3" />
                  )
                }
                onClick={() => void handleCacheLarge()}
              >
                {cachingLarge
                  ? t("telemetry.largeCacheDownloading", {
                      percent: (cacheProgress?.percent ?? 0).toFixed(0),
                    })
                  : cacheState === "stale"
                    ? t("telemetry.largeCacheUpdate")
                    : cacheState === "cached"
                      ? t("telemetry.largeCacheCheckUpdate")
                      : t("telemetry.largeCacheDownload")}
              </Button>
            )}
            <div className="flex gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                className="flex-1"
                icon={<Sparkles className="w-3 h-3 text-vx-studio" />}
                onClick={() => ctx.host.selection.openInspect(target)}
              >
                {t("telemetry.inspectInStage")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                className="flex-1"
                disabled={exporting}
                icon={
                  exporting ? (
                    <Loader2 className="w-3 h-3 animate-spin text-vx-studio" />
                  ) : (
                    <Download className="w-3 h-3 text-vx-studio" />
                  )
                }
                onClick={() => void handleDownload()}
              >
                {exporting ? t("stage.exporting") : t("stage.saveCopy")}
              </Button>
            </div>
            {hasVersioning && target.metadataOnly && target.assetRef.revisionId && (
              <Button
                variant="primary"
                size="sm"
                className="w-full"
                disabled={hydrating}
                icon={
                  hydrating ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <HardDriveDownload className="w-3 h-3" />
                  )
                }
                onClick={() => void handleHydrate()}
              >
                {hydrating ? t("telemetry.hydrating") : t("telemetry.hydrateRevision")}
              </Button>
            )}
          </div>
        </div>
      )}
    </InspectorSection>
  );
}
