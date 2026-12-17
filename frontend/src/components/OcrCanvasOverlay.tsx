import React, { useMemo, useState } from "react";
import {
  Copy,
  Eye,
  EyeOff,
  List,
  Loader2,
  RefreshCw,
  RotateCcw,
  ScanText,
  X,
} from "lucide-react";
import type { OcrImageResult, OcrTextLine } from "../types";
import {
  type OcrOverlayPlacement,
  useOcrStore,
} from "../store/useOcrStore";

interface OcrCanvasOverlayProps {
  result: OcrImageResult | null;
  loading?: boolean;
  visible: boolean;
  zoom: number;
  fitScale?: number;
  onCopyLine?: (text: string) => void;
}

/**
 * Non-destructive offset OCR text comparison overlay rendered inside `SliceCanvasBox`.
 * - Draws thin transparent anchor frames on the exact original text regions (never obscuring original glyphs)
 * - Places recognized text chips with configurable offset (below / above / right / shifted) & opacity
 *   so reviewers can visually compare original artwork text vs. PP-OCRv5 output side-by-side.
 */
export const OcrCanvasOverlay: React.FC<OcrCanvasOverlayProps> = ({
  result,
  loading = false,
  visible,
  zoom,
  fitScale = 1,
  onCopyLine,
}) => {
  const { prefs, activeLineIndex, setActiveLineIndex } = useOcrStore();

  if (!visible) return null;

  const invScale = 1 / Math.max(0.12, zoom);
  const effectivePixelScale = Math.max(0.05, zoom * fitScale);

  if (loading && !result) {
    return (
      <div className="absolute inset-0 z-30 pointer-events-none flex items-center justify-center bg-black/25 backdrop-blur-[1px]">
        <div
          style={{ transform: `scale(${invScale})`, transformOrigin: "center" }}
          className="px-3.5 py-2 rounded-xl bg-slate-950/90 border border-emerald-400/50 text-emerald-200 text-xs font-medium shadow-2xl flex items-center gap-2 whitespace-nowrap"
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
          正在运行 PP-OCRv5 原图识别...
        </div>
      </div>
    );
  }

  if (!result || result.lines.length === 0) return null;

  const imgH = Math.max(1, result.image_height);

  return (
    <div className="absolute inset-0 z-30 pointer-events-none select-none">
      {/* Subtle top-left loading pill when refreshing an existing cached result */}
      {loading && (
        <div
          style={{ transform: `scale(${invScale})`, transformOrigin: "top left" }}
          className="absolute top-2 left-2 z-50 px-2.5 py-1 rounded-lg bg-slate-950/90 border border-emerald-400/50 text-emerald-300 text-[10.5px] font-medium flex items-center gap-1.5 shadow-lg whitespace-nowrap"
        >
          <Loader2 className="w-3 h-3 animate-spin" />
          重新识别中...
        </div>
      )}

      {result.lines.map((line: OcrTextLine, idx: number) => {
        const isActive = activeLineIndex === idx;
        const leftPct = line.x * 100;
        const topPct = line.y * 100;
        const widthPct = Math.max(0.2, line.w * 100);
        const heightPct = Math.max(0.2, line.h * 100);

        // Adapt screen font size gently to the box height in current viewport pixels
        const boxScreenH = line.h * imgH * effectivePixelScale;
        const baseFontPx = Math.max(9, Math.min(15, boxScreenH * 0.72));
        const fontPx = Number((baseFontPx * prefs.fontScale).toFixed(1));

        // Offset positioning (in canvas-space px scaled by invScale so screen px remain stable)
        const dx = prefs.offsetX * invScale;
        const dy = prefs.offsetY * invScale;

        let labelPosStyle: React.CSSProperties;
        let transformOrigin = "top left";
        if (prefs.placement === "above") {
          transformOrigin = "bottom left";
          labelPosStyle = {
            left: `${leftPct}%`,
            bottom: `${Math.max(0, 100 - topPct)}%`,
            transform: `translate(${dx}px, ${-dy}px) scale(${invScale})`,
            transformOrigin,
          };
        } else if (prefs.placement === "right") {
          transformOrigin = "top left";
          labelPosStyle = {
            left: `${Math.min(100, leftPct + widthPct)}%`,
            top: `${topPct}%`,
            transform: `translate(${(prefs.offsetX + 4) * invScale}px, ${dy}px) scale(${invScale})`,
            transformOrigin,
          };
        } else if (prefs.placement === "inline") {
          transformOrigin = "top left";
          labelPosStyle = {
            left: `${leftPct}%`,
            top: `${topPct}%`,
            transform: `translate(${dx}px, ${dy}px) scale(${invScale})`,
            transformOrigin,
          };
        } else {
          // Default: "below" — sits neatly beneath the original text box so original artwork stays clear
          transformOrigin = "top left";
          labelPosStyle = {
            left: `${leftPct}%`,
            top: `${topPct + heightPct}%`,
            transform: `translate(${dx}px, ${dy}px) scale(${invScale})`,
            transformOrigin,
          };
        }

        const confPct = Math.round(line.confidence * 100);
        const lowConf = line.confidence < 0.8;

        const handleCopy = (e: React.MouseEvent) => {
          e.stopPropagation();
          navigator.clipboard.writeText(line.text);
          onCopyLine?.(line.text);
        };

        return (
          <React.Fragment key={`${idx}-${line.px_box.join(",")}`}>
            {/* 1. Thin transparent anchor box over original text position (never obscures pixels) */}
            {prefs.showBoxes && (
              <div
                onMouseEnter={() => setActiveLineIndex(idx)}
                onMouseLeave={() =>
                  setActiveLineIndex(activeLineIndex === idx ? null : activeLineIndex)
                }
                onMouseDown={(e) => {
                  if (e.button === 0) e.stopPropagation();
                }}
                onClick={handleCopy}
                onDoubleClick={(e) => e.stopPropagation()}
                title={`#${idx + 1} (${confPct}%) ${line.text}\n像素框 [${line.px_box.join(", ")}] · 点击复制此行文字`}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
                  width: `${widthPct}%`,
                  height: `${heightPct}%`,
                  borderWidth: `${Math.max(0.8, 1.25 * invScale)}px`,
                  opacity: isActive ? 1 : Math.max(0.45, prefs.opacity * 0.9),
                }}
                className={`absolute pointer-events-auto cursor-pointer rounded-[1px] transition-colors ${
                  isActive
                    ? "z-40 border-sky-300 bg-sky-400/18 shadow-[0_0_0_1px_rgba(0,0,0,0.65)]"
                    : lowConf
                      ? "z-20 border-dashed border-amber-400/80 bg-amber-400/5 hover:border-sky-300"
                      : "z-20 border-dashed border-emerald-400/75 bg-emerald-400/5 hover:border-sky-300"
                }`}
              />
            )}

            {/* 2. Offset comparison text label */}
            {prefs.showLabels && (
              <div
                onMouseEnter={() => setActiveLineIndex(idx)}
                onMouseLeave={() =>
                  setActiveLineIndex(activeLineIndex === idx ? null : activeLineIndex)
                }
                onMouseDown={(e) => {
                  if (e.button === 0) e.stopPropagation();
                }}
                onClick={handleCopy}
                onDoubleClick={(e) => e.stopPropagation()}
                title={`点击复制：${line.text}（置信度 ${confPct}%）`}
                style={{
                  ...labelPosStyle,
                  opacity: isActive ? 1 : prefs.opacity,
                  fontSize: `${fontPx}px`,
                  lineHeight: 1.25,
                }}
                className={`absolute pointer-events-auto cursor-pointer px-1.5 py-0.5 rounded border whitespace-nowrap font-sans tracking-tight shadow-[0_2px_8px_rgba(0,0,0,0.65)] transition-colors ${
                  isActive
                    ? "z-50 bg-sky-950/95 border-sky-300 text-white ring-1 ring-sky-400/60"
                    : lowConf
                      ? "z-30 bg-[#1a150b]/88 border-amber-400/65 text-amber-100 hover:bg-sky-950/95 hover:border-sky-300"
                      : "z-30 bg-[#071318]/86 border-emerald-400/60 text-emerald-100 hover:bg-sky-950/95 hover:border-sky-300"
                }`}
              >
                <span className="inline-flex items-center gap-1">
                  <span>{line.text}</span>
                  {isActive && (
                    <span className="text-[9px] font-mono text-sky-300/90 ml-0.5">
                      {confPct}%
                    </span>
                  )}
                </span>
              </div>
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
};

interface OcrOverlayControlBarProps {
  result: OcrImageResult | null;
  loading: boolean;
  compact?: boolean;
  onRefresh: () => void;
  onClose: () => void;
  onCopyAll: (text: string) => void;
  onCopyLine?: (text: string) => void;
}

const PLACEMENT_OPTIONS: [OcrOverlayPlacement, string, string][] = [
  ["below", "下方偏移", "文字显示在原框正下方，避免遮挡原图"],
  ["above", "上方偏移", "文字显示在原框正上方"],
  ["right", "右侧偏移", "文字显示在原框右侧"],
  ["inline", "自由叠放", "从原框左上角出发，配合 X/Y 滑块自由偏移"],
];

/**
 * Compact control strip rendered above the image stage while OCR overlay is active.
 * Lets users switch offset direction, fine-tune ΔX/ΔY, opacity, font size, toggle boxes/labels,
 * inspect the full searchable text drawer, or copy all recognized lines.
 */
export const OcrOverlayControlBar: React.FC<OcrOverlayControlBarProps> = ({
  result,
  loading,
  compact = false,
  onRefresh,
  onClose,
  onCopyAll,
  onCopyLine,
}) => {
  const { prefs, updatePrefs, resetOffset, activeLineIndex, setActiveLineIndex } = useOcrStore();
  const [listOpen, setListOpen] = useState(false);
  const [filter, setFilter] = useState("");

  const filteredLines = useMemo(() => {
    if (!result) return [];
    const q = filter.trim().toLowerCase();
    return result.lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => !q || line.text.toLowerCase().includes(q));
  }, [result, filter]);

  const handleSelectPlacement = (placement: OcrOverlayPlacement) => {
    const preset: Record<OcrOverlayPlacement, { offsetX: number; offsetY: number }> = {
      below: { offsetX: 0, offsetY: 4 },
      above: { offsetX: 0, offsetY: 4 },
      right: { offsetX: 6, offsetY: 0 },
      inline: { offsetX: 10, offsetY: 12 },
    };
    updatePrefs({ placement, ...preset[placement] });
  };

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="shrink-0 border-b border-emerald-500/30 bg-emerald-950/35 text-[10.5px] text-text-secondary"
    >
      <div className="px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5">
        {/* Left: Status + Placement selector */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 font-semibold text-emerald-300">
            {loading ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <ScanText className="w-3 h-3" />
            )}
            OCR 对比
            {result && (
              <span className="font-mono font-normal text-emerald-200/85">
                ({result.lines.length}行{result.from_cache ? "·缓存" : ""})
              </span>
            )}
          </span>

          <div className="inline-flex items-center rounded-md border border-emerald-500/30 bg-black/30 p-0.5">
            {PLACEMENT_OPTIONS.map(([id, label, tip]) => (
              <button
                key={id}
                type="button"
                title={tip}
                onClick={() => handleSelectPlacement(id)}
                className={`px-1.5 py-0.5 rounded text-[10px] cursor-pointer transition ${
                  prefs.placement === id
                    ? "bg-emerald-500/30 text-emerald-100 font-medium"
                    : "text-text-muted hover:text-text-primary"
                }`}
              >
                {compact ? label.replace("偏移", "").replace("叠放", "") : label}
              </button>
            ))}
          </div>

          {/* Offset X / Y sliders */}
          <label
            className="inline-flex items-center gap-1 font-mono text-[10px] text-text-muted"
            title="水平偏移像素（正值向右，负值向左）"
          >
            <span>X</span>
            <input
              type="range"
              min={-80}
              max={80}
              step={2}
              value={prefs.offsetX}
              onChange={(e) => updatePrefs({ offsetX: Number(e.target.value) })}
              className="w-14 accent-emerald-400 cursor-pointer"
            />
            <span className="w-6 text-right text-text-secondary">
              {prefs.offsetX >= 0 ? `+${prefs.offsetX}` : prefs.offsetX}
            </span>
          </label>

          <label
            className="inline-flex items-center gap-1 font-mono text-[10px] text-text-muted"
            title="垂直偏移像素"
          >
            <span>Y</span>
            <input
              type="range"
              min={-80}
              max={80}
              step={2}
              value={prefs.offsetY}
              onChange={(e) => updatePrefs({ offsetY: Number(e.target.value) })}
              className="w-14 accent-emerald-400 cursor-pointer"
            />
            <span className="w-6 text-right text-text-secondary">
              {prefs.offsetY >= 0 ? `+${prefs.offsetY}` : prefs.offsetY}
            </span>
          </label>

          {/* Opacity slider */}
          <label
            className="inline-flex items-center gap-1 font-mono text-[10px] text-text-muted"
            title="叠层不透明度"
          >
            <span>透</span>
            <input
              type="range"
              min={25}
              max={100}
              step={5}
              value={Math.round(prefs.opacity * 100)}
              onChange={(e) => updatePrefs({ opacity: Number(e.target.value) / 100 })}
              className="w-12 accent-emerald-400 cursor-pointer"
            />
            <span className="w-7 text-right text-text-secondary">
              {Math.round(prefs.opacity * 100)}%
            </span>
          </label>
        </div>

        {/* Right: Quick toggles & actions */}
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => updatePrefs({ fontScale: Math.max(0.75, Number((prefs.fontScale - 0.1).toFixed(2))) })}
            title="缩小叠层字号"
            className="px-1.5 py-0.5 rounded bg-bg-elevated/80 hover:bg-bg-hover border border-border-subtle font-mono text-[10px] cursor-pointer"
          >
            A-
          </button>
          <button
            type="button"
            onClick={() => updatePrefs({ fontScale: Math.min(1.7, Number((prefs.fontScale + 0.1).toFixed(2))) })}
            title="放大叠层字号"
            className="px-1.5 py-0.5 rounded bg-bg-elevated/80 hover:bg-bg-hover border border-border-subtle font-mono text-[10px] cursor-pointer"
          >
            A+
          </button>

          <button
            type="button"
            onClick={() => updatePrefs({ showBoxes: !prefs.showBoxes })}
            title="显示/隐藏原图定位框"
            className={`px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
              prefs.showBoxes
                ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
                : "bg-bg-elevated/60 border-border-subtle text-text-muted"
            }`}
          >
            框
          </button>
          <button
            type="button"
            onClick={() => updatePrefs({ showLabels: !prefs.showLabels })}
            title="显示/隐藏识别文字浮层"
            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
              prefs.showLabels
                ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
                : "bg-bg-elevated/60 border-border-subtle text-text-muted"
            }`}
          >
            {prefs.showLabels ? <Eye className="w-2.5 h-2.5" /> : <EyeOff className="w-2.5 h-2.5" />}
            字
          </button>

          <button
            type="button"
            onClick={resetOffset}
            title="重置偏移、透明度与字号"
            className="p-1 rounded bg-bg-elevated/70 hover:bg-bg-hover border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
          </button>

          {result && result.lines.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setListOpen((v) => !v)}
                title="展开/收起识别文本列表（悬停可联动高亮图上对应位置）"
                className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
                  listOpen
                    ? "bg-sky-500/25 border-sky-400/55 text-sky-200"
                    : "bg-bg-elevated/70 border-border-subtle text-text-secondary hover:text-text-primary"
                }`}
              >
                <List className="w-3 h-3" />
                清单
              </button>
              <button
                type="button"
                onClick={() => onCopyAll(result.lines.map((l) => l.text).join("\n"))}
                title="复制全部识别文字"
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-bg-elevated/70 hover:bg-bg-hover border border-border-subtle text-[10px] text-text-secondary hover:text-text-primary cursor-pointer"
              >
                <Copy className="w-3 h-3" />
                {!compact && "复制"}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            title="忽略缓存强制重新识别（使用当前设置中的 Mobile/Server 引擎）"
            className="p-1 rounded bg-bg-elevated/70 hover:bg-bg-hover border border-border-subtle text-text-muted hover:text-emerald-300 cursor-pointer disabled:opacity-40"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          </button>

          <button
            type="button"
            onClick={onClose}
            title="隐藏 OCR 对比叠层"
            className="p-1 rounded bg-bg-elevated/70 hover:bg-rose-500/25 border border-border-subtle text-text-muted hover:text-rose-300 cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>

      {/* Optional collapsible text list synchronized with canvas highlights */}
      {listOpen && result && (
        <div className="px-2.5 pb-2 pt-1 border-t border-emerald-500/20 space-y-1.5 bg-black/25">
          <div className="flex items-center gap-2">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="搜索识别文字（悬停条目联动高亮画布对应框，点击复制）..."
              className="flex-1 bg-bg-surface/90 border border-border-subtle rounded px-2 py-1 text-[10.5px] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-emerald-400"
            />
            <span className="text-[10px] font-mono text-text-muted shrink-0">
              {filteredLines.length}/{result.lines.length}
            </span>
          </div>
          <div className="max-h-36 overflow-y-auto grid grid-cols-1 gap-0.5 pr-1">
            {filteredLines.map(({ line, index }) => {
              const active = activeLineIndex === index;
              return (
                <button
                  key={index}
                  type="button"
                  onMouseEnter={() => setActiveLineIndex(index)}
                  onMouseLeave={() =>
                    setActiveLineIndex(activeLineIndex === index ? null : activeLineIndex)
                  }
                  onClick={() => {
                    navigator.clipboard.writeText(line.text);
                    onCopyLine?.(line.text);
                  }}
                  className={`w-full text-left px-2 py-0.5 rounded flex items-center gap-2 font-mono text-[10.5px] cursor-pointer transition ${
                    active
                      ? "bg-sky-500/25 text-white"
                      : "hover:bg-white/8 text-slate-200"
                  }`}
                >
                  <span className="text-slate-500 w-5 text-right shrink-0">{index + 1}.</span>
                  <span className="truncate flex-1">{line.text}</span>
                  <span className="text-[9.5px] text-emerald-300/75 shrink-0">
                    {Math.round(line.confidence * 100)}%
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
