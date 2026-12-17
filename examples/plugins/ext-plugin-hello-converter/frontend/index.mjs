const { react: React, uiKit } = window.__VEXEL_SHARED__;
const { createElement: h, useCallback, useEffect, useState } = React;
const { Button, Input, InspectorSection, NumericField, StatusPill } = uiKit;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "tga", "gif"]);

function extOf(relPath) {
  const idx = relPath.lastIndexOf(".");
  return idx >= 0 ? relPath.slice(idx + 1).toLowerCase() : "";
}

function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function makeConverterView(ctx) {
  return function HelloConverterView({ workspace }) {
    const [images, setImages] = useState([]);
    const [selected, setSelected] = useState(new Set());
    const [format, setFormat] = useState("webp");
    const [maxEdge, setMaxEdge] = useState(0);
    const [outSubdir, setOutSubdir] = useState("_converted");
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState(null);

    const scanWorkspace = useCallback(async () => {
      if (!workspace) {
        setImages([]);
        return;
      }
      try {
        const res = await ctx.host.call("local", "scan", { workspaceId: workspace.id });
        const list = (res.entries || []).filter((e) => IMAGE_EXTS.has(extOf(e.assetRef.relPath)));
        setImages(list);
        setSelected(new Set(list.slice(0, 20).map((e) => e.assetRef.relPath)));
      } catch (err) {
        ctx.host.toast("error", `扫描工作区失败: ${String(err)}`);
      }
    }, [workspace?.id]);

    useEffect(() => {
      void scanWorkspace();
    }, [scanWorkspace]);

    const runConvert = async () => {
      if (!workspace || selected.size === 0) return;
      setBusy(true);
      try {
        const res = await ctx.host.call("image", "convert", {
          workspaceId: workspace.id,
          relPaths: Array.from(selected),
          format,
          maxEdge: maxEdge > 0 ? maxEdge : undefined,
          outSubdir,
        });
        setResult(res);
        ctx.host.toast(
          res.failed > 0 ? "info" : "success",
          `已转换 ${res.converted}/${res.total} 张图片 → ${res.outDir}`,
        );
      } catch (err) {
        ctx.host.toast("error", `转换失败: ${String(err)}`);
      } finally {
        setBusy(false);
      }
    };

    if (!workspace) {
      return h(
        "div",
        { className: "flex-1 flex items-center justify-center text-[12.5px] text-vx-ink-muted bg-vx-ground/90" },
        "请先打开一个本地工作区，再使用外部 Tier 1 插件进行批量 WebP/PNG/JPEG 转换。",
      );
    }

    const savedPct =
      result && result.totalInputBytes > 0
        ? (((result.totalInputBytes - result.totalOutputBytes) / result.totalInputBytes) * 100).toFixed(1)
        : null;

    return h(
      "div",
      { className: "flex-1 min-h-0 flex flex-col bg-vx-ground/92" },
      h(
        "div",
        { className: "h-10 px-4 border-b border-vx-line bg-vx-rail flex items-center justify-between gap-2 shrink-0" },
        h(
          "div",
          { className: "flex items-center gap-2" },
          h("span", { className: "text-[12.5px] font-semibold text-vx-ink" }, `${workspace.name} · 批量格式转换`),
          h(StatusPill, { tone: "approved" }, "Tier 1 External .vpkg"),
        ),
        h(
          "div",
          { className: "flex items-center gap-2" },
          h(Button, { size: "sm", variant: "secondary", onClick: () => void scanWorkspace() }, "重新扫描"),
          h(
            Button,
            { size: "sm", variant: "primary", disabled: busy || selected.size === 0, onClick: () => void runConvert() },
            busy ? "转换中…" : `批量转换已选 (${selected.size})`,
          ),
        ),
      ),
      h(
        "div",
        { className: "p-4 flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto" },
        h(
          "div",
          { className: "rounded-[8px] border border-vx-line bg-vx-rail p-3.5 flex flex-wrap items-end gap-3" },
          h(
            "label",
            { className: "flex flex-col gap-1" },
            h("span", { className: "text-[11px] text-vx-ink-muted" }, "目标格式"),
            h(
              "select",
              {
                value: format,
                onChange: (e) => setFormat(e.target.value),
                className: "h-7 rounded-[6px] border border-vx-line bg-vx-surface px-2 text-[12px] text-vx-ink",
              },
              h("option", { value: "webp" }, "WebP"),
              h("option", { value: "png" }, "PNG"),
              h("option", { value: "jpeg" }, "JPEG"),
            ),
          ),
          h(
            "div",
            { className: "w-[160px]" },
            h("div", { className: "text-[11px] text-vx-ink-muted mb-1" }, "最大边长限制 (0=原尺寸)"),
            h(NumericField, {
              prefix: "MAX",
              value: maxEdge,
              min: 0,
              max: 4096,
              step: 128,
              onChange: (v) => setMaxEdge(Math.max(0, Number(v) || 0)),
            }),
          ),
          h(
            "label",
            { className: "flex flex-col gap-1 flex-1 min-w-[180px]" },
            h("span", { className: "text-[11px] text-vx-ink-muted" }, "输出子目录（工作区内）"),
            h(Input, {
              value: outSubdir,
              onChange: (e) => setOutSubdir(e.target.value),
              className: "vx-mono",
            }),
          ),
          h(
            Button,
            {
              size: "sm",
              variant: "ghost",
              onClick: () =>
                setSelected(
                  selected.size === images.length
                    ? new Set()
                    : new Set(images.map((e) => e.assetRef.relPath)),
                ),
            },
            selected.size === images.length ? "取消全选" : `全选 (${images.length})`,
          ),
        ),
        result &&
          h(
            "div",
            { className: "rounded-[8px] border border-vx-ok/35 bg-vx-ok/5 p-3 text-[12px] vx-mono flex flex-wrap items-center justify-between gap-2" },
            h(
              "span",
              { className: "text-vx-ink" },
              `完成 ${result.converted}/${result.total} · 原体积 ${formatBytes(result.totalInputBytes)} → 新体积 ${formatBytes(result.totalOutputBytes)}${savedPct !== null ? `（节省 ${savedPct}%）` : ""}`,
            ),
            h("span", { className: "text-vx-ink-muted text-[11px]" }, result.outDir),
          ),
        h(
          "div",
          { className: "rounded-[8px] border border-vx-line bg-vx-rail divide-y divide-vx-line overflow-hidden" },
          images.length === 0
            ? h("div", { className: "p-6 text-center text-[12px] text-vx-ink-muted" }, "工作区暂无可转换的位图资产")
            : images.slice(0, 200).map((entry) => {
                const rel = entry.assetRef.relPath;
                const checked = selected.has(rel);
                return h(
                  "label",
                  {
                    key: rel,
                    className: "px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/[0.03] cursor-pointer",
                  },
                  h(
                    "div",
                    { className: "flex items-center gap-2 min-w-0" },
                    h("input", {
                      type: "checkbox",
                      checked,
                      onChange: () => {
                        const next = new Set(selected);
                        if (checked) next.delete(rel);
                        else next.add(rel);
                        setSelected(next);
                      },
                      className: "accent-vx-studio",
                    }),
                    h("span", { className: "vx-mono text-[12px] text-vx-ink truncate" }, rel),
                  ),
                  h(
                    "span",
                    { className: "vx-mono text-[11px] text-vx-ink-muted shrink-0" },
                    `${entry.width && entry.height ? `${entry.width}×${entry.height} · ` : ""}${formatBytes(entry.sizeBytes)}`,
                  ),
                );
              }),
        ),
      ),
    );
  };
}

