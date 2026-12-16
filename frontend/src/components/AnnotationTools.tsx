import React, { useRef, useState } from "react";
import {
  Bot,
  Camera,
  Check,
  History,
  MapPin,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { AssetAnnotation, ReviewStatus } from "../types";

export interface DraftAnnotationShape {
  kind: "pin" | "rect";
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Render an image + all active numbered red pins/boxes + a crisp footer rework legend
 * onto an Offscreen Canvas and copy the resulting PNG straight into the clipboard
 * for instant Ctrl+V pasting into Feishu / WeChat / DingTalk.
 */
export async function composeAnnotatedImageToClipboard(
  img: HTMLImageElement,
  relPath: string,
  annotations: AssetAnnotation[],
  extraNote?: string,
): Promise<void> {
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) {
    throw new Error("图片尚未加载完成");
  }

  // Scale up tiny icons so annotations and legend text stay crystal clear
  const minCanvasW = 560;
  const maxCanvasSide = 1600;
  let drawW = natW;
  let drawH = natH;
  if (Math.max(drawW, drawH) > maxCanvasSide) {
    const s = maxCanvasSide / Math.max(drawW, drawH);
    drawW = Math.round(drawW * s);
    drawH = Math.round(drawH * s);
  }
  const pad = 28;
  const stageW = Math.max(minCanvasW, drawW + pad * 2);
  const stageH = Math.max(220, drawH + pad * 2);
  const imgLeft = Math.round((stageW - drawW) / 2);
  const imgTop = Math.round((stageH - drawH) / 2);

  const lines: string[] = [];
  for (const a of annotations) {
    const aiTag = a.author?.startsWith("agent:") ? " [AI]" : "";
    lines.push(`#${a.seq_no}${aiTag}${a.resolved ? " [已修]" : ""}  ${a.comment || "(未填说明)"}`);
  }
  if (extraNote?.trim()) {
    lines.push(`备注：${extraNote.trim()}`);
  }
  const legendLineH = 24;
  const headerH = 38;
  const footerH = lines.length > 0 ? 22 + lines.length * legendLineH : 16;
  const totalH = headerH + stageH + footerH;

  const canvas = document.createElement("canvas");
  canvas.width = stageW;
  canvas.height = totalH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 初始化失败");

  // Header strip
  ctx.fillStyle = "#141824";
  ctx.fillRect(0, 0, stageW, headerH);
  ctx.fillStyle = "#f43f5e";
  ctx.fillRect(0, 0, 5, headerH);
  ctx.fillStyle = "#f8fafc";
  ctx.font = '600 13px "Segoe UI", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(`ArtVault 返修标注 · ${relPath}  (${natW}×${natH})`, 16, 24);

  // Stage background + subtle checkerboard behind sprite
  ctx.fillStyle = "#1b202c";
  ctx.fillRect(0, headerH, stageW, stageH);

  const tile = 12;
  ctx.save();
  ctx.beginPath();
  ctx.rect(imgLeft, headerH + imgTop, drawW, drawH);
  ctx.clip();
  for (let y = 0; y < drawH; y += tile) {
    for (let x = 0; x < drawW; x += tile) {
      ctx.fillStyle = ((x / tile + y / tile) & 1) === 0 ? "#242a38" : "#2f3647";
      ctx.fillRect(imgLeft + x, headerH + imgTop + y, tile, tile);
    }
  }
  ctx.imageSmoothingEnabled = drawW <= natW * 2;
  ctx.drawImage(img, imgLeft, headerH + imgTop, drawW, drawH);
  ctx.restore();

  // Sprite border frame
  ctx.strokeStyle = "rgba(129,140,248,0.65)";
  ctx.lineWidth = 1;
  ctx.strokeRect(imgLeft + 0.5, headerH + imgTop + 0.5, drawW - 1, drawH - 1);

  // Draw numbered red boxes and pins
  for (const a of annotations) {
    const color = a.resolved ? "#10b981" : "#f43f5e";
    if (a.kind === "rect" && a.w > 0.005 && a.h > 0.005) {
      const rx = imgLeft + a.x * drawW;
      const ry = headerH + imgTop + a.y * drawH;
      const rw = a.w * drawW;
      const rh = a.h * drawH;
      ctx.fillStyle = a.resolved ? "rgba(16,185,129,0.14)" : "rgba(244,63,94,0.16)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(rx, ry, rw, rh);

      // Badge at top-left of rect
      ctx.beginPath();
      ctx.arc(rx, ry, 11, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.font = '700 12px "Segoe UI", sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(a.seq_no), rx, ry + 0.5);
    } else {
      const px = imgLeft + a.x * drawW;
      const py = headerH + imgTop + a.y * drawH;
      ctx.beginPath();
      ctx.arc(px, py, 12, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.font = '700 12px "Segoe UI", sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(a.seq_no), px, py + 0.5);
    }
  }

  // Footer legend with modification instructions
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, headerH + stageH, stageW, footerH);
  ctx.fillStyle = "#1e293b";
  ctx.font = '500 13px "Segoe UI", "Microsoft YaHei UI", sans-serif';
  lines.forEach((line, idx) => {
    ctx.fillText(line, 16, headerH + stageH + 24 + idx * legendLineH);
  });

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("生成标注图 PNG 失败");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

interface AnnotationCanvasOverlayProps {
  active: boolean;
  zoom: number;
  currentAnnotations: AssetAnnotation[];
  historyAnnotations: AssetAnnotation[];
  showHistory: boolean;
  onCreate: (shape: DraftAnnotationShape, comment: string) => Promise<void>;
  onToggleResolved: (ann: AssetAnnotation) => Promise<void>;
  onDelete: (ann: AssetAnnotation) => Promise<void>;
}

/**
 * Interactive pin & box annotation layer rendered inside `SliceCanvasBox`.
 * Click to drop a numbered pin; click-drag to draw a numbered red highlight box.
 */
export const AnnotationCanvasOverlay: React.FC<AnnotationCanvasOverlayProps> = ({
  active,
  zoom,
  currentAnnotations,
  historyAnnotations,
  showHistory,
  onCreate,
  onToggleResolved,
  onDelete,
}) => {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [dragRect, setDragRect] = useState<{
    sx: number;
    sy: number;
    ex: number;
    ey: number;
  } | null>(null);
  const [draft, setDraft] = useState<DraftAnnotationShape | null>(null);
  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const invScale = 1 / Math.max(0.25, zoom);

  const toNorm = (clientX: number, clientY: number) => {
    const rect = layerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const handleLayerMouseDown = (e: React.MouseEvent) => {
    if (!active || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedId(null);

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startNorm = toNorm(e.clientX, e.clientY);
    let movedFar = false;

    const onMove = (ev: MouseEvent) => {
      const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY);
      if (dist > 8) {
        movedFar = true;
        const curNorm = toNorm(ev.clientX, ev.clientY);
        setDragRect({
          sx: startNorm.x,
          sy: startNorm.y,
          ex: curNorm.x,
          ey: curNorm.y,
        });
      }
    };

    const onUp = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      const endNorm = toNorm(ev.clientX, ev.clientY);
      setDragRect(null);
      if (movedFar) {
        const x = Math.min(startNorm.x, endNorm.x);
        const y = Math.min(startNorm.y, endNorm.y);
        const w = Math.abs(endNorm.x - startNorm.x);
        const h = Math.abs(endNorm.y - startNorm.y);
        setDraft({ kind: "rect", x, y, w, h });
      } else {
        setDraft({ kind: "pin", x: startNorm.x, y: startNorm.y, w: 0, h: 0 });
      }
      setDraftText("");
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const commitDraft = async () => {
    if (!draft || !draftText.trim() || saving) return;
    setSaving(true);
    try {
      await onCreate(draft, draftText.trim());
      setDraft(null);
      setDraftText("");
    } finally {
      setSaving(false);
    }
  };

  const allShown = [
    ...currentAnnotations.map((a) => ({ ann: a, isHistory: false })),
    ...(showHistory ? historyAnnotations.map((a) => ({ ann: a, isHistory: true })) : []),
  ];

  if (!active && allShown.length === 0) return null;

  return (
    <div
      ref={layerRef}
      onMouseDown={handleLayerMouseDown}
      onDoubleClick={active ? (e) => e.stopPropagation() : undefined}
      className={`absolute inset-0 z-20 ${
        active ? "pointer-events-auto cursor-crosshair" : "pointer-events-none"
      }`}
    >
      {/* Live Drag Box Preview */}
      {dragRect && (
        <div
          style={{
            left: `${Math.min(dragRect.sx, dragRect.ex) * 100}%`,
            top: `${Math.min(dragRect.sy, dragRect.ey) * 100}%`,
            width: `${Math.abs(dragRect.ex - dragRect.sx) * 100}%`,
            height: `${Math.abs(dragRect.ey - dragRect.sy) * 100}%`,
          }}
          className="absolute border-2 border-dashed border-rose-400 bg-rose-500/15 pointer-events-none"
        />
      )}

      {/* Existing Current + Historical Pins & Boxes */}
      {allShown.map(({ ann, isHistory }) => {
        const isSel = selectedId === ann.id;
        const isAi = ann.author?.startsWith("agent:");
        const badgeColor = isHistory
          ? ann.resolved
            ? "bg-emerald-700/80 border-emerald-300/60 text-emerald-100"
            : "bg-amber-500/90 border-amber-200 text-slate-950"
          : ann.resolved
            ? "bg-emerald-500 border-white text-slate-950"
            : isAi
              ? "bg-violet-500 border-white text-white"
              : "bg-rose-500 border-white text-white";
        const boxBorder = isHistory
          ? "border-dashed border-amber-400/85 bg-amber-400/10"
          : ann.resolved
            ? "border-emerald-400/75 bg-emerald-400/10"
            : isAi
              ? "border-violet-400 bg-violet-500/15"
              : "border-rose-500 bg-rose-500/15";

        const badgePosStyle =
          ann.kind === "rect" && ann.w > 0.005 && ann.h > 0.005
            ? { left: `${ann.x * 100}%`, top: `${ann.y * 100}%` }
            : { left: `${ann.x * 100}%`, top: `${ann.y * 100}%` };

        return (
          <React.Fragment key={ann.id}>
            {ann.kind === "rect" && ann.w > 0.005 && ann.h > 0.005 && (
              <div
                style={{
                  left: `${ann.x * 100}%`,
                  top: `${ann.y * 100}%`,
                  width: `${ann.w * 100}%`,
                  height: `${ann.h * 100}%`,
                }}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  setSelectedId((prev) => (prev === ann.id ? null : ann.id));
                }}
                className={`absolute border-2 pointer-events-auto cursor-pointer ${boxBorder}`}
              />
            )}

            <div
              style={{
                ...badgePosStyle,
                transform: `translate(-50%, -50%) scale(${invScale})`,
                transformOrigin: "center",
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                setSelectedId((prev) => (prev === ann.id ? null : ann.id));
              }}
              title={`${isHistory ? "[历史返修] " : ""}#${ann.seq_no} ${ann.comment}`}
              className={`absolute pointer-events-auto cursor-pointer z-20`}
            >
              <div
                className={`min-w-[20px] h-5 px-1 rounded-full border-2 shadow-lg flex items-center justify-center text-[10px] font-bold font-mono transition hover:scale-110 ${badgeColor}`}
              >
                {ann.resolved ? (
                  <Check className="w-2.5 h-2.5" />
                ) : (
                  <span className="inline-flex items-center gap-0.5">
                    {isAi && <Bot className="w-2.5 h-2.5" />}
                    {isHistory ? `旧${ann.seq_no}` : ann.seq_no}
                  </span>
                )}
              </div>

              {isSel && (
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  className="absolute left-1/2 top-6 -translate-x-1/2 z-40 w-56 rounded-xl bg-[#131722]/96 border border-white/15 shadow-2xl p-2.5 text-[11px] text-white space-y-2 backdrop-blur-md"
                >
                  <div className="flex items-center justify-between gap-1 text-[10px] text-white/65">
                    <span
                      className={
                        isHistory
                          ? "text-amber-300 font-semibold"
                          : isAi
                            ? "text-violet-300 font-semibold inline-flex items-center gap-1"
                            : "text-rose-300 font-semibold"
                      }
                    >
                      {isAi && <Bot className="w-3 h-3" />}
                      {isHistory ? `历史返修 #${ann.seq_no}` : isAi ? `AI 批注 #${ann.seq_no}` : `批注 #${ann.seq_no}`}
                    </span>
                    <button
                      onClick={() => setSelectedId(null)}
                      className="p-0.5 hover:bg-white/10 rounded cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="text-white/95 leading-snug break-words select-text">
                    {ann.comment}
                  </div>
                  <div className="flex items-center justify-between gap-1 pt-1 border-t border-white/10">
                    <button
                      onClick={async () => {
                        await onToggleResolved(ann);
                        setSelectedId(null);
                      }}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium cursor-pointer ${
                        ann.resolved
                          ? "bg-white/10 hover:bg-white/20 text-white/80"
                          : "bg-emerald-600 hover:bg-emerald-500 text-white"
                      }`}
                    >
                      <Check className="w-2.5 h-2.5" />
                      {ann.resolved ? "重新打开" : "标记已修"}
                    </button>
                    <button
                      onClick={async () => {
                        await onDelete(ann);
                        setSelectedId(null);
                      }}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                    >
                      <Trash2 className="w-2.5 h-2.5" />
                      删除
                    </button>
                  </div>
                </div>
              )}
            </div>
          </React.Fragment>
        );
      })}

      {/* Inline Draft Comment Popover right beside the new pin/box */}
      {draft && (
        <>
          {draft.kind === "rect" && draft.w > 0.005 && draft.h > 0.005 && (
            <div
              style={{
                left: `${draft.x * 100}%`,
                top: `${draft.y * 100}%`,
                width: `${draft.w * 100}%`,
                height: `${draft.h * 100}%`,
              }}
              className="absolute border-2 border-rose-400 bg-rose-500/20 pointer-events-none"
            />
          )}
          <div
            style={{
              left: `${Math.min(85, Math.max(15, draft.x * 100))}%`,
              top: `${Math.min(85, draft.y * 100)}%`,
              transform: `translate(-50%, 10px) scale(${invScale})`,
              transformOrigin: "top center",
            }}
            onMouseDown={(e) => e.stopPropagation()}
            className="absolute z-40 w-64 rounded-xl bg-[#131722]/98 border border-rose-400/60 shadow-2xl p-2.5 space-y-2 backdrop-blur-md pointer-events-auto"
          >
            <div className="flex items-center justify-between text-[10.5px] text-rose-300 font-medium">
              <span>{draft.kind === "rect" ? "新建区域红框批注" : "新建图钉批注"}</span>
              <button
                onClick={() => setDraft(null)}
                className="p-0.5 rounded hover:bg-white/10 text-white/60 hover:text-white cursor-pointer"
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
              placeholder="输入返修意见（如：圆角描边缺口）"
              className="w-full bg-black/50 border border-white/15 rounded-lg px-2 py-1.5 text-xs text-white placeholder:text-white/45 focus:outline-none focus:border-rose-400"
            />
            <div className="flex justify-end gap-1.5">
              <button
                onClick={() => setDraft(null)}
                className="px-2 py-1 rounded-md bg-white/10 hover:bg-white/15 text-[10.5px] text-white/75 cursor-pointer"
              >
                取消
              </button>
              <button
                onClick={commitDraft}
                disabled={!draftText.trim() || saving}
                className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-40 text-[10.5px] font-medium text-white cursor-pointer"
              >
                {saving ? "保存中..." : "添加批注"}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

interface AnnotationControlBarProps {
  annotateMode: boolean;
  currentAnnotations: AssetAnnotation[];
  historyAnnotations: AssetAnnotation[];
  showHistory: boolean;
  reviewStatus?: ReviewStatus | null;
  onToggleHistory: () => void;
  onToggleResolved: (ann: AssetAnnotation) => void;
  onDelete: (ann: AssetAnnotation) => void;
  onCopyAnnotatedImage: () => void;
  onRejectAsset?: () => void;
}

export const AnnotationControlBar: React.FC<AnnotationControlBarProps> = ({
  annotateMode,
  currentAnnotations,
  historyAnnotations,
  showHistory,
  reviewStatus,
  onToggleHistory,
  onToggleResolved,
  onDelete,
  onCopyAnnotatedImage,
  onRejectAsset,
}) => {
  const unresolvedHistory = historyAnnotations.filter((a) => !a.resolved);
  if (!annotateMode && currentAnnotations.length === 0 && unresolvedHistory.length === 0) {
    return null;
  }

  return (
    <div className="px-3 py-1.5 border-b border-border-subtle bg-rose-500/7 flex flex-wrap items-center gap-2 text-[11px]">
      <span className="inline-flex items-center gap-1 text-rose-300 font-medium shrink-0">
        <MapPin className="w-3 h-3" />
        {annotateMode
          ? "批注模式：单击打图钉 / 拖拽画红框"
          : `画布批注 (${currentAnnotations.length})`}
      </span>

      {/* Quick chips for current annotations */}
      <div className="flex flex-wrap items-center gap-1 flex-1 min-w-0">
        {currentAnnotations.map((a) => {
          const isAi = a.author?.startsWith("agent:");
          return (
          <span
            key={a.id}
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10.5px] max-w-[200px] ${
              a.resolved
                ? "bg-emerald-500/12 border-emerald-500/35 text-emerald-300 line-through opacity-75"
                : isAi
                  ? "bg-violet-500/15 border-violet-400/40 text-violet-200"
                  : "bg-rose-500/15 border-rose-500/35 text-rose-200"
            }`}
            title={`${isAi ? `[${a.author}] ` : ""}${a.comment}`}
          >
            {isAi && <Bot className="w-2.5 h-2.5 text-violet-300 shrink-0" />}
            <button
              onClick={() => onToggleResolved(a)}
              title={a.resolved ? "标记为未修复" : "标记为已修复"}
              className="font-mono font-bold cursor-pointer hover:underline shrink-0"
            >
              #{a.seq_no}
            </button>
            <span className="truncate">{a.comment}</span>
            <button
              onClick={() => onDelete(a)}
              title="删除此批注"
              className="opacity-65 hover:opacity-100 cursor-pointer shrink-0"
            >
              <X className="w-2.5 h-2.5" />
            </button>
          </span>
        );
        })}

        {historyAnnotations.length > 0 && (
          <button
            onClick={onToggleHistory}
            title="切换显示历史版本的返修批注以便逐项核验美术是否修完"
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10.5px] cursor-pointer transition ${
              showHistory
                ? "bg-amber-500/20 border-amber-400/50 text-amber-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            <History className="w-3 h-3" />
            历史返修 ({unresolvedHistory.length} 未结 / {historyAnnotations.length})
          </button>
        )}
      </div>

      {/* Actions: Copy annotated PNG + One-click Reject */}
      <div className="flex items-center gap-1.5 shrink-0 ml-auto">
        {currentAnnotations.length > 0 && (
          <button
            onClick={onCopyAnnotatedImage}
            title="将原图 + 编号红圈/红框 + 修改清单合成为单张返修图并复制到剪贴板，可直接 Ctrl+V 发群"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-600/25 hover:bg-rose-600/35 border border-rose-400/50 text-rose-200 text-[10.5px] font-medium cursor-pointer"
          >
            <Camera className="w-3 h-3" />
            合成返修图
          </button>
        )}
        {onRejectAsset && reviewStatus !== "rejected" && (
          <button
            onClick={onRejectAsset}
            title="将此资源门禁状态标记为「已打回返修」(快捷键 R)"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[10.5px] font-medium cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            打回返修 (R)
          </button>
        )}
      </div>
    </div>
  );
};
