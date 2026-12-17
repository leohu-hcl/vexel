import { useEffect, useId, useState } from "react";
import { AlertTriangle, Loader2, RotateCcw, Type } from "lucide-react";
import { Button, Input, StatusPill } from "@vexel/ui-kit";
import type { ViewerProps } from "@vexel/sdk";

const DEFAULT_SPECIMEN = "敏捷的棕色狐狸跃过懒狗 · Vexel 美术资产工作台 0123456789 !@#$%^&*()";
const RAMP_SIZES = [12, 14, 18, 24, 36, 48];
const GLYPH_SET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 ±×÷≠≤≥—·•「」【】￥$€%";

export function FontViewer({ asset, streamUrl }: ViewerProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const familyName = `VexelPreviewFont_${uid}`;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sampleText, setSampleText] = useState(DEFAULT_SPECIMEN);
  const [fontSize, setFontSize] = useState(36);
  const [tracking, setTracking] = useState(0);
  const [darkPaper, setDarkPaper] = useState(true);

  const fontUrl = streamUrl("raw", asset.assetRef);
  const fileName = asset.assetRef.relPath.split("/").pop() ?? asset.assetRef.relPath;

  useEffect(() => {
    let alive = true;
    let face: FontFace | null = null;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        face = new FontFace(familyName, `url("${fontUrl}")`);
        const loaded = await face.load();
        if (!alive) return;
        document.fonts.add(loaded);
        setLoading(false);
      } catch (err) {
        if (alive) {
          setError(`加载字体文件失败: ${String(err)}`);
          setLoading(false);
        }
      }
    })();

    return () => {
      alive = false;
      if (face) {
        try {
          document.fonts.delete(face);
        } catch {
          // ignore
        }
      }
    };
  }, [familyName, fontUrl]);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-vx-ground overflow-hidden">
      {/* Toolbar */}
      <div className="h-11 px-4 bg-vx-rail border-b border-vx-line-strong flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Type className="w-4 h-4 text-vx-studio shrink-0" />
          <span className="text-[12.5px] font-medium text-vx-ink truncate">{fileName}</span>
          <StatusPill tone={error ? "lint" : loading ? "pending" : "approved"}>
            {error ? "加载失败" : loading ? "加载中" : "FontFace 就绪"}
          </StatusPill>
        </div>

        <div className="flex items-center gap-3 shrink-0 text-[11px] text-vx-ink-soft">
          <label className="inline-flex items-center gap-2">
            <span>字号</span>
            <input
              type="range"
              min={14}
              max={96}
              value={fontSize}
              onChange={(e) => setFontSize(Number(e.target.value))}
              className="w-24 accent-vx-studio"
            />
            <span className="vx-mono text-vx-ink w-10 text-right">{fontSize}px</span>
          </label>

          <label className="inline-flex items-center gap-2">
            <span>字距</span>
            <input
              type="range"
              min={-4}
              max={16}
              step={0.5}
              value={tracking}
              onChange={(e) => setTracking(Number(e.target.value))}
              className="w-20 accent-vx-studio"
            />
            <span className="vx-mono text-vx-ink w-10 text-right">{tracking}px</span>
          </label>

          <Button size="sm" variant="secondary" onClick={() => setDarkPaper((v) => !v)}>
            {darkPaper ? "切浅色底" : "切深色底"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<RotateCcw className="w-3.5 h-3.5" />}
            onClick={() => {
              setSampleText(DEFAULT_SPECIMEN);
              setFontSize(36);
              setTracking(0);
            }}
          >
            重置
          </Button>
        </div>
      </div>

      {/* Specimen Stage */}
      <div className="flex-1 overflow-y-auto p-6 flex flex-col gap-5">
        <div className="max-w-4xl w-full mx-auto flex flex-col gap-4">
          <Input
            value={sampleText}
            onChange={(e) => setSampleText(e.target.value)}
            placeholder="输入任意中英文或数字实时试排..."
            className="h-9 text-[12.5px]"
          />

          {loading ? (
            <div className="h-44 rounded-[8px] border border-vx-line bg-vx-surface flex items-center justify-center gap-2 text-[12px] text-vx-ink-soft">
              <Loader2 className="w-4 h-4 animate-spin text-vx-studio" />
              <span>正在通过 FontFace 加载字形...</span>
            </div>
          ) : error ? (
            <div className="h-44 rounded-[8px] border border-vx-danger/40 bg-vx-danger/10 flex flex-col items-center justify-center gap-2 p-4 text-center">
              <AlertTriangle className="w-5 h-5 text-vx-danger" />
              <div className="text-[12px] text-vx-ink">{error}</div>
            </div>
          ) : (
            <>
              {/* Hero Live Specimen */}
              <div
                className={`rounded-[8px] border p-6 transition-colors select-text ${
                  darkPaper
                    ? "border-vx-line-strong bg-vx-surface text-vx-ink"
                    : "border-black/15 bg-[#f4f5f7] text-[#111318]"
                }`}
              >
                <div
                  style={{
                    fontFamily: `"${familyName}", sans-serif`,
                    fontSize: `${fontSize}px`,
                    letterSpacing: `${tracking}px`,
                    lineHeight: 1.35,
                  }}
                  className="break-words"
                >
                  {sampleText || DEFAULT_SPECIMEN}
                </div>
              </div>

              {/* Multi-size Waterfall Ramp */}
              <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
                <div className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-vx-ink-muted">
                  Size Waterfall
                </div>
                {RAMP_SIZES.map((sz) => (
                  <div
                    key={sz}
                    className="flex items-baseline gap-4 border-b border-vx-line/60 pb-2 last:border-b-0 last:pb-0"
                  >
                    <span className="vx-mono text-[10.5px] text-vx-ink-muted w-10 shrink-0">
                      {sz}px
                    </span>
                    <div
                      style={{
                        fontFamily: `"${familyName}", sans-serif`,
                        fontSize: `${sz}px`,
                        letterSpacing: `${tracking}px`,
                      }}
                      className="text-vx-ink truncate flex-1 select-text"
                    >
                      {sampleText || DEFAULT_SPECIMEN}
                    </div>
                  </div>
                ))}
              </div>

              {/* Character Matrix */}
              <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-2">
                <div className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-vx-ink-muted">
                  Character Set Preview
                </div>
                <div
                  style={{
                    fontFamily: `"${familyName}", sans-serif`,
                    fontSize: "20px",
                    lineHeight: 1.7,
                  }}
                  className="text-vx-ink-soft tracking-wide break-words select-text"
                >
                  {GLYPH_SET}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
