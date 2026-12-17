import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, EyeOff, Layers, Loader2, RefreshCw, Search } from "lucide-react";
import { Button, Input, InspectorSection, StatusPill } from "@vexel/ui-kit";
import type { InspectorPanelProps, PluginContext, PsdInspectResult } from "@vexel/sdk";

export function PsdInspectorPanel({
  ctx,
  asset,
}: InspectorPanelProps & { ctx: PluginContext }) {
  const [info, setInfo] = useState<PsdInspectResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const reqSeqRef = useRef(0);

  const wsId = asset?.assetRef.workspaceId ?? "";
  const relPath = asset?.assetRef.relPath ?? "";
  const sha256 = asset?.assetRef.locator.kind === "cas" ? asset.assetRef.locator.sha256 : undefined;
  const isPsd = asset?.kind === "psd";

  const loadPsd = useCallback(
    async (forceFullDecode: boolean) => {
      if (!isPsd || !wsId || !relPath) return;
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await ctx.host.call<PsdInspectResult>("media", "inspectPsd", {
          workspaceId: wsId,
          relPath,
          sha256,
          forceFullDecode,
        });
        if (seq !== reqSeqRef.current) return;
        setInfo(res);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(String(err));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [ctx, isPsd, wsId, relPath, sha256],
  );

  useEffect(() => {
    reqSeqRef.current += 1;
    setInfo(null);
    setError(null);
    setLoading(false);
    setQuery("");
    if (!isPsd || !wsId || !relPath) return;
    const timer = window.setTimeout(() => {
      void loadPsd(false);
    }, 100);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isPsd, wsId, relPath, loadPsd]);

  const filteredLayers = useMemo(() => {
    if (!info) return [];
    const q = query.trim().toLowerCase();
    return q ? info.layers.filter((l) => l.name.toLowerCase().includes(q)) : info.layers;
  }, [info, query]);

  if (!asset || asset.kind !== "psd") return null;

  return (
    <InspectorSection
      title="PSD / PSB Layers"
      right={
        info ? (
          <span className="vx-mono text-[10px]">
            {info.version === 2 ? "PSB" : "PSD"} · {info.layerCount}层
          </span>
        ) : null
      }
    >
      {loading ? (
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
            <span>预览来源</span>
            <StatusPill tone={info.previewSource === "composite" ? "approved" : "synced"}>
              {info.previewSource === "composite"
                ? "完整合成图"
                : info.previewSource === "embedded_thumb"
                  ? "高速嵌入缩略图"
                  : "仅头信息"}
            </StatusPill>
          </div>

          {info.previewSource !== "composite" && info.version === 1 && (
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw className="w-3 h-3" />}
              onClick={() => void loadPsd(true)}
            >
              强制解析完整图层列表
            </Button>
          )}

          {info.layers.length > 0 ? (
            <div className="flex flex-col gap-1.5 pt-1">
              <div className="relative">
                <Search className="w-3 h-3 text-vx-ink-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`搜索 ${info.layerCount} 个图层...`}
                  className="h-6 pl-7 text-[11px]"
                />
              </div>

              <div className="max-h-56 overflow-y-auto rounded-[6px] border border-vx-line bg-vx-ground p-1 flex flex-col gap-0.5">
                {filteredLayers.map((layer, idx) => (
                  <div
                    key={`${layer.name}-${idx}`}
                    className="h-6 px-1.5 rounded-[4px] flex items-center justify-between gap-2 text-[11px] hover:bg-white/[0.04]"
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      {layer.visible ? (
                        <Eye className="w-3 h-3 text-vx-studio shrink-0" />
                      ) : (
                        <EyeOff className="w-3 h-3 text-vx-ink-muted shrink-0" />
                      )}
                      <span
                        className={`truncate ${
                          layer.visible ? "text-vx-ink" : "text-vx-ink-muted line-through"
                        }`}
                      >
                        {layer.name || `(图层 #${idx + 1})`}
                      </span>
                    </span>
                    <span className="vx-mono text-[9.5px] text-vx-ink-muted shrink-0">
                      {layer.width > 0 && layer.height > 0 ? `${layer.width}×${layer.height}` : ""}
                      {layer.opacity < 255 ? ` ${Math.round((layer.opacity / 255) * 100)}%` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-[11px] text-vx-ink-muted pt-1">
              <Layers className="w-3 h-3" />
              <span>当前未读取到独立图层（可能为扁平文件或 PSB 超大图）</span>
            </div>
          )}
        </div>
      ) : null}
    </InspectorSection>
  );
}
