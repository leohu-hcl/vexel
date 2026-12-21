import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Eye,
  EyeOff,
  HardDriveDownload,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { Button, Input, InspectorSection, StatusPill } from "@vexel/ui-kit";
import type { AssetEntry, InspectorPanelProps, PluginContext } from "@vexel/sdk";
import type {
  LargeCacheProgressEvent,
  LargeCacheState,
  LargeFileCacheResult,
} from "@vexel/contracts/workspace";
import type { PsdInspectResult, PsdRenderLayersResult } from "./types";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getLargeCacheState(asset: AssetEntry | null): LargeCacheState | null {
  const v = asset?.extra?.largeCacheState;
  if (v === "cached" || v === "stale" || v === "uncached") return v;
  return null;
}

export function PsdInspectorPanel({
  ctx,
  asset,
}: InspectorPanelProps & { ctx: PluginContext }) {
  const [info, setInfo] = useState<PsdInspectResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [visibleMap, setVisibleMap] = useState<Record<number, boolean>>({});
  const [isCustomMode, setIsCustomMode] = useState(false);
  const [soloIdx, setSoloIdx] = useState<number | null>(null);
  const [preSoloMap, setPreSoloMap] = useState<Record<number, boolean> | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderMeta, setRenderMeta] = useState<{ count: number; durationMs: number } | null>(null);
  const [caching, setCaching] = useState(false);
  const [cacheProgress, setCacheProgress] = useState<LargeCacheProgressEvent | null>(null);

  const reqSeqRef = useRef(0);
  const renderSeqRef = useRef(0);
  const renderTimerRef = useRef<number | null>(null);
  const renderInFlightRef = useRef(false);
  const pendingRenderRef = useRef<(() => Promise<void>) | null>(null);
  const transferIdRef = useRef<string | null>(null);
  const prevOverridePresentRef = useRef(false);
  const pendingForceDecodeKeyRef = useRef<string | null>(null);
  const visibleMapRef = useRef<Record<number, boolean>>({});

  const wsId = asset?.assetRef.workspaceId ?? "";
  const relPath = asset?.assetRef.relPath ?? "";
  const revId = asset?.assetRef.revisionId ?? null;
  const sha256 = asset?.assetRef.locator.kind === "cas" ? asset.assetRef.locator.sha256 : undefined;
  const isPsd = asset?.kind === "psd";
  const cacheState = getLargeCacheState(asset);

  const cancelRender = useCallback(() => {
    renderSeqRef.current += 1;
    pendingRenderRef.current = null;
    if (renderTimerRef.current !== null) {
      window.clearTimeout(renderTimerRef.current);
      renderTimerRef.current = null;
    }
  }, []);

  const initVisibilityFromInfo = useCallback((res: PsdInspectResult) => {
    cancelRender();
    setRendering(false);
    const map: Record<number, boolean> = {};
    for (const layer of res.layers) {
      map[layer.index] = layer.visible;
    }
    visibleMapRef.current = map;
    setVisibleMap(map);
    setIsCustomMode(false);
    setSoloIdx(null);
    setPreSoloMap(null);
    setRenderMeta(null);
  }, [cancelRender]);

  const loadPsd = useCallback(
    async (forceFullDecode: boolean, overrideEntry?: AssetEntry) => {
      if (overrideEntry ? overrideEntry.kind !== "psd" : !isPsd) return;
      const targetWs = overrideEntry?.assetRef.workspaceId ?? wsId;
      const targetRel = overrideEntry?.assetRef.relPath ?? relPath;
      const targetSha = overrideEntry
        ? overrideEntry.assetRef.locator.kind === "cas" ? overrideEntry.assetRef.locator.sha256 : undefined
        : sha256;
      if (!targetWs || !targetRel) return;

      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await ctx.host.call<PsdInspectResult>("media", "inspectPsd", {
          workspaceId: targetWs,
          relPath: targetRel,
          sha256: targetSha,
          forceFullDecode,
        });
        if (seq !== reqSeqRef.current) return;
        setInfo(res);
        initVisibilityFromInfo(res);
        if (forceFullDecode && !res.canToggleLayers) {
          ctx.host.toast("info", "未能提取可交互的独立图层（可能为扁平 PSD 或包含暂不支持的图层块）");
        }
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(String(err));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [isPsd, wsId, relPath, sha256, ctx, initVisibilityFromInfo],
  );

  // Reload header/layers when switching asset or after caching upgrades locator to CAS
  useEffect(() => {
    const identityKey = `${wsId}|${relPath}|${revId ?? ""}|${sha256 ?? ""}`;
    const shouldForceNow = pendingForceDecodeKeyRef.current === identityKey;
    if (shouldForceNow) {
      pendingForceDecodeKeyRef.current = null;
    }
    reqSeqRef.current += 1;
    cancelRender();
    setInfo(null);
    setError(null);
    setLoading(false);
    setQuery("");
    visibleMapRef.current = {};
    setVisibleMap({});
    setIsCustomMode(false);
    setSoloIdx(null);
    setPreSoloMap(null);
    setRendering(false);
    setRenderMeta(null);
    if (!isPsd || !wsId || !relPath) return;
    if (shouldForceNow) {
      void loadPsd(true);
      return () => {
        reqSeqRef.current += 1;
        cancelRender();
      };
    }
    const timer = window.setTimeout(() => {
      void loadPsd(false);
    }, 100);
    return () => {
      window.clearTimeout(timer);
      reqSeqRef.current += 1;
      cancelRender();
    };
  }, [isPsd, wsId, relPath, revId, sha256, loadPsd, cancelRender]);

  // Listen to CAS large-file download progress
  useEffect(() => {
    const sub = ctx.host.onEvent<LargeCacheProgressEvent>("vexel://large-cache-progress", (ev) => {
      if (transferIdRef.current && ev.transferId === transferIdRef.current) {
        setCacheProgress(ev);
      }
    });
    return () => sub.dispose();
  }, [ctx]);

  // Sync ONLY when previewOverride transitions from active -> cleared (e.g. user clicked "还原合并图" on Stage)
  useEffect(() => {
    prevOverridePresentRef.current = Boolean(ctx.host.selection.getPreviewOverride());
    const sub = ctx.host.selection.subscribe(() => {
      const hasOv = Boolean(ctx.host.selection.getPreviewOverride());
      const wasActive = prevOverridePresentRef.current;
      prevOverridePresentRef.current = hasOv;
      if (wasActive && !hasOv && isCustomMode && info) {
        initVisibilityFromInfo(info);
      }
    });
    return () => sub.dispose();
  }, [ctx, isCustomMode, info, initVisibilityFromInfo]);

  // Only run one compositor at a time. Keep the most recent pending request.
  const drainRenderQueue = useCallback(async () => {
    if (renderInFlightRef.current || renderTimerRef.current !== null) return;
    const next = pendingRenderRef.current;
    if (!next) return;
    pendingRenderRef.current = null;
    renderInFlightRef.current = true;
    try {
      await next();
    } finally {
      renderInFlightRef.current = false;
      void drainRenderQueue();
    }
  }, []);

  const scheduleCompositeRender = useCallback(
    (nextMap: Record<number, boolean>, currentInfo: PsdInspectResult) => {
      if (!wsId || !relPath) return;
      if (!currentInfo.layersTruncated && currentInfo.layers.every((layer) => nextMap[layer.index] === layer.visible)) {
        initVisibilityFromInfo(currentInfo);
        ctx.host.selection.setPreviewOverride(null);
        return;
      }
      setIsCustomMode(true);
      pendingRenderRef.current = null;
      if (renderTimerRef.current !== null) {
        window.clearTimeout(renderTimerRef.current);
      }
      const visibleIndices = Object.entries(nextMap)
        .filter(([, vis]) => vis)
        .map(([idxStr]) => Number(idxStr))
        .sort((a, b) => a - b);

      const seq = ++renderSeqRef.current;
      setRendering(true);
      if (ctx.host.intents.canHandle("asset.openStage")) {
        void ctx.host.intents.invoke("asset.openStage");
      }
      pendingRenderRef.current = async () => {
        try {
          const res = await ctx.host.call<PsdRenderLayersResult>("media", "renderPsdLayers", {
            workspaceId: wsId,
            relPath,
            sha256,
            visibleIndices,
            maxSide: 2048,
          });
          if (seq !== renderSeqRef.current) return;
          setRenderMeta({ count: res.renderedLayerCount, durationMs: res.durationMs });
          prevOverridePresentRef.current = true;
          ctx.host.selection.setPreviewOverride({
            workspaceId: wsId,
            relPath,
            revisionId: revId,
            url: ctx.host.assetUrl("raw", res.renderedAsset),
            label: `图层实时合成 · ${visibleIndices.length}/${currentInfo.layers.length} 层`,
          });
        } catch (err) {
          if (seq !== renderSeqRef.current) return;
          ctx.host.toast("error", `图层实时合成失败: ${String(err)}`);
        } finally {
          if (seq === renderSeqRef.current) {
            setRendering(false);
          }
        }
      };
      renderTimerRef.current = window.setTimeout(() => {
        renderTimerRef.current = null;
        void drainRenderQueue();
      }, 35);
    },
    [ctx, relPath, revId, sha256, wsId, initVisibilityFromInfo, drainRenderQueue],
  );

  const handleToggleLayer = (layerIndex: number) => {
    if (!info || !info.canToggleLayers) return;
    const prev = visibleMapRef.current;
    const nextMap = { ...prev, [layerIndex]: !prev[layerIndex] };
    visibleMapRef.current = nextMap;
    setVisibleMap(nextMap);
    setSoloIdx(null);
    setPreSoloMap(null);
    scheduleCompositeRender(nextMap, info);
  };

  const handleSoloLayer = (layerIndex: number) => {
    if (!info || !info.canToggleLayers) return;
    if (soloIdx === layerIndex && preSoloMap) {
      visibleMapRef.current = preSoloMap;
      setVisibleMap(preSoloMap);
      setSoloIdx(null);
      setPreSoloMap(null);
      scheduleCompositeRender(preSoloMap, info);
      return;
    }
    const snapshot = { ...visibleMapRef.current };
    const nextMap: Record<number, boolean> = {};
    for (const l of info.layers) {
      nextMap[l.index] = l.index === layerIndex;
    }
    visibleMapRef.current = nextMap;
    setPreSoloMap(snapshot);
    setSoloIdx(layerIndex);
    setVisibleMap(nextMap);
    scheduleCompositeRender(nextMap, info);
  };

  const handleSetAllLayers = (visible: boolean) => {
    if (!info || !info.canToggleLayers) return;
    const nextMap: Record<number, boolean> = {};
    for (const l of info.layers) {
      nextMap[l.index] = visible;
    }
    visibleMapRef.current = nextMap;
    setVisibleMap(nextMap);
    setSoloIdx(null);
    setPreSoloMap(null);
    scheduleCompositeRender(nextMap, info);
  };

  const handleResetComposite = () => {
    if (!info) return;
    initVisibilityFromInfo(info);
    ctx.host.selection.setPreviewOverride(null);
  };

  const handleCacheAndParseLayers = async () => {
    if (!asset || caching) return;
    const tid = `psd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    transferIdRef.current = tid;
    setCaching(true);
    setCacheProgress({
      transferId: tid,
      workspaceId: asset.assetRef.workspaceId,
      relPath: asset.assetRef.relPath,
      copiedBytes: 0,
      totalBytes: asset.sizeBytes,
      percent: 0,
      bytesPerSec: 0,
      phase: "copying",
    });
    try {
      const res = await ctx.host.call<LargeFileCacheResult>("asset", "cacheLargeFile", {
        workspaceId: asset.assetRef.workspaceId,
        relPath: asset.assetRef.relPath,
        transferId: tid,
      });
      const prevKey = `${wsId}|${relPath}|${revId ?? ""}|${sha256 ?? ""}`;
      const nextSha =
        res.entry.assetRef.locator.kind === "cas" ? res.entry.assetRef.locator.sha256 : "";
      const nextKey = `${res.entry.assetRef.workspaceId}|${res.entry.assetRef.relPath}|${res.entry.assetRef.revisionId ?? ""}|${nextSha}`;
      ctx.host.toast(
        "success",
        res.status === "up_to_date"
          ? "本地缓存已是最新，开始解析图层…"
          : `已下载到本地缓存 (${formatBytes(res.entry.sizeBytes)})，正在解析图层…`,
      );
      if (nextKey !== prevKey) {
        // Let the identity useEffect trigger loadPsd(true) after its cleanup runs so reqSeqRef is never bumped mid-flight.
        pendingForceDecodeKeyRef.current = nextKey;
        ctx.host.selection.setAsset(res.entry);
      } else {
        ctx.host.selection.setAsset(res.entry);
        await loadPsd(true, res.entry);
      }
    } catch (err) {
      ctx.host.toast("error", `下载到本地缓存失败: ${String(err)}`);
    } finally {
      transferIdRef.current = null;
      setCaching(false);
      setCacheProgress(null);
    }
  };

  const filteredLayers = useMemo(() => {
    if (!info) return [];
    const q = query.trim().toLowerCase();
    return q
      ? info.layers.filter(
          (l) =>
            l.name.toLowerCase().includes(q) ||
            (l.groupPath ?? []).some((g) => g.toLowerCase().includes(q)),
        )
      : info.layers;
  }, [info, query]);

  const visibleCount = useMemo(() => {
    if (!info) return 0;
    return info.layers.reduce((acc, l) => acc + (visibleMap[l.index] ? 1 : 0), 0);
  }, [info, visibleMap]);

  if (!asset || asset.kind !== "psd") return null;

  const needsCacheBeforeParse =
    !asset.assetRef.revisionId && (cacheState === "uncached" || cacheState === "stale");

  return (
    <InspectorSection
      title="PSD / PSB Layers"
      right={
        info ? (
          <span className="vx-mono text-[10px]">
            {info.version === 2 ? "PSB" : "PSD"} · {info.layersParsed ? `${info.layerCount}层` : "头信息"}
          </span>
        ) : null
      }
    >
      {loading && !caching ? (
        <div className="flex items-center gap-2 text-[11.5px] text-vx-ink-muted py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-vx-studio" />
          <span>解析 PSD 文件头与图层...</span>
        </div>
      ) : error ? (
        <div className="flex flex-col gap-2 text-[11px] text-vx-danger">
          <div className="break-all">{error}</div>
          <Button size="sm" variant="secondary" onClick={() => void loadPsd(false)}>
            重试解析
          </Button>
        </div>
      ) : info ? (
        <div className="flex flex-col gap-2 text-[11.5px]">
          <div className="flex items-center justify-between text-vx-ink-soft">
            <span>色彩空间</span>
            <span className="vx-mono text-vx-ink">
              {info.colorMode} {info.depth}-bit ({info.channels}ch)
            </span>
          </div>

          <div className="flex items-center justify-between text-vx-ink-soft">
            <span>当前画布</span>
            <StatusPill tone={isCustomMode ? "pending" : "approved"}>
              {isCustomMode
                ? `自定义图层 (${visibleCount}/${info.layers.length})`
                : info.previewSource === "composite" || info.previewSource === "embedded_thumb"
                  ? "PS 合并图"
                  : "仅头信息"}
            </StatusPill>
          </div>

          {/* Unparsed PSD/PSB: guide large-file local cache first, or parse directly */}
          {!info.layersParsed && (
            <div className="flex flex-col gap-1.5 pt-0.5">
              {needsCacheBeforeParse ? (
                <div className="rounded-[6px] border border-vx-studio/30 bg-vx-ground p-2.5 flex flex-col gap-2">
                  <div className="text-[11px] text-vx-ink-soft leading-[16px]">
                    解析图层列表与切换显隐需读取完整图层数据。建议先下载到本地大文件缓存（单槽覆盖，不产生历史冗余），避免跨网重复读取。
                  </div>
                  {cacheProgress && (
                    <div className="flex flex-col gap-1">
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
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={caching || loading}
                    icon={
                      caching ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <HardDriveDownload className="w-3 h-3" />
                      )
                    }
                    onClick={() => void handleCacheAndParseLayers()}
                  >
                    {caching
                      ? `下载中 ${(cacheProgress?.percent ?? 0).toFixed(0)}%…`
                      : cacheState === "stale"
                        ? "更新本地缓存并解析图层"
                        : "下载到本地缓存并解析图层"}
                  </Button>
                  <button
                    type="button"
                    disabled={caching || loading}
                    onClick={() => void loadPsd(true)}
                    className="text-[10.5px] text-vx-ink-muted hover:text-vx-ink underline cursor-pointer self-center disabled:opacity-40"
                  >
                    跳过缓存，直接强制解析图层
                  </button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={loading}
                  icon={<RefreshCw className="w-3 h-3 text-vx-studio" />}
                  onClick={() => void loadPsd(true)}
                >
                  强制解析完整图层列表（支持显隐）
                </Button>
              )}
            </div>
          )}

          {info.layersParsed && info.layers.length > 0 ? (
            <div className="flex flex-col gap-1.5 pt-1">
              {/* Layer visibility controls toolbar */}
              <div className="flex items-center justify-between gap-1 text-[10.5px]">
                <span className="vx-mono text-vx-ink-muted flex items-center gap-1">
                  {rendering && <Loader2 className="w-3 h-3 animate-spin text-vx-studio" />}
                  <span>
                    {rendering
                      ? "合成中…"
                      : renderMeta && isCustomMode
                        ? `${renderMeta.durationMs}ms`
                        : `可见 ${visibleCount}/${info.layers.length}`}
                  </span>
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleSetAllLayers(true)}
                    className="px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
                  >
                    全显
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetAllLayers(false)}
                    className="px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
                  >
                    全隐
                  </button>
                  {isCustomMode && (
                    <button
                      type="button"
                      onClick={handleResetComposite}
                      title="还原为 Photoshop 原始合并图"
                      className="px-1.5 py-0.5 rounded-[4px] border border-vx-guide/40 bg-vx-guide/15 text-[#ff8ab5] hover:bg-vx-guide/25 inline-flex items-center gap-0.5 cursor-pointer"
                    >
                      <RotateCcw className="w-2.5 h-2.5" />
                      <span>还原</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="relative">
                <Search className="w-3 h-3 text-vx-ink-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`搜索 ${info.layerCount} 个图层或分组...`}
                  className="h-6 pl-7 text-[11px]"
                />
              </div>

              <div className="max-h-72 overflow-y-auto rounded-[6px] border border-vx-line bg-vx-ground p-1 flex flex-col gap-0.5">
                {filteredLayers.map((layer) => {
                  const isVis = Boolean(visibleMap[layer.index]);
                  const isSolo = soloIdx === layer.index;
                  const depth = Math.min(4, layer.groupPath?.length ?? 0);
                  const groupTip =
                    layer.groupPath && layer.groupPath.length > 0
                      ? `${layer.groupPath.join(" / ")} / ${layer.name}`
                      : layer.name;
                  return (
                    <div
                      key={layer.index}
                      title={`${groupTip}（点击切换显隐）`}
                      onClick={() => handleToggleLayer(layer.index)}
                      style={{ paddingLeft: `${4 + depth * 10}px` }}
                      className={`group min-h-[26px] pr-1.5 py-0.5 rounded-[4px] flex items-center justify-between gap-1.5 text-[11px] cursor-pointer select-none transition-colors ${
                        isSolo
                          ? "bg-vx-studio/18 ring-1 ring-vx-studio/45"
                          : "hover:bg-white/[0.06]"
                      }`}
                    >
                      <div className="inline-flex items-center gap-1.5 min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleLayer(layer.index);
                          }}
                          title={isVis ? "点击隐藏此图层" : "点击显示此图层"}
                          className={`w-5 h-5 rounded-[4px] inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors ${
                            isVis
                              ? "text-vx-studio hover:bg-vx-studio/20"
                              : "text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.08]"
                          }`}
                        >
                          {isVis ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                        </button>
                        {layer.clippingMask && (
                          <span
                            title="剪切蒙版图层"
                            className="vx-mono text-[10px] text-vx-ink-muted shrink-0"
                          >
                            ↳
                          </span>
                        )}
                        <div className="min-w-0 flex-1 flex flex-col">
                          <span
                            className={`truncate leading-tight ${
                              isVis ? "text-vx-ink" : "text-vx-ink-muted line-through"
                            }`}
                          >
                            {layer.name || `(图层 #${layer.index + 1})`}
                          </span>
                          {layer.groupPath && layer.groupPath.length > 0 && (
                            <span className="truncate text-[9.5px] text-vx-ink-muted leading-tight">
                              {layer.groupPath.join(" / ")}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSoloLayer(layer.index);
                          }}
                          title={isSolo ? "退出独显并恢复之前状态" : "仅显示此图层 (Solo)"}
                          className={`px-1 py-0.5 rounded-[3px] vx-mono text-[9px] leading-none cursor-pointer transition-opacity ${
                            isSolo
                              ? "bg-vx-studio text-vx-ink opacity-100"
                              : "bg-white/[0.06] text-vx-ink-soft hover:text-vx-ink opacity-0 group-hover:opacity-100"
                          }`}
                        >
                          S
                        </button>
                        <span className="vx-mono text-[9.5px] text-vx-ink-muted">
                          {layer.width > 0 && layer.height > 0 ? `${layer.width}×${layer.height}` : ""}
                          {layer.opacity < 255 ? ` ${Math.round((layer.opacity / 255) * 100)}%` : ""}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {info.layersTruncated && (
                <div className="text-[10px] text-vx-ink-muted">
                  注：图层总数超过 {info.layers.length}，仅展示前 {info.layers.length} 个图层。
                </div>
              )}
              {isCustomMode && (
                <div className="text-[10px] text-vx-ink-muted leading-[15px]">
                  提示：分图层合成支持常规栅格混合模式与剪切蒙版；如包含复杂 PS 特效或调节图层，可点击「还原」对照原合并图。
                </div>
              )}
            </div>
          ) : info.layersParsed ? (
            <div className="flex items-center gap-1.5 text-[11px] text-vx-ink-muted pt-1">
              <Layers className="w-3 h-3" />
              <span>当前 PSD 为单层扁平文件，无独立子图层</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </InspectorSection>
  );
}