function makeQuickInspector(ctx) {
  return function QuickConvertInspector({ workspace, asset }) {
    const [busy, setBusy] = useState(false);
    if (!workspace || !asset || !IMAGE_EXTS.has(extOf(asset.assetRef.relPath))) return null;

    const convertOne = async () => {
      setBusy(true);
      try {
        const res = await ctx.host.call("image", "convert", {
          workspaceId: workspace.id,
          relPaths: [asset.assetRef.relPath],
          format: "webp",
          outSubdir: "_converted",
        });
        ctx.host.toast("success", `已导出 WebP → ${res.items?.[0]?.outPath ?? res.outDir}`);
      } catch (err) {
        ctx.host.toast("error", `快捷转 WebP 失败: ${String(err)}`);
      } finally {
        setBusy(false);
      }
    };

    return h(
      InspectorSection,
      { title: "外部插件 · 快捷转 WebP", right: h(StatusPill, { tone: "approved" }, ".vpkg") },
      h(
        Button,
        { size: "sm", variant: "secondary", disabled: busy, onClick: () => void convertOne() },
        busy ? "转换中…" : "一键转为 WebP (_converted)",
      ),
    );
  };
}

export default {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "ext-hello-converter",
      title: "格式转换 (.vpkg)",
      icon: h("span", { className: "vx-mono text-[10px] font-bold" }, "WP"),
      order: 60,
      renderView: makeConverterView(ctx),
    });

    ctx.registerInspectorPanel({
      id: "ext-hello-converter.quick",
      title: "快捷转 WebP",
      order: 40,
      when: (asset, workspace) => Boolean(asset && workspace && IMAGE_EXTS.has(extOf(asset.assetRef.relPath))),
      Component: makeQuickInspector(ctx),
    });

    ctx.registerCommand({
      id: "ext.hello-converter.open",
      title: "打开外部插件：批量图像格式转换 (.vpkg)",
      category: "External Plugin",
      run: () => ctx.host.focusView("ext-hello-converter"),
    });
  },
};
