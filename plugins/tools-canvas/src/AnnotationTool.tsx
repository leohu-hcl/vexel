import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, Camera, Check, Download, MapPin, Trash2, X } from "lucide-react";
import { Button, InspectorSection } from "@vexel/ui-kit";
import type { CanvasToolOverlayProps, InspectorPanelProps, PluginContext } from "@vexel/sdk";
import {
  assetKeyOf,
  canvasToolsStore,
  composeAnnotatedPngBlob,
  type CanvasAnnotation,
} from "./canvasToolsStore";

function useToolsSnapshot() {
  return useSyncExternalStore(canvasToolsStore.subscribe, canvasToolsStore.get);
}

interface DraftShape {
  kind: "pin" | "rect" | "arrow";
  x: number;
  y: number;
  w: number;
  h: number;
  x2?: number;
  y2?: number;
}

export function AnnotationOverlay({
  ctx,
  asset,
  zoom,
  active,
  imageEl,
}: CanvasToolOverlayProps & { ctx: PluginContext }) {
  const snap = useToolsSnapshot();
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [dragBox, setDragBox] = useState<{ sx: number; sy: number; ex: number; ey: number } | null>(
    null,
  );
  const [draft, setDraft] = useState<DraftShape | null>(null);
  const [draftText, setDraftText] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const key = assetKeyOf(asset);
  const items = snap.annotationsMap[key] ?? [];
  const invScale = 1 / Math.max(0.25, zoom);

  useEffect(() => {
    if (imageEl) canvasToolsStore.patch({ activeImageEl: imageEl, activeImageKey: key });
  }, [imageEl, key]);

  // Hydrate persisted annotations from plugin KV
  useEffect(() => {
    let alive = true;
    ctx.host
      .call<CanvasAnnotation[] | null>("kv", "get", { key: `annotations:${key}` })
      .then((saved) => {
        if (alive && Array.isArray(saved)) {
          canvasToolsStore.setAnnotations(key, saved);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [ctx, key]);

  const persist = (next: CanvasAnnotation[]) => {
    canvasToolsStore.setAnnotations(key, next);
    void ctx.host.call("kv", "set", { key: `annotations:${key}`, value: next });
  };

  const toNorm = (clientX: number, clientY: number) => {
    const rect = layerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const onLayerPointerDown = (e: React.PointerEvent) => {
    if (!active || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedId(null);

    const sxClient = e.clientX;
    const syClient = e.clientY;
    const start = toNorm(e.clientX, e.clientY);
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - sxClient, ev.clientY - syClient) > 8) {
        moved = true;
        const cur = toNorm(ev.clientX, ev.clientY);
        setDragBox({ sx: start.x, sy: start.y, ex: cur.x, ey: cur.y });
      }
    };

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      const end = toNorm(ev.clientX, ev.clientY);
      setDragBox(null);
      const drawMode = canvasToolsStore.get().annotationDrawMode;

      if (moved && drawMode === "arrow") {
        setDraft({ kind: "arrow", x: start.x, y: start.y, w: 0, h: 0, x2: end.x, y2: end.y });
      } else if (moved) {
        setDraft({
          kind: "rect",
          x: Math.min(start.x, end.x),
          y: Math.min(start.y, end.y),
          w: Math.abs(end.x - start.x),
          h: Math.abs(end.y - start.y),
        });
      } else {
        setDraft({ kind: "pin", x: start.x, y: start.y, w: 0, h: 0 });
      }
      setDraftText("");
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const commitDraft = () => {
    if (!draft || !draftText.trim()) return;
    const nextSeq = items.reduce((m, it) => Math.max(m, it.seqNo), 0) + 1;
    const created: CanvasAnnotation = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      seqNo: nextSeq,
      kind: draft.kind,
      x: draft.x,
      y: draft.y,
      w: draft.w,
      h: draft.h,
      x2: draft.x2,
      y2: draft.y2,
      comment: draftText.trim(),
      resolved: false,
      createdMs: Date.now(),
    };
    persist([...items, created]);
    setDraft(null);
    setDraftText("");
  };

  if (!active && items.length === 0) return null;

  return (
    <div
      ref={layerRef}
      onPointerDown={onLayerPointerDown}
      className={`absolute inset-0 z-25 ${
        active ? "pointer-events-auto cursor-crosshair" : "pointer-events-none"
      }`}
    >
      {/* SVG Layer for Arrows */}
      <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
        <defs>
          <marker id="vx-arrow-red" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="#f43f5e" />
          </marker>
          <marker id="vx-arrow-ok" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="#10b981" />
          </marker>
        </defs>
        {items
          .filter((a) => a.kind === "arrow" && a.x2 != null && a.y2 != null)
          .map((a) => (
            <line
              key={a.id}
              x1={a.x * 100}
              y1={a.y * 100}
              x2={(a.x2 ?? a.x) * 100}
              y2={(a.y2 ?? a.y) * 100}
              stroke={a.resolved ? "#10b981" : "#f43f5e"}
              strokeWidth={0.6}
              markerEnd={a.resolved ? "url(#vx-arrow-ok)" : "url(#vx-arrow-red)"}
            />
          ))}
        {dragBox && snap.annotationDrawMode === "arrow" && (
          <line
            x1={dragBox.sx * 100}
            y1={dragBox.sy * 100}
            x2={dragBox.ex * 100}
            y2={dragBox.ey * 100}
            stroke="#f43f5e"
            strokeDasharray="1.5 1"
            strokeWidth={0.6}
            markerEnd="url(#vx-arrow-red)"
          />
        )}
      </svg>

      {/* Live Drag Rect Preview */}
      {dragBox && snap.annotationDrawMode !== "arrow" && (
        <div
          style={{
            left: `${Math.min(dragBox.sx, dragBox.ex) * 100}%`,
            top: `${Math.min(dragBox.sy, dragBox.ey) * 100}%`,
            width: `${Math.abs(dragBox.ex - dragBox.sx) * 100}%`,
            height: `${Math.abs(dragBox.ey - dragBox.sy) * 100}%`,
          }}
          className="absolute border-2 border-dashed border-rose-400 bg-rose-500/15 pointer-events-none"
        />
      )}

      {/* Existing Pins & Rects */}
      {items.map((a) => {
        const isSel = selectedId === a.id;
        return (
          <div key={a.id}>
            {a.kind === "rect" && a.w > 0.005 && a.h > 0.005 && (
              <div
                style={{
                  left: `${a.x * 100}%`,
                  top: `${a.y * 100}%`,
                  width: `${a.w * 100}%`,
                  height: `${a.h * 100}%`,
                }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  setSelectedId((prev) => (prev === a.id ? null : a.id));
                }}
                className={`absolute border-2 pointer-events-auto cursor-pointer ${
                  a.resolved
                    ? "border-emerald-400/80 bg-emerald-400/10"
                    : "border-rose-500 bg-rose-500/15"
                }`}
              />
            )}

            <div
              style={{
                left: `${a.x * 100}%`,
                top: `${a.y * 100}%`,
                transform: `translate(-50%, -50%) scale(${invScale})`,
              }}
              onPointerDown={(e) => {
                e.stopPropagation();
                setSelectedId((prev) => (prev === a.id ? null : a.id));
              }}
              className="absolute pointer-events-auto cursor-pointer z-20"
            >
              <div
                className={`min-w-[20px] h-5 px-1 rounded-full border-2 border-white shadow-lg flex items-center justify-center text-[10px] font-bold vx-mono ${
                  a.resolved ? "bg-emerald-500 text-black" : "bg-rose-500 text-white"
                }`}
              >
                {a.resolved ? <Check className="w-2.5 h-2.5" /> : a.seqNo}
              </div>

              {isSel && (
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  className="absolute left-1/2 top-6 -translate-x-1/2 z-40 w-56 rounded-[8px] bg-vx-hud border border-vx-line-strong shadow-2xl p-2.5 text-[11px] text-vx-ink flex flex-col gap-2 backdrop-blur-md"
                >
                  <div className="flex items-center justify-between text-[10px] text-vx-ink-muted">
                    <span className="text-rose-300 font-semibold">标注 #{a.seqNo}</span>
                    <button
                      type="button"
                      onClick={() => setSelectedId(null)}
                      className="hover:text-vx-ink cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="leading-snug break-words select-text">{a.comment}</div>
                  <div className="flex items-center justify-between pt-1 border-t border-vx-line">
                    <button
                      type="button"
                      onClick={() => {
                        persist(items.map((it) => (it.id === a.id ? { ...it, resolved: !it.resolved } : it)));
                        setSelectedId(null);
                      }}
                      className="text-[10.5px] text-emerald-300 hover:underline cursor-pointer"
                    >
                      {a.resolved ? "重开" : "标记已修"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        persist(items.filter((it) => it.id !== a.id));
                        setSelectedId(null);
                      }}
                      className="text-[10.5px] text-rose-300 hover:underline cursor-pointer"
                    >
                      删除
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })}

      {/* Inline Draft Popover */}
      {draft && (
        <div
          style={{
            left: `${Math.min(82, Math.max(18, draft.x * 100))}%`,
            top: `${Math.min(82, Math.max(12, draft.y * 100))}%`,
            transform: `translate(-50%, 12px) scale(${invScale})`,
            transformOrigin: "top center",
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute z-40 w-64 rounded-[8px] bg-vx-hud border border-rose-400/60 shadow-2xl p-2.5 flex flex-col gap-2 backdrop-blur-md pointer-events-auto"
        >
          <div className="flex items-center justify-between text-[10.5px] text-rose-300 font-medium">
            <span>
              {draft.kind === "rect"
                ? "新建红框标注"
                : draft.kind === "arrow"
                  ? "新建箭头标注"
                  : "新建图钉标注"}
            </span>
            <button
              type="button"
              onClick={() => setDraft(null)}
              className="text-vx-ink-muted hover:text-vx-ink cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
          <input
            autoFocus
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") commitDraft();
              else if (e.key === "Escape") setDraft(null);
            }}
            placeholder="输入返修说明（Enter 确认）..."
            className="w-full h-7 rounded-[5px] bg-vx-ground border border-vx-line-strong px-2 text-[11.5px] text-vx-ink outline-none focus:border-rose-400"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
              取消
            </Button>
            <Button size="sm" variant="danger" disabled={!draftText.trim()} onClick={commitDraft}>
              添加
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function AnnotationInspector({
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

  if (!asset || (asset.kind !== "image" && asset.kind !== "psd")) return null;
  const key = assetKeyOf(asset);
  const items = snap.annotationsMap[key] ?? [];
  const isToolActive = activeToolId === "annotation";
  if (!isToolActive && items.length === 0) return null;

  const persist = (next: CanvasAnnotation[]) => {
    canvasToolsStore.setAnnotations(key, next);
    void ctx.host.call("kv", "set", { key: `annotations:${key}`, value: next });
  };

  const handleCopyPng = async () => {
    const img = snap.activeImageKey === key ? snap.activeImageEl : null;
    if (!img) {
      ctx.host.toast("info", "请先在舞台中打开该图片再合成导出");
      return;
    }
    try {
      const blob = await composeAnnotatedPngBlob(img, asset.assetRef.relPath, items);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      ctx.host.toast("success", "已将合成返修标注图复制到剪贴板，可直接 Ctrl+V 发群");
    } catch (e) {
      ctx.host.toast("error", `复制返修图失败: ${String(e)}`);
    }
  };

  const handleDownloadPng = async () => {
    const img = snap.activeImageKey === key ? snap.activeImageEl : null;
    if (!img) return;
    try {
      const blob = await composeAnnotatedPngBlob(img, asset.assetRef.relPath, items);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `annotated_${asset.assetRef.relPath.split("/").pop() ?? "export"}.png`;
      a.click();
      URL.revokeObjectURL(url);
      ctx.host.toast("success", "已导出合成返修标注 PNG");
    } catch (e) {
      ctx.host.toast("error", `导出 PNG 失败: ${String(e)}`);
    }
  };

  return (
    <InspectorSection
      title="Annotations (A)"
      right={<span className="vx-mono text-[10px]">{items.length} 条</span>}
    >
      <div className="flex flex-col gap-2">
        <div className="flex gap-1.5">
          <Button
            size="sm"
            variant={snap.annotationDrawMode === "pin-rect" ? "studio" : "secondary"}
            icon={<MapPin className="w-3 h-3" />}
            onClick={() => canvasToolsStore.patch({ annotationDrawMode: "pin-rect" })}
          >
            图钉 / 红框
          </Button>
          <Button
            size="sm"
            variant={snap.annotationDrawMode === "arrow" ? "studio" : "secondary"}
            icon={<ArrowUpRight className="w-3 h-3" />}
            onClick={() => canvasToolsStore.patch({ annotationDrawMode: "arrow" })}
          >
            箭头
          </Button>
        </div>

        {items.length === 0 ? (
          <div className="text-[11px] text-vx-ink-muted">
            {snap.annotationDrawMode === "arrow"
              ? "在图片上拖拽绘制红色指示箭头"
              : "单击打编号图钉，拖拽画区域红框"}
          </div>
        ) : (
          <div className="flex flex-col gap-1 max-h-48 overflow-y-auto">
            {items.map((a) => (
              <div
                key={a.id}
                className="rounded-[5px] border border-vx-line bg-vx-ground px-2 py-1.5 flex items-start justify-between gap-2 text-[11px]"
              >
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() =>
                      persist(items.map((it) => (it.id === a.id ? { ...it, resolved: !it.resolved } : it)))
                    }
                    className={`vx-mono font-bold mr-1.5 cursor-pointer ${
                      a.resolved ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    #{a.seqNo}
                  </button>
                  <span className={a.resolved ? "text-vx-ink-muted line-through" : "text-vx-ink"}>
                    {a.comment}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => persist(items.filter((it) => it.id !== a.id))}
                  className="text-vx-ink-muted hover:text-vx-danger cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {items.length > 0 && (
          <div className="flex gap-1.5 pt-1">
            <Button
              size="sm"
              variant="primary"
              className="flex-1"
              icon={<Camera className="w-3 h-3" />}
              onClick={handleCopyPng}
            >
              复制返修图
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={<Download className="w-3 h-3" />}
              onClick={handleDownloadPng}
            />
          </div>
        )}
      </div>
    </InspectorSection>
  );
}
