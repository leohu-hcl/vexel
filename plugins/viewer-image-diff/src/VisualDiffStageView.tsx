import { Component, type ErrorInfo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  GitCompareArrows,
  Grid3X3,
  Layers,
  Loader2,
  Maximize2,
  Palette,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import {
  Button,
  FloatingHud,
  HudButton,
  HudDivider,
  InspectorSection,
  Kbd,
  SegmentedControl,
  StatusPill,
} from "@vexel/ui-kit";
import type {
  AdhocDiffSummary,
  AssetEntry,
  ComparePair,
  PixelDiffOutput,
  PluginContext,
  RegisteredCanvasTool,
  RegisteredViewer,
} from "@vexel/sdk";

type DiffMode = "side" | "wipe" | "onion" | "pixel";
type CanvasBg = "checker" | "studio" | "dark" | "light";

const BG_CLASSES: Record<CanvasBg, string> = {
  checker: "vx-checkerboard",
  studio: "bg-[#191a1d]",
  dark: "bg-[#050506]",
  light: "bg-[#d4d6dc]",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

class SlotErrorBoundary extends Component<
  { label: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[Vexel Stage Slot] ${this.props.label} error:`, error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex-1 h-full flex flex-col items-center justify-center gap-2.5 p-6 bg-vx-ground/92 text-center">
          <AlertTriangle className="w-5 h-5 text-vx-danger" />
          <div className="text-[12.5px] font-semibold text-vx-ink">
            插件槽位异常：{this.props.label}
          </div>
          <div className="vx-mono text-[11px] text-vx-ink-soft max-w-md break-all">
            {this.state.error.message}
          </div>
          <Button size="sm" variant="secondary" onClick={() => this.setState({ error: null })}>
            重试加载
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function VisualDiffStageView({ ctx }: { ctx: PluginContext }) {
  const [asset, setAsset] = useState<AssetEntry | null>(() => ctx.host.selection.getAsset());
  const [compare, setCompare] = useState<ComparePair | null>(() => ctx.host.selection.getCompare());
  const [inspectList, setInspectList] = useState<AssetEntry[]>(() =>
    ctx.host.selection.getInspectList(),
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

  const draggingPan = useRef<{ startX: number; startY: number; ox: number; oy: number } | null>(
    null,
  );
  const wipeBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const subSel = ctx.host.selection.subscribe(() => {
      setAsset(ctx.host.selection.getAsset());
      setCompare(ctx.host.selection.getCompare());
      setInspectList(ctx.host.selection.getInspectList());
      setPrevViewId(ctx.host.getPreviousViewId());
    });
    const subWs = ctx.host.workspaces.subscribe(() => {
      setActiveWsId(ctx.host.workspaces.activeId());
    });
    const subContrib = ctx.host.contributions.subscribe(() => {
      setContribTick((t) => t + 1);
    });
    return () => {
      subSel.dispose();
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

  const backLabel =
    prevViewId === "workflow-review"
      ? "返回审核"
      : prevViewId === "versioning"
        ? "返回时间轴"
        : prevViewId === "workspace-nas"
          ? "返回 NAS"
          : prevViewId === "launchpad"
            ? "返回画廊"
            : "返回";

  // Keyboard shortcuts: Esc back/close, Left/Right prev/next asset, 1-4 diff modes, 0 reset view, Space flash old
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (!stageRootRef.current || stageRootRef.current.offsetParent === null) return;
      if (document.querySelector('[role="dialog"], [data-context-menu="true"]')) return;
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

      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && activeToolId !== "sequence-player") {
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
    prevViewId,
    inspectList.length,
    adhocDiff,
    adhocIdx,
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
        if (alive) ctx.host.toast("error", `像素差计算失败: ${String(err)}`);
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

  const leftUrl = compare?.left ? ctx.host.assetUrl("preview", compare.left.assetRef) : null;
  const rightUrl = compare?.right ? ctx.host.assetUrl("preview", compare.right.assetRef) : null;
  const singleUrl = asset ? ctx.host.assetUrl("preview", asset.assetRef) : null;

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

  return (
    <div ref={stageRootRef} className="flex-1 h-full flex min-h-0 overflow-hidden">
      {/* Ad-hoc Multi-File Folder Diff Queue */}
      {adhocDiff && adhocDiff.items.length > 1 && (
        <aside className="w-[224px] shrink-0 bg-vx-rail border-r border-vx-line-strong flex flex-col">
          <div className="h-9 px-3 border-b border-vx-line flex items-center justify-between">
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-vx-ink-soft">
              差异清单 ({adhocDiff.items.length})
            </span>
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
                  className={`h-7 px-2 rounded-[5px] flex items-center justify-between gap-2 text-left text-[11.5px] cursor-pointer ${
                    active
                      ? "bg-vx-studio/18 text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:bg-white/[0.04]"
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
        </aside>
      )}

      {/* Main Studio Inspection / Diff Viewport */}
      <div className={`flex-1 min-w-0 relative flex flex-col overflow-hidden ${BG_CLASSES[bg]}`}>
        {/* Top-left Floating Back & Prev/Next Asset Navigation Pill */}
        {(asset || isDiffMode) && (
          <div className="absolute top-3 left-3 z-30 flex items-center gap-1 rounded-[7px] border border-vx-line-strong bg-vx-hud backdrop-blur-md px-1 py-0.5 shadow-lg">
            <button
              type="button"
              onClick={() => ctx.host.goBack()}
              title={`${backLabel} (Esc)`}
              className="h-6 px-2 rounded-[5px] inline-flex items-center gap-1.5 text-[11px] text-vx-ink hover:bg-white/[0.08] cursor-pointer whitespace-nowrap transition-colors"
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
                  title="上一张 (←)"
                  onClick={() => ctx.host.selection.stepInspect(-1)}
                  className="w-6 h-6 rounded-[5px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.08] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="vx-mono text-[10.5px] text-vx-ink-soft px-1 whitespace-nowrap">
                  {inspectIdx + 1}/{inspectList.length}
                </span>
                <button
                  type="button"
                  disabled={inspectIdx >= inspectList.length - 1}
                  title="下一张 (→)"
                  onClick={() => ctx.host.selection.stepInspect(1)}
                  className="w-6 h-6 rounded-[5px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.08] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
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
                  title="上一差异项 (←)"
                  onClick={() => stepAdhocDiff(-1)}
                  className="w-6 h-6 rounded-[5px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.08] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="vx-mono text-[10.5px] text-vx-ink-soft px-1 whitespace-nowrap">
                  {adhocIdx + 1}/{adhocDiff.items.length}
                </span>
                <button
                  type="button"
                  disabled={adhocIdx >= adhocDiff.items.length - 1}
                  title="下一差异项 (→)"
                  onClick={() => stepAdhocDiff(1)}
                  className="w-6 h-6 rounded-[5px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.08] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        )}

        {/* Top Floating Mode Switcher when comparing */}
        {isDiffMode && (
          <div className="absolute top-3.5 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2">
            <SegmentedControl
              value={mode}
              onChange={setMode}
              options={[
                { value: "side", label: "并排", shortcut: "1" },
                { value: "wipe", label: "卷帘", shortcut: "2" },
                { value: "onion", label: "洋葱皮", shortcut: "3" },
                { value: "pixel", label: "像素差", shortcut: "4" },
              ]}
            />
            {pixelDiff?.dimensionChanged && (
              <StatusPill tone="lint">
                <AlertTriangle className="w-3 h-3 text-vx-danger" />
                尺寸变动 {pixelDiff.widthA}×{pixelDiff.heightA} → {pixelDiff.widthB}×
                {pixelDiff.heightB}
              </StatusPill>
            )}
          </div>
        )}

        {/* Viewer Switcher Pill when multiple specialized viewers match this file extension */}
        {!isDiffMode && asset && matchedViewers.length > 1 && (
          <div className="absolute top-2.5 right-3 z-30 flex items-center gap-1 rounded-[7px] border border-vx-line-strong bg-vx-hud backdrop-blur-md p-0.5 shadow-lg">
            {matchedViewers.map(({ viewer }) => {
              const active = selectedViewer?.viewer.id === viewer.id;
              return (
                <button
                  key={viewer.id}
                  type="button"
                  onClick={() => setViewerOverrideId(viewer.id)}
                  className={`h-6 px-2.5 rounded-[5px] text-[11px] cursor-pointer transition-colors ${
                    active
                      ? "bg-vx-studio/22 text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.05]"
                  }`}
                >
                  {viewer.title}
                </button>
              );
            })}
          </div>
        )}

        {/* Viewport Content */}
        {!isDiffMode && !asset ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 bg-vx-ground/92 p-8 text-center">
            <GitCompareArrows className="w-8 h-8 text-vx-studio" />
            <div className="text-[14px] font-semibold text-vx-ink">视觉检视与 4 模式 Diff 舞台</div>
            <p className="text-[12px] text-vx-ink-soft max-w-md leading-relaxed">
              在「本地工作区」双击任意资产进入专业预览（图片 / PSD / Spine / 字体 / 序列帧 / 音视频 / 源码），或勾选 2 张图片进入并排 / 卷帘 / 洋葱皮 / RGBA 像素差对比。
            </p>
            <Button variant="primary" size="sm" onClick={() => ctx.host.focusView("launchpad")}>
              前往本地工作区选择资产
            </Button>
          </div>
        ) : !isDiffMode && asset && selectedViewer ? (
          /* Pluggable Specialized Format Viewer (Spine / Font / Audio / Video / Text / 3rd-party) */
          <div className="flex-1 min-h-0 flex flex-col bg-vx-ground">
            <SlotErrorBoundary
              key={`${selectedViewer.pluginId}:${selectedViewer.viewer.id}:${asset.assetRef.relPath}`}
              label={selectedViewer.viewer.title}
            >
              <selectedViewer.viewer.Component
                asset={asset}
                compareAsset={null}
                streamUrl={ctx.host.assetUrl}
              />
            </SlotErrorBoundary>
          </div>
        ) : !isDiffMode && asset && isVisualAsset && singleUrl ? (
          /* Single Image / PSD Canvas with 1:1 pixel-aligned pluggable CanvasTool overlays */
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
              <img
                ref={singleImgRef}
                src={singleUrl}
                alt={asset.assetRef.relPath}
                crossOrigin="anonymous"
                draggable={false}
                onLoad={(e) => {
                  setNaturalSize({
                    width: e.currentTarget.naturalWidth,
                    height: e.currentTarget.naturalHeight,
                  });
                }}
                style={{ imageRendering: pixelated || zoom >= 3 ? "pixelated" : "auto" }}
                className="block max-w-[78vw] max-h-[76vh] object-contain select-none shadow-[0_20px_50px_rgba(0,0,0,0.45)]"
              />
              {imageLayerTools.map(({ pluginId, tool }) => {
                if (!tool.Overlay) return null;
                const Overlay = tool.Overlay;
                return (
                  <SlotErrorBoundary key={`${pluginId}:${tool.id}`} label={tool.title}>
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

            {/* Stage-layer CanvasTool Overlays (e.g., Sequence Frame Player, unwarped by zoom/pan) */}
            {stageLayerTools.map(({ pluginId, tool }) => {
              if (!tool.Overlay || activeToolId !== tool.id) return null;
              const Overlay = tool.Overlay;
              return (
                <SlotErrorBoundary key={`${pluginId}:${tool.id}`} label={tool.title}>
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
          <div className="flex-1 flex flex-col items-center justify-center gap-2 bg-vx-ground/92 p-8 text-center">
            <div className="text-[13px] font-medium text-vx-ink">{asset.assetRef.relPath}</div>
            <div className="text-[11.5px] text-vx-ink-muted">
              当前格式（{asset.kind.toUpperCase()}）暂无已启用的查看器插件。可在「插件管理器」中启用对应格式查看器。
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
                  <span className="text-[12px] text-vx-ink-muted">（此侧无文件）</span>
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
            className="flex-1 relative flex items-center justify-center overflow-hidden"
          >
            {leftUrl && (
              <img
                src={leftUrl}
                alt="old"
                draggable={false}
                style={{ ...imgStyle, clipPath: `inset(0 ${100 - wipePct}% 0 0)` }}
                className="absolute max-w-[82%] max-h-[76%] object-contain select-none pointer-events-none"
              />
            )}
            {rightUrl && (
              <img
                src={rightUrl}
                alt="new"
                draggable={false}
                style={{ ...imgStyle, clipPath: `inset(0 0 0 ${wipePct}%)` }}
                className="absolute max-w-[82%] max-h-[76%] object-contain select-none pointer-events-none"
              />
            )}
            <div
              style={{ left: `${wipePct}%` }}
              className="absolute top-0 bottom-0 w-[1.5px] bg-vx-studio pointer-events-none z-10"
            />
            <div
              style={{ left: `${wipePct}%` }}
              onPointerDown={(e) => {
                e.stopPropagation();
                const update = (cx: number) => {
                  const box = wipeBoxRef.current?.getBoundingClientRect();
                  if (!box) return;
                  setWipePct(Math.max(4, Math.min(96, ((cx - box.left) / box.width) * 100)));
                };
                update(e.clientX);
                const onM = (ev: PointerEvent) => update(ev.clientX);
                const onU = () => {
                  window.removeEventListener("pointermove", onM);
                  window.removeEventListener("pointerup", onU);
                };
                window.addEventListener("pointermove", onM);
                window.addEventListener("pointerup", onU);
              }}
              className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 z-20 w-7 h-7 rounded-full bg-vx-studio text-white flex items-center justify-center text-[11px] font-bold shadow-[0_4px_14px_rgba(13,153,255,0.5)] cursor-ew-resize"
            >
              ⇄
            </div>
            <span className="absolute top-14 left-4 vx-mono text-[10.5px] px-2 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground/85 text-vx-ink-soft">
              OLD · {compare?.leftLabel ?? "Left"}
            </span>
            <span className="absolute top-14 right-4 vx-mono text-[10.5px] px-2 py-0.5 rounded-[4px] border border-vx-studio/40 bg-vx-studio/20 text-[#8fd3ff]">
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
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 px-3 py-1.5 rounded-[8px] border border-vx-line bg-vx-hud flex items-center gap-3 text-[11px]">
              <span className="text-vx-ink-soft">新版透明度</span>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(onionOpacity * 100)}
                onChange={(e) => setOnionOpacity(Number(e.target.value) / 100)}
                className="w-28 accent-vx-studio"
              />
              <span className="vx-mono text-vx-ink w-9 text-right">
                {flashOld ? "OLD" : `${Math.round(onionOpacity * 100)}%`}
              </span>
              <span className="text-vx-ink-muted">长按 Space 闪看旧图</span>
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
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 px-3 py-1.5 rounded-[8px] border border-vx-line bg-vx-hud flex items-center gap-3 text-[11px]">
              <span className="text-vx-ink-soft">色差容差</span>
              <input
                type="range"
                min={0}
                max={48}
                value={tolerance}
                onChange={(e) => setTolerance(Number(e.target.value))}
                className="w-24 accent-vx-guide"
              />
              <span className="vx-mono text-vx-ink w-6">{tolerance}</span>
              {pixelDiff && (
                <span className="vx-mono text-[#ff8ab5]">
                  变动 {pixelDiff.changedPct.toFixed(2)}% ({pixelDiff.changedPixels.toLocaleString()} px) · Max Δ {pixelDiff.maxChannelDelta}
                </span>
              )}
            </div>

            {pixelLoading ? (
              <div className="flex items-center gap-2 text-[12px] text-vx-ink-soft">
                <Loader2 className="w-4 h-4 animate-spin text-vx-studio" />
                <span>Rust 正在计算逐像素 RGBA 差异...</span>
              </div>
            ) : pixelDiff ? (
              <img
                src={pixelDiff.diffDataUrl}
                alt="pixel diff"
                draggable={false}
                style={imgStyle}
                className="max-w-[82%] max-h-[76%] object-contain select-none"
              />
            ) : (
              <span className="text-[12px] text-vx-ink-muted">需要左右两侧均为可解码图像才能计算像素差</span>
            )}
          </div>
        )}

        {/* Bottom Figma Floating Studio HUD (shown on Image/PSD canvas & Diff modes) */}
        {(isDiffMode || (!selectedViewer && isVisualAsset)) && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20">
            <FloatingHud>
              <HudButton active={pixelated} onClick={() => setPixelated((v) => !v)}>
                <Grid3X3 className="w-3.5 h-3.5" />
                <span>像素锐利</span>
              </HudButton>
              <HudButton onClick={cycleBg}>
                <Palette className="w-3.5 h-3.5" />
                <span>底色:{bg}</span>
              </HudButton>
              <HudDivider />
              <HudButton
                onClick={() => {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
              >
                <Maximize2 className="w-3.5 h-3.5" />
                <span>1:1</span>
              </HudButton>
              <span className="vx-mono text-[11px] text-vx-ink-soft px-1.5">
                {Math.round(zoom * 100)}%
              </span>
              <HudButton
                onClick={() => {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </HudButton>

              {/* Dynamically injected pluggable Canvas Tools from L3 plugins */}
              {!isDiffMode && matchingCanvasTools.length > 0 && (
                <>
                  <HudDivider />
                  {matchingCanvasTools.map((entry) => {
                    const active = activeToolId === entry.tool.id;
                    return (
                      <HudButton
                        key={`${entry.pluginId}:${entry.tool.id}`}
                        active={active}
                        title={
                          entry.tool.shortcut
                            ? `${entry.tool.title} (${entry.tool.shortcut})`
                            : entry.tool.title
                        }
                        onClick={() => toggleCanvasTool(entry)}
                      >
                        {entry.tool.icon}
                        <span>{entry.tool.title}</span>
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
                    <span>退出对比</span>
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
  const [asset, setAsset] = useState<AssetEntry | null>(() => ctx.host.selection.getAsset());
  const [compare, setCompare] = useState<ComparePair | null>(() => ctx.host.selection.getCompare());

  useEffect(() => {
    const sub = ctx.host.selection.subscribe(() => {
      setAsset(ctx.host.selection.getAsset());
      setCompare(ctx.host.selection.getCompare());
    });
    return () => sub.dispose();
  }, [ctx]);

  const target = compare?.right ?? compare?.left ?? asset;

  return (
    <InspectorSection
      title="Asset Telemetry"
      right={target ? <span className="vx-mono">{target.kind.toUpperCase()}</span> : null}
    >
      {!target ? (
        <div className="text-[11.5px] text-vx-ink-muted flex items-center gap-1.5">
          <Crosshair className="w-3.5 h-3.5" />
          <span>选中任意资产查看实时参数</span>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 text-[11.5px]">
          <div className="vx-mono text-[11px] text-vx-ink break-all">
            {target.assetRef.relPath}
          </div>
          <div className="flex justify-between text-vx-ink-soft">
            <span>分辨率</span>
            <span className="vx-mono text-vx-ink">
              {target.width && target.height ? `${target.width} × ${target.height} px` : "—"}
            </span>
          </div>
          <div className="flex justify-between text-vx-ink-soft">
            <span>体积</span>
            <span className="vx-mono text-vx-ink">{formatBytes(target.sizeBytes)}</span>
          </div>
          <div className="flex justify-between text-vx-ink-soft">
            <span>MIME</span>
            <span className="vx-mono text-vx-ink-muted truncate max-w-[140px]">
              {target.mimeType}
            </span>
          </div>
          <div className="pt-1 flex gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              className="flex-1"
              icon={<Sparkles className="w-3 h-3 text-vx-studio" />}
              onClick={() => ctx.host.selection.openInspect(target)}
            >
              舞台检视
            </Button>
          </div>
        </div>
      )}
    </InspectorSection>
  );
}
