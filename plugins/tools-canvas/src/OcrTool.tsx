import { useEffect, useState, useSyncExternalStore } from "react";
import { Copy, Download, Loader2, ScanText } from "lucide-react";
import { Button, InspectorSection, StatusPill } from "@vexel/ui-kit";
import type {
  CanvasToolOverlayProps,
  InspectorPanelProps,
  OcrImageResult,
  OcrModelVariant,
  OcrStatus,
  PluginContext,
} from "@vexel/sdk";
import { assetKeyOf, canvasToolsStore } from "./canvasToolsStore";

function useToolsSnapshot() {
  return useSyncExternalStore(canvasToolsStore.subscribe, canvasToolsStore.get);
}

/** Clickable normalized OCR text-box overlay aligned 1:1 with the image on stage. */
export function OcrOverlay({
  ctx,
  asset,
  active,
}: CanvasToolOverlayProps & { ctx: PluginContext }) {
  const snap = useToolsSnapshot();
  const key = assetKeyOf(asset);
  const result = snap.ocrResultsMap[key];

  if (!active || !result || result.lines.length === 0) return null;

  return (
    <div className="absolute inset-0 z-25 pointer-events-none select-none">
      {result.lines.map((line, idx) => {
        const selected = snap.ocrSelectedIdx === idx;
        return (
          <button
            key={`${idx}-${line.text}`}
            type="button"
            style={{
              left: `${line.x * 100}%`,
              top: `${line.y * 100}%`,
              width: `${Math.max(0.01, line.w) * 100}%`,
              height: `${Math.max(0.01, line.h) * 100}%`,
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={async (e) => {
              e.stopPropagation();
              canvasToolsStore.patch({ ocrSelectedIdx: idx });
              try {
                await navigator.clipboard.writeText(line.text);
                ctx.host.toast("success", `已复制识别文字：${line.text}`);
              } catch {
                // ignore
              }
            }}
            title={`${line.text} (${Math.round(line.confidence * 100)}%) — 点击复制`}
            className={`absolute pointer-events-auto cursor-pointer border transition-colors ${
              selected
                ? "border-vx-studio bg-vx-studio/28 ring-1 ring-vx-studio"
                : "border-amber-400/80 bg-amber-400/14 hover:bg-vx-studio/22 hover:border-vx-studio"
            }`}
          />
        );
      })}
    </div>
  );
}

export function OcrInspector({
  ctx,
  asset,
}: InspectorPanelProps & { ctx: PluginContext }) {
  const snap = useToolsSnapshot();
  const [activeToolId, setActiveToolId] = useState<string | null>(() =>
    ctx.host.contributions.getActiveCanvasToolId(),
  );

  useEffect(() => {
    const sub = ctx.host.contributions.subscribe(() => {
      setActiveToolId(ctx.host.contributions.getActiveCanvasToolId());
    });
    return () => sub.dispose();
  }, [ctx]);

  const isToolActive = activeToolId === "ocr";
  const key = asset ? assetKeyOf(asset) : "";
  const result = key ? snap.ocrResultsMap[key] ?? null : null;

  const refreshStatus = async (variant: OcrModelVariant) => {
    try {
      const st = await ctx.host.call<OcrStatus>("ocr", "status", { variant });
      canvasToolsStore.patch({ ocrStatus: st, ocrError: null });
    } catch (err) {
      canvasToolsStore.patch({ ocrError: String(err) });
    }
  };

  useEffect(() => {
    if (isToolActive) {
      void refreshStatus(snap.ocrVariant);
    }
  }, [isToolActive, snap.ocrVariant]);

  if (!asset || (asset.kind !== "image" && asset.kind !== "psd")) return null;
  if (!isToolActive && !result) return null;

  const handleDownloadModels = async () => {
    canvasToolsStore.patch({ ocrDownloading: true, ocrError: null });
    ctx.host.toast("info", `正在下载 PP-OCRv5 (${snap.ocrVariant}) 离线模型...`);
    try {
      const st = await ctx.host.call<OcrStatus>("ocr", "downloadModels", {
        variant: snap.ocrVariant,
        force: false,
      });
      canvasToolsStore.patch({ ocrStatus: st, ocrDownloading: false });
      ctx.host.toast("success", "PP-OCRv5 离线模型下载就绪");
    } catch (err) {
      canvasToolsStore.patch({ ocrDownloading: false, ocrError: String(err) });
      ctx.host.toast("error", `模型下载失败: ${String(err)}`);
    }
  };

  const handleRecognize = async () => {
    canvasToolsStore.patch({ ocrRunning: true, ocrError: null });
    try {
      const res = await ctx.host.call<OcrImageResult>("ocr", "recognize", {
        workspaceId: asset.assetRef.workspaceId,
        relPath: asset.assetRef.relPath,
        sha256: asset.assetRef.locator.kind === "cas" ? asset.assetRef.locator.sha256 : undefined,
        variant: snap.ocrVariant,
      });
      canvasToolsStore.setOcrResult(key, res);
      canvasToolsStore.patch({ ocrRunning: false });
      ctx.host.toast(
        "success",
        `OCR 完成：识别 ${res.lines.length} 行文字 (${res.durationMs}ms)`,
      );
    } catch (err) {
      canvasToolsStore.patch({ ocrRunning: false, ocrError: String(err) });
      ctx.host.toast("error", `OCR 识别失败: ${String(err)}`);
    }
  };

  const handleCopyAll = async () => {
    if (!result || result.lines.length === 0) return;
    try {
      await navigator.clipboard.writeText(result.lines.map((l) => l.text).join("\n"));
      ctx.host.toast("success", `已复制全部 ${result.lines.length} 行文字`);
    } catch (e) {
      ctx.host.toast("error", `复制失败: ${String(e)}`);
    }
  };

  return (
    <InspectorSection
      title="Local OCR (O)"
      right={
        snap.ocrStatus ? (
          <StatusPill tone={snap.ocrStatus.ready ? "approved" : "pending"}>
            {snap.ocrStatus.ready ? "模型就绪" : `缺 ${snap.ocrStatus.missingFiles.length} 文件`}
          </StatusPill>
        ) : null
      }
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="text-vx-ink-soft">PP-OCRv5 规格</span>
          <select
            value={snap.ocrVariant}
            onChange={(e) =>
              canvasToolsStore.patch({ ocrVariant: e.target.value as OcrModelVariant })
            }
            className="h-6 bg-vx-surface border border-vx-line rounded-[5px] px-1.5 vx-mono text-[10.5px] text-vx-ink outline-none cursor-pointer"
          >
            <option value="mobile">Mobile (~21MB)</option>
            <option value="server">Server (~172MB)</option>
          </select>
        </div>

        <div className="flex gap-1.5">
          {snap.ocrStatus && !snap.ocrStatus.ready ? (
            <Button
              size="sm"
              variant="primary"
              className="flex-1"
              disabled={snap.ocrDownloading}
              icon={
                snap.ocrDownloading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Download className="w-3 h-3" />
                )
              }
              onClick={handleDownloadModels}
            >
              {snap.ocrDownloading ? "下载模型中..." : "一键下载离线模型"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="studio"
              className="flex-1"
              disabled={snap.ocrRunning}
              icon={
                snap.ocrRunning ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <ScanText className="w-3 h-3" />
                )
              }
              onClick={handleRecognize}
            >
              {snap.ocrRunning ? "ONNX 推理中..." : "识别原图文字"}
            </Button>
          )}
        </div>

        {snap.ocrError && (
          <div className="text-[11px] text-vx-danger break-all leading-snug">{snap.ocrError}</div>
        )}

        {result && (
          <div className="flex flex-col gap-1.5 pt-1">
            <div className="flex items-center justify-between text-[10.5px] vx-mono text-vx-ink-muted">
              <span>
                {result.lines.length} 行 · {result.durationMs}ms{result.tiled ? " · 滑窗切片" : ""}
              </span>
              {result.lines.length > 0 && (
                <button
                  type="button"
                  onClick={handleCopyAll}
                  className="text-vx-studio hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <Copy className="w-2.5 h-2.5" />
                  <span>复制全部</span>
                </button>
              )}
            </div>

            {result.lines.length === 0 ? (
              <div className="text-[11px] text-vx-ink-muted">未检测到有效文字区域</div>
            ) : (
              <div className="max-h-56 overflow-y-auto rounded-[6px] border border-vx-line bg-vx-ground p-1 flex flex-col gap-0.5">
                {result.lines.map((line, idx) => (
                  <button
                    key={`${idx}-${line.text}`}
                    type="button"
                    onClick={async () => {
                      canvasToolsStore.patch({ ocrSelectedIdx: idx });
                      try {
                        await navigator.clipboard.writeText(line.text);
                        ctx.host.toast("success", `已复制：${line.text}`);
                      } catch {
                        // ignore
                      }
                    }}
                    className={`w-full text-left px-2 py-1 rounded-[4px] flex items-center justify-between gap-2 text-[11px] cursor-pointer ${
                      snap.ocrSelectedIdx === idx
                        ? "bg-vx-studio/20 text-vx-ink"
                        : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
                    }`}
                  >
                    <span className="truncate select-text">{line.text}</span>
                    <span className="vx-mono text-[9.5px] text-vx-ink-muted shrink-0">
                      {Math.round(line.confidence * 100)}%
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
}
