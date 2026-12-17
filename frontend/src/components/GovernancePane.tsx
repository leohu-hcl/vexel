import React, { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight,
  Copy,
  Cpu,
  FolderKanban,
  HardDrive,
  Loader2,
  RefreshCw,
  ScanSearch,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { api, formatBytes, formatRevSeq, thumbUrl } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { GovernanceReport } from "../types";

export const GovernancePane: React.FC = () => {
  const {
    projects,
    activeProjectId,
    browserRevSelector,
    revisions,
    locateInAssetBrowser,
    refreshActiveProject,
    showToast,
  } = useVaultStore();
  const activeProjectUpdatedAt =
    projects.find((p) => p.id === activeProjectId)?.updated_at ?? 0;

  const [report, setReport] = useState<GovernanceReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [minSimPct, setMinSimPct] = useState<number>(92);
  const [sliderDraft, setSliderDraft] = useState<number>(92);
  const [crossDirOnly, setCrossDirOnly] = useState<boolean>(false);
  const [excludeSkipLint, setExcludeSkipLint] = useState<boolean>(true);
  const [section, setSection] = useState<"budget" | "exact" | "similar">("budget");

  const loadReport = useCallback(async () => {
    if (!activeProjectId || revisions.length === 0) {
      setReport(null);
      return;
    }
    setLoading(true);
    try {
      const res = await api.getGovernanceReport(
        activeProjectId,
        browserRevSelector || "latest",
        {
          minSimilarityPct: minSimPct,
          crossDirOnly,
          excludeSkipLint,
        },
      );
      setReport(res);
    } catch (e) {
      showToast("error", `加载资产治理报告失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  }, [
    activeProjectId,
    activeProjectUpdatedAt,
    browserRevSelector,
    revisions.length,
    minSimPct,
    crossDirOnly,
    excludeSkipLint,
    showToast,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setMinSimPct(sliderDraft);
    }, 160);
    return () => window.clearTimeout(timer);
  }, [sliderDraft]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  const handleBackfill = async () => {
    if (!activeProjectId) return;
    setBackfilling(true);
    try {
      const bf = await api.backfillVisualFeatures(
        activeProjectId,
        browserRevSelector || "latest",
      );
      showToast(
        "success",
        `视觉索引补算完成：新增 ${bf.updated} 张，跳过 ${bf.skipped} 张${
          bf.failed > 0 ? `，失败 ${bf.failed} 张` : ""
        }`,
      );
      await refreshActiveProject();
      await loadReport();
    } catch (e) {
      showToast("error", `补算视觉索引失败: ${String(e)}`);
    } finally {
      setBackfilling(false);
    }
  };

  if (!activeProjectId || revisions.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-text-muted">
        暂无快照数据，请先扫描并入库一次 NAS 资源。
      </div>
    );
  }

  const maxDirVram = Math.max(
    1,
    ...(report?.directory_budgets.map((d) => d.vram_rgba32_bytes) ?? [1]),
  );
  const maxTrendBytes = Math.max(
    1,
    ...(report?.revision_trend.map((t) => t.total_bytes) ?? [1]),
  );

  return (
    <div className="flex-1 min-w-0 flex flex-col bg-bg-base/40 overflow-hidden">
      {/* Top Toolbar */}
      <div className="px-5 py-3 border-b border-border-subtle bg-bg-surface flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
            <Cpu className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-text-primary">
              全库资产治理与显存预算看板
            </h2>
            <p className="text-[11px] text-text-muted">
              {report
                ? `快照 ${formatRevSeq(report.revision_seq)}${
                    report.compare_seq ? `（体积增量对比 ${formatRevSeq(report.compare_seq)}）` : ""
                  } · 视觉索引覆盖 ${report.indexed_visual_images}/${report.total_images} 张图片`
                : "正在计算重复资源、dHash 视觉相似度与显存预算..."}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          {report && report.unindexed_visual_images > 0 && (
            <button
              onClick={handleBackfill}
              disabled={backfilling}
              title="为升级前入库的老图片增量计算 dHash 感知哈希与主色调索引"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-xs font-medium cursor-pointer"
            >
              {backfilling ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              补算老图视觉索引 ({report.unindexed_visual_images})
            </button>
          )}
          <button
            onClick={loadReport}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary hover:text-text-primary cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            刷新
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {loading && !report ? (
          <div className="py-16 flex items-center justify-center gap-2 text-xs text-text-muted">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
            正在分析全库资产...
          </div>
        ) : report ? (
          <>
            {/* KPI Summary Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
              <div className="p-4 rounded-xl bg-bg-surface border border-border-subtle space-y-1">
                <div className="flex items-center justify-between text-[11px] text-text-muted">
                  <span>磁盘总体积</span>
                  <HardDrive className="w-3.5 h-3.5 text-sky-400" />
                </div>
                <div className="text-lg font-mono font-bold text-text-primary">
                  {formatBytes(report.total_disk_bytes)}
                </div>
                <div className="text-[11px] text-text-muted">
                  共 {report.total_files} 个文件 · {report.total_images} 张贴图
                </div>
              </div>

              <div className="p-4 rounded-xl bg-bg-surface border border-border-subtle space-y-1">
                <div className="flex items-center justify-between text-[11px] text-text-muted">
                  <span>估算显存 (RGBA32)</span>
                  <Cpu className="w-3.5 h-3.5 text-rose-400" />
                </div>
                <div className="text-lg font-mono font-bold text-text-primary">
                  {formatBytes(report.total_vram_rgba32_bytes)}
                </div>
                <div className="text-[11px] text-emerald-300 font-mono">
                  ASTC 4×4: {formatBytes(report.total_vram_astc_4x4_bytes)} · 6×6:{" "}
                  {formatBytes(report.total_vram_astc_6x6_bytes)}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-bg-surface border border-border-subtle space-y-1">
                <div className="flex items-center justify-between text-[11px] text-text-muted">
                  <span>精确重复资产</span>
                  <Copy className="w-3.5 h-3.5 text-amber-400" />
                </div>
                <div className="text-lg font-mono font-bold text-amber-300">
                  {report.exact_duplicate_groups.length} 组
                </div>
                <div className="text-[11px] text-text-muted">
                  冗余占用约 {formatBytes(report.exact_duplicate_wasted_bytes)}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-bg-surface border border-border-subtle space-y-1">
                <div className="flex items-center justify-between text-[11px] text-text-muted">
                  <span>视觉相似图群 (RGBA 精筛)</span>
                  <ScanSearch className="w-3.5 h-3.5 text-violet-400" />
                </div>
                <div className="text-lg font-mono font-bold text-violet-300">
                  {report.similar_groups.length} 组
                </div>
                <div className="text-[11px] text-text-muted">
                  相似度 ≥ {minSimPct}%{crossDirOnly ? " · 仅跨目录" : ""}
                </div>
              </div>
            </div>

            {/* Sub-section Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-2">
              <div className="flex items-center gap-1.5 text-xs">
                {(
                  [
                    ["budget", `目录体积与显存预算 (${report.directory_budgets.length})`, FolderKanban],
                    ["exact", `精确重复雷达 (${report.exact_duplicate_groups.length})`, Copy],
                    ["similar", `视觉相似雷达 (${report.similar_groups.length})`, ScanSearch],
                  ] as const
                ).map(([id, label, Icon]) => (
                  <button
                    key={id}
                    onClick={() => setSection(id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border transition cursor-pointer ${
                      section === id
                        ? "bg-indigo-600/20 border-indigo-500/50 text-indigo-300 font-medium"
                        : "bg-bg-surface border-border-subtle text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {label}
                  </button>
                ))}
              </div>

              {section === "similar" && (
                <div className="flex flex-wrap items-center gap-2.5 text-xs text-text-secondary">
                  <div
                    className="flex items-center gap-1.5"
                    title="基于长宽比门控 + 48×48 预乘 RGBA 像素与 8×8 局部块误差二次精筛，避免同底板换小图标或换色误判"
                  >
                    <span className="text-[11px] text-text-muted">相似度阈值:</span>
                    {(
                      [
                        [96, "极严 96%"],
                        [92, "精准 92%"],
                        [85, "宽松 85%"],
                      ] as const
                    ).map(([pct, lbl]) => (
                      <button
                        key={pct}
                        onClick={() => {
                          setSliderDraft(pct);
                          setMinSimPct(pct);
                        }}
                        className={`px-2 py-1 rounded-md border text-[11px] cursor-pointer ${
                          sliderDraft === pct
                            ? "bg-violet-600/20 border-violet-500/50 text-violet-300 font-medium"
                            : "bg-bg-surface border-border-subtle text-text-muted hover:text-text-primary"
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                    <input
                      type="range"
                      min={75}
                      max={99}
                      step={1}
                      value={sliderDraft}
                      onChange={(e) => setSliderDraft(Number(e.target.value))}
                      className="w-24 accent-violet-500 cursor-pointer"
                      title={`自定义相似度阈值：${sliderDraft}%（越高越严格）`}
                    />
                    <span className="font-mono text-[11px] text-violet-300 w-9 text-right">
                      {sliderDraft}%
                    </span>
                  </div>

                  <label
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-bg-surface border border-border-subtle text-[11px] cursor-pointer hover:border-border-strong"
                    title="只保留来自不同目录的相似贴图，一键屏蔽同目录成套按钮/牌面变体"
                  >
                    <input
                      type="checkbox"
                      checked={crossDirOnly}
                      onChange={(e) => setCrossDirOnly(e.target.checked)}
                      className="accent-violet-500"
                    />
                    <span>仅看跨目录</span>
                  </label>

                  <label
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-bg-surface border border-border-subtle text-[11px] cursor-pointer hover:border-border-strong"
                    title="自动跳过项目配置中「跳过全部静态检查」匹配的标注图与效果图"
                  >
                    <input
                      type="checkbox"
                      checked={excludeSkipLint}
                      onChange={(e) => setExcludeSkipLint(e.target.checked)}
                      className="accent-violet-500"
                    />
                    <span>排除标注/效果图</span>
                  </label>
                </div>
              )}
            </div>

            {/* Section 1: Directory Budget & Revision Trend */}
            {section === "budget" && (
              <div className="space-y-4">
                {report.revision_trend.length > 1 && (
                  <div className="p-4 rounded-xl bg-bg-surface border border-border-subtle space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-text-primary inline-flex items-center gap-1.5">
                        <TrendingUp className="w-3.5 h-3.5 text-indigo-400" />
                        近 {report.revision_trend.length} 版库体积演变趋势
                      </span>
                      <span className="text-[11px] font-mono text-text-muted">
                        峰值 {formatBytes(maxTrendBytes)}
                      </span>
                    </div>
                    <div className="flex items-end gap-2 h-24 pt-2">
                      {report.revision_trend.map((pt) => {
                        const pct = Math.max(8, Math.round((pt.total_bytes / maxTrendBytes) * 100));
                        return (
                          <div
                            key={pt.seq_no}
                            title={`${formatRevSeq(pt.seq_no)}: ${formatBytes(pt.total_bytes)} · ${pt.total_files} 文件${pt.note ? `\n${pt.note}` : ""}`}
                            className="flex-1 flex flex-col items-center gap-1 min-w-0"
                          >
                            <div className="w-full flex-1 flex items-end">
                              <div
                                style={{ height: `${pct}%` }}
                                className="w-full rounded-t bg-gradient-to-t from-indigo-600/70 to-sky-400/80 transition-all"
                              />
                            </div>
                            <span className="text-[10px] font-mono text-text-muted truncate">
                              {formatRevSeq(pt.seq_no)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="rounded-xl bg-bg-surface border border-border-subtle overflow-hidden">
                  <div className="grid grid-cols-[minmax(180px,1.4fr)_80px_110px_100px_120px_110px_110px] gap-2 px-4 py-2.5 bg-bg-elevated/60 border-b border-border-subtle text-[11px] font-medium text-text-muted">
                    <span>目录模块</span>
                    <span className="text-right">文件/图</span>
                    <span className="text-right">磁盘占用</span>
                    <span className="text-right">较基准增减</span>
                    <span className="text-right">RGBA32 显存</span>
                    <span className="text-right">ASTC 4×4</span>
                    <span className="text-right">ASTC 6×6</span>
                  </div>
                  <div className="divide-y divide-border-subtle/60">
                    {report.directory_budgets.map((d) => {
                      const barPct = Math.round((d.vram_rgba32_bytes / maxDirVram) * 100);
                      return (
                        <div
                          key={d.dir_path}
                          className="grid grid-cols-[minmax(180px,1.4fr)_80px_110px_100px_120px_110px_110px] gap-2 px-4 py-2.5 items-center text-xs hover:bg-bg-hover/40"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="font-mono text-text-primary truncate" title={d.dir_path}>
                              {d.dir_path}
                            </div>
                            <div className="h-1 bg-bg-base rounded-full overflow-hidden">
                              <div
                                style={{ width: `${Math.max(2, barPct)}%` }}
                                className="h-full bg-indigo-500/80"
                              />
                            </div>
                          </div>
                          <div className="text-right font-mono text-[11px] text-text-secondary">
                            {d.file_count}/{d.image_count}
                          </div>
                          <div className="text-right font-mono text-text-primary">
                            {formatBytes(d.disk_bytes)}
                          </div>
                          <div
                            className={`text-right font-mono text-[11px] ${
                              d.delta_disk_bytes > 0
                                ? "text-amber-300"
                                : d.delta_disk_bytes < 0
                                  ? "text-emerald-300"
                                  : "text-text-muted"
                            }`}
                          >
                            {d.delta_disk_bytes === 0
                              ? "—"
                              : `${d.delta_disk_bytes > 0 ? "+" : "-"}${formatBytes(
                                  Math.abs(d.delta_disk_bytes),
                                )}`}
                          </div>
                          <div className="text-right font-mono text-rose-300">
                            {formatBytes(d.vram_rgba32_bytes)}
                          </div>
                          <div className="text-right font-mono text-emerald-300">
                            {formatBytes(d.vram_astc_4x4_bytes)}
                          </div>
                          <div className="text-right font-mono text-sky-300">
                            {formatBytes(d.vram_astc_6x6_bytes)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Section 2: Exact Duplicates */}
            {section === "exact" && (
              <div className="space-y-3">
                {report.exact_duplicate_groups.length === 0 ? (
                  <div className="p-10 rounded-xl bg-bg-surface border border-border-subtle text-center text-xs text-emerald-300">
                    太棒了！当前快照中没有发现完全重复（SHA-256 相同）的冗余资源文件。
                  </div>
                ) : (
                  report.exact_duplicate_groups.map((grp) => (
                    <div
                      key={grp.sha256}
                      className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle flex items-start gap-3.5"
                    >
                      <div className="w-16 h-16 rounded-lg checkerboard-bg border border-border-subtle shrink-0 flex items-center justify-center overflow-hidden">
                        {grp.items[0]?.thumb_key ? (
                          <img
                            src={thumbUrl(grp.items[0].thumb_key)}
                            alt={grp.items[0].rel_path}
                            className="max-w-full max-h-full object-contain"
                          />
                        ) : (
                          <Copy className="w-5 h-5 text-text-muted" />
                        )}
                      </div>
                      <div className="flex-1 min-w-0 space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-amber-300">
                            完全一致 × {grp.items.length} 份
                            <span className="ml-2 font-mono text-[11px] text-text-muted">
                              单份 {formatBytes(grp.file_size)} · 冗余{" "}
                              {formatBytes(grp.wasted_bytes)}
                            </span>
                          </span>
                          <span className="font-mono text-[10.5px] text-text-muted">
                            #{grp.sha256.slice(0, 10)}
                          </span>
                        </div>
                        <div className="space-y-1">
                          {grp.items.map((it) => (
                            <div
                              key={it.rel_path}
                              className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg bg-bg-base/70 border border-border-subtle/70 text-[11px]"
                            >
                              <span className="font-mono text-text-primary truncate">
                                {it.rel_path}
                              </span>
                              <button
                                onClick={() => locateInAssetBrowser(it.rel_path)}
                                className="inline-flex items-center gap-0.5 text-indigo-300 hover:underline shrink-0 cursor-pointer"
                              >
                                定位查看
                                <ArrowUpRight className="w-3 h-3" />
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Section 3: Visual Similar Groups (RGBA) */}
            {section === "similar" && (
              <div className="space-y-3">
                {report.similar_groups.length === 0 ? (
                  <div className="p-10 rounded-xl bg-bg-surface border border-border-subtle text-center text-xs text-text-muted">
                    {report.unindexed_visual_images > 0
                      ? `暂无命中的视觉相似组（还有 ${report.unindexed_visual_images} 张老图未建立 dHash 索引，可点击右上角「补算老图视觉索引」）。`
                      : "当前灵敏度下未检测到视觉高度相似的疑似重复贴图。"}
                  </div>
                ) : (
                  report.similar_groups.map((grp, idx) => {
                    const uniqueDirs = new Set(
                      grp.items.map((it) => {
                        const slash = it.rel_path.lastIndexOf("/");
                        return slash >= 0 ? it.rel_path.slice(0, slash) : "";
                      }),
                    );
                    const isCrossDir = uniqueDirs.size > 1;
                    return (
                    <div
                      key={`${grp.anchor_dhash}-${idx}`}
                      className="p-3.5 rounded-xl bg-bg-surface border border-border-subtle space-y-2.5"
                    >
                      <div className="flex items-center justify-between text-xs gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-violet-300">
                            相似图群 #{idx + 1} · {grp.items.length} 张贴图
                          </span>
                          {isCrossDir && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[10px]">
                              跨 {uniqueDirs.size} 个目录
                            </span>
                          )}
                        </div>
                        <span className="px-2 py-0.5 rounded-full bg-violet-500/15 border border-violet-500/35 text-violet-200 font-mono text-[10.5px]">
                          RGBA 像素相似度 ≥ {grp.similarity_pct}%
                        </span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
                        {grp.items.map((it) => (
                          <div
                            key={it.rel_path}
                            onClick={() => locateInAssetBrowser(it.rel_path)}
                            className="p-2 rounded-lg bg-bg-base/70 border border-border-subtle hover:border-indigo-500/60 cursor-pointer transition space-y-1.5"
                          >
                            <div className="h-24 rounded checkerboard-bg flex items-center justify-center overflow-hidden">
                              {it.thumb_key ? (
                                <img
                                  src={thumbUrl(it.thumb_key)}
                                  alt={it.rel_path}
                                  className="max-w-full max-h-full object-contain"
                                />
                              ) : (
                                <ScanSearch className="w-5 h-5 text-text-muted" />
                              )}
                            </div>
                            <div
                              className="text-[11px] font-mono text-text-primary truncate"
                              title={it.rel_path}
                            >
                              {it.rel_path}
                            </div>
                            <div className="flex items-center justify-between text-[10px] font-mono text-text-muted">
                              <span>
                                {it.width && it.height ? `${it.width}×${it.height}` : "—"}
                              </span>
                              <span>{formatBytes(it.size)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                    );
                  })
                )}
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
};
