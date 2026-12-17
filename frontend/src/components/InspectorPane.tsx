import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FolderOpen,
  GripHorizontal,
  History,
  Info,
  Layers,
  Loader2,
  Rocket,
  RotateCcw,
  Save,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import { api, formatBytes, formatDateTime, pickDirectory } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { DiffItem, ReviewStatus } from "../types";
import { formatUnityNineSliceTag, mergeNineSliceIntoNote } from "./NineSliceTools";
import { resolveTargetRelPath } from "./SyncProjectModal";
import { VisualDiffCanvas } from "./VisualDiffCanvas";

export const InspectorPane: React.FC = () => {
  const {
    projects,
    activeProjectId,
    diffResult,
    selectedDiffPath,
    globalConfig,
    agentReviewingPath,
    agentSingleError,
    agentBatchState,
    updateItemReview,
    refreshActiveProject,
    runAgentReviewSingle,
    clearAgentFeedback,
    setSettingsModalOpen,
    openSyncModal,
    showToast,
  } = useVaultStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const item: DiffItem | null =
    diffResult?.items.find((i) => i.rel_path === selectedDiffPath) ?? null;

  const [humanNote, setHumanNote] = useState("");
  const [consumerNote, setConsumerNote] = useState("");
  const [lintOpen, setLintOpen] = useState(true);
  const [layersOpen, setLayersOpen] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [refreshingPsd, setRefreshingPsd] = useState(false);
  const [rawOutputOpen, setRawOutputOpen] = useState(false);
  const [rawOutputText, setRawOutputText] = useState<string | null>(null);
  const [rawOutputLoading, setRawOutputLoading] = useState(false);
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const [bottomHeight, setBottomHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("artvault_inspector_bottom_height"));
      if (Number.isFinite(saved) && saved >= 130 && saved <= 520) return saved;
    } catch {
      // ignore
    }
    return 240;
  });
  const [resizingBottom, setResizingBottom] = useState(false);

  const startResizeBottom = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = bottomHeight;
    let latestH = startH;
    setBottomCollapsed(false);
    setResizingBottom(true);
    const onMove = (ev: MouseEvent) => {
      latestH = Math.max(130, Math.min(520, startH + (startY - ev.clientY)));
      setBottomHeight(latestH);
    };
    const onUp = () => {
      setResizingBottom(false);
      try {
        localStorage.setItem("artvault_inspector_bottom_height", String(latestH));
      } catch {
        // ignore
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  useEffect(() => {
    setHumanNote(item?.human_note ?? "");
    setConsumerNote(item?.consumer_note ?? "");
    setRawOutputOpen(false);
    setRawOutputText(null);
  }, [item?.rel_path, item?.content_fingerprint, item?.human_note, item?.consumer_note]);

  if (!item || !diffResult || !activeProject) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-xs text-text-muted bg-bg-base/30 p-8">
        在左侧选择一项变更，即可在此查看 4 模式视觉 Diff、切图体检与审核门禁。
      </div>
    );
  }

  const oldImg = item.old_meta?.image;
  const newImg = item.new_meta?.image;
  const oldPsd = item.old_meta?.psd;
  const newPsd = item.new_meta?.psd;
  const addedLayers =
    oldPsd && newPsd
      ? newPsd.layer_names.filter((l) => !oldPsd.layer_names.includes(l))
      : [];
  const removedLayers =
    oldPsd && newPsd
      ? oldPsd.layer_names.filter((l) => !newPsd.layer_names.includes(l))
      : [];

  const handleSaveNotes = async () => {
    await updateItemReview(item, {
      human_note: humanNote.trim(),
      consumer_note: consumerNote.trim(),
    });
    showToast("success", "备注已保存");
  };

  const handleStatusChange = async (status: ReviewStatus) => {
    await updateItemReview(item, {
      status,
      human_note: humanNote.trim(),
      consumer_note: consumerNote.trim(),
    });
  };

  const handleExportSingle = async (version: "new" | "old") => {
    const revId =
      version === "new" ? diffResult.to_revision.id : diffResult.from_revision?.id;
    const rel = version === "new" ? item.rel_path : item.old_path ?? item.rel_path;
    if (!revId) return;
    const outDir = await pickDirectory(
      version === "new" ? "选择导出新版文件的目录" : "选择取回旧版文件的目录",
    );
    if (!outDir) return;
    try {
      const res = await api.exportFiles(activeProject.id, revId, [rel], outDir, false);
      if (res.exported.length > 0) {
        showToast("success", `已导出至 ${res.exported[0].output_path}`);
      } else {
        showToast("info", "该文件为仅元数据记录或未在目标快照中找到实体");
      }
    } catch (e) {
      showToast("error", `导出失败: ${String(e)}`);
    }
  };

  const handlePullMetadataBlob = async () => {
    setPulling(true);
    try {
      await api.pullMetadataBlob(activeProject.id, diffResult.to_revision.id, item.rel_path);
      showToast("success", "已从 NAS 补拉完整实体并生成高清预览");
      await refreshActiveProject();
    } catch (e) {
      showToast("error", `补拉实体失败: ${String(e)}`);
    } finally {
      setPulling(false);
    }
  };

  const handleRefreshPsdPreview = async () => {
    setRefreshingPsd(true);
    try {
      const res = await api.refreshPsdPreviews(activeProject.id, diffResult.to_revision.id, false);
      showToast(
        "success",
        `已为当前版本补生成 ${res.upgraded}/${res.total} 个 PSD 预览${
          res.failed > 0 ? `（${res.failed} 个无法访问或暂不支持）` : ""
        }`,
      );
      await refreshActiveProject();
    } catch (e) {
      showToast("error", `生成 PSD 预览失败: ${String(e)}`);
    } finally {
      setRefreshingPsd(false);
    }
  };

  const handleOpenInNas = async () => {
    const sep = activeProject.source_path.endsWith("\\") ? "" : "\\";
    const full = `${activeProject.source_path}${sep}${item.rel_path.replace(/\//g, "\\")}`;
    try {
      await api.revealInExplorer(full, true);
    } catch (e) {
      showToast("error", `打开目录失败: ${String(e)}`);
    }
  };

  const sizeDelta =
    item.old_size !== undefined && item.new_size !== undefined
      ? item.new_size - item.old_size
      : null;

  const activeAgentTool = globalConfig?.agent_review?.active_tool ?? "agy";
  const activeAgentModel =
    globalConfig?.agent_review?.profiles?.[activeAgentTool]?.model?.trim() || "默认模型";
  const isThisReviewing = agentReviewingPath === item.rel_path;
  const aiReview = item.agent_review ?? null;

  return (
    <section className="flex-1 min-w-0 flex flex-col bg-bg-surface/40">
      {/* Top Metadata Strip */}
      <div className="px-4 py-2.5 border-b border-border-subtle bg-bg-surface space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="text-xs font-mono font-semibold text-text-primary truncate" title={item.rel_path}>
                {item.rel_path}
              </h3>
              <button
                onClick={() => {
                  navigator.clipboard.writeText(item.rel_path);
                  showToast("info", "已复制相对路径");
                }}
                title="复制相对路径"
                className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
              >
                <Copy className="w-3 h-3" />
              </button>
            </div>
            {item.old_path && (
              <div className="text-[11px] font-mono text-indigo-300 mt-0.5 truncate">
                原路径: <span className="line-through opacity-75">{item.old_path}</span>
              </div>
            )}
            {(activeProject.config.target_project_root ||
              (activeProject.config.sync_mappings?.length ?? 0) > 0) &&
              item.change_type !== "deleted" && (
                <div
                  className="text-[10.5px] font-mono text-emerald-300/90 mt-0.5 truncate"
                  title={`目标工程落盘路径预览（基于引擎交付映射）`}
                >
                  目标工程: →{" "}
                  {resolveTargetRelPath(item.rel_path, activeProject.config.sync_mappings)}
                </div>
              )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {item.change_type !== "deleted" && item.new_storage_state !== "metadata_only" && (
              <>
                <button
                  onClick={() =>
                    openSyncModal({
                      title: `单文件 ${item.rel_path.split("/").pop() || item.rel_path}`,
                      fromSelector: diffResult.from_revision?.id ?? null,
                      toSelector: diffResult.to_revision.id,
                      relPaths: [item.rel_path],
                      statusFilter: null,
                    })
                  }
                  title="按项目引擎映射规则将此文件直接同步到目标 Unity 工程"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium cursor-pointer"
                >
                  <Rocket className="w-3 h-3" />
                  同步到引擎
                </button>
                <button
                  onClick={() => handleExportSingle("new")}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[11px] text-text-primary cursor-pointer"
                >
                  <Download className="w-3 h-3" />
                  导出新版
                </button>
              </>
            )}
            {diffResult.from_revision &&
              item.old_sha256 &&
              item.old_storage_state !== "metadata_only" && (
                <button
                  onClick={() => handleExportSingle("old")}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[11px] text-text-secondary hover:text-text-primary cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  取回旧版
                </button>
              )}
            <button
              onClick={handleOpenInNas}
              title="在资源管理器中定位 NAS 源文件"
              className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Technical Metadata Badges */}
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {item.dimension_changed && oldImg && newImg ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/20 border border-rose-500/40 text-rose-300 font-mono font-semibold">
              <AlertTriangle className="w-3.5 h-3.5" />
              尺寸变动: {oldImg.width}×{oldImg.height} → {newImg.width}×{newImg.height}
            </span>
          ) : newImg || oldImg ? (
            <span className="px-2 py-0.5 rounded-md bg-bg-elevated border border-border-subtle font-mono text-text-secondary">
              尺寸: {(newImg ?? oldImg)!.width}×{(newImg ?? oldImg)!.height}
            </span>
          ) : null}

          <span className="px-2 py-0.5 rounded-md bg-bg-elevated border border-border-subtle font-mono text-text-secondary">
            体积: {formatBytes(item.new_size ?? item.old_size ?? 0)}
            {sizeDelta !== null && sizeDelta !== 0 && (
              <span className={sizeDelta > 0 ? "text-amber-400 ml-1" : "text-emerald-400 ml-1"}>
                ({sizeDelta > 0 ? "+" : "-"}
                {formatBytes(Math.abs(sizeDelta))})
              </span>
            )}
          </span>

          {newPsd ? (
            <span className="px-2 py-0.5 rounded-md bg-sky-500/15 border border-sky-500/35 text-sky-300 font-medium">
              PSD · {newPsd.color_mode} {newPsd.depth}-bit ·{" "}
              {newPsd.layer_count > 0 ? `${newPsd.layer_count} 图层` : "内嵌预览"}
              {newPsd.preview_source === "composite" ? " · 高清合成" : ""}
            </span>
          ) : (
            newImg && (
              <span className="px-2 py-0.5 rounded-md bg-bg-elevated border border-border-subtle text-text-secondary">
                {newImg.format.toUpperCase()} · {newImg.has_alpha ? "含 Alpha 透明" : "不透明"}
                {newImg.transparent_margin_pct !== null && newImg.transparent_margin_pct > 0
                  ? ` · 留白 ${newImg.transparent_margin_pct.toFixed(0)}%`
                  : ""}
              </span>
            )
          )}

          {item.new_meta?.spine && (
            <span className="px-2 py-0.5 rounded-md bg-violet-500/15 border border-violet-500/35 text-violet-300 font-medium">
              Spine ({item.new_meta.spine.role})
              {item.new_meta.spine.spine_version ? ` v${item.new_meta.spine.spine_version}` : ""}
              {item.new_meta.spine.bone_count ? ` · ${item.new_meta.spine.bone_count} 骨骼` : ""}
              {item.new_meta.spine.animation_names?.length
                ? ` · ${item.new_meta.spine.animation_names.length} 动画`
                : ""}
              {item.new_meta.spine.region_count
                ? ` · ${item.new_meta.spine.region_count} 区域`
                : ""}
            </span>
          )}

          {item.new_sha256 && (
            <span className="ml-auto font-mono text-[10px] text-text-muted">
              #{item.new_sha256.slice(0, 10)}
            </span>
          )}
        </div>
      </div>

      {/* Visual Diff Viewport */}
      <VisualDiffCanvas
        projectId={activeProject.id}
        revisionSelector={
          item.change_type === "deleted"
            ? (diffResult.from_revision?.id ?? "latest")
            : diffResult.to_revision.id
        }
        item={item}
        defaultBg={globalConfig?.default_canvas_bg}
        onPullMetadataBlob={handlePullMetadataBlob}
        pullingBlob={pulling}
        onRefreshPsdPreview={handleRefreshPsdPreview}
        refreshingPsd={refreshingPsd}
        onExportNew={
          item.change_type !== "deleted" && item.new_storage_state !== "metadata_only"
            ? () => handleExportSingle("new")
            : undefined
        }
        onExportOld={
          diffResult.from_revision &&
          item.old_sha256 &&
          item.old_storage_state !== "metadata_only"
            ? () => handleExportSingle("old")
            : undefined
        }
        onOpenNas={handleOpenInNas}
        onApplyNineSliceNote={(guides) => {
          const merged = mergeNineSliceIntoNote(humanNote, guides);
          setHumanNote(merged);
          updateItemReview(item, { human_note: merged });
          showToast("success", `已写入九宫格参数至审核备注：${formatUnityNineSliceTag(guides)}`);
        }}
        onRejectItem={() => handleStatusChange("rejected")}
        onToast={showToast}
      />

      {/* Resizable & Collapsible Bottom Drawer (PSD Layers + Lint + AI Review + Review Gate) */}
      <div
        onMouseDown={startResizeBottom}
        onDoubleClick={() => setBottomCollapsed((c) => !c)}
        title="上下拖拽调整底部审核抽屉高度（双击折叠/展开）"
        className={`h-3 shrink-0 border-t border-border-subtle bg-bg-surface/90 hover:bg-indigo-500/15 flex items-center justify-between px-3 cursor-row-resize select-none transition-colors ${
          resizingBottom ? "bg-indigo-500/25" : ""
        }`}
      >
        <div className="flex items-center gap-2 text-[10px] text-text-muted">
          {item.lint_warnings.length > 0 && (
            <span className="inline-flex items-center gap-0.5 text-amber-400 font-medium">
              <ShieldAlert className="w-2.5 h-2.5" />
              {item.lint_warnings.length} 告警
            </span>
          )}
          {aiReview && (
            <span className="inline-flex items-center gap-0.5 text-indigo-400 font-medium">
              <Bot className="w-2.5 h-2.5" />
              AI:{aiReview.verdict === "approve" ? "放行" : aiReview.verdict === "ignore" ? "忽略" : "复核"}
            </span>
          )}
        </div>
        <GripHorizontal className="w-3.5 h-3.5 text-text-muted/70" />
        <button
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setBottomCollapsed((c) => !c)}
          title={bottomCollapsed ? "展开审核与详情抽屉" : "收起抽屉以最大化画布"}
          className="inline-flex items-center gap-0.5 text-[10px] text-text-muted hover:text-text-primary cursor-pointer"
        >
          {bottomCollapsed ? (
            <>
              <ChevronUp className="w-3 h-3" />
              展开
            </>
          ) : (
            <>
              <ChevronDown className="w-3 h-3" />
              收起
            </>
          )}
        </button>
      </div>

      {bottomCollapsed ? (
        <div className="shrink-0 bg-bg-surface px-3.5 py-2 flex flex-wrap items-center gap-1.5 border-t border-border-subtle/50">
          <span className="text-[11px] text-text-muted mr-1">快捷门禁:</span>
          {(
            [
              ["pending", "待审", "bg-zinc-600 text-white"],
              ["approved", "放行 (A)", "bg-sky-600 text-white"],
              ["rejected", "打回 (R)", "bg-rose-600 text-white"],
              ["synced", "已同步 (S)", "bg-emerald-600 text-white"],
              ["ignored", "忽略 (I)", "bg-zinc-700 text-zinc-100"],
            ] as const
          ).map(([st, label, activeCls]) => (
            <button
              key={st}
              onClick={() => handleStatusChange(st)}
              className={`px-2 py-1 rounded-md text-[11px] font-medium transition cursor-pointer ${
                item.review_status === st
                  ? activeCls
                  : "bg-bg-elevated hover:bg-bg-hover text-text-secondary border border-border-subtle"
              }`}
            >
              {label}
            </button>
          ))}
          <button
            onClick={() => runAgentReviewSingle(item)}
            disabled={isThisReviewing || !!agentBatchState}
            className="ml-auto inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer"
          >
            {isThisReviewing ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Sparkles className="w-3 h-3" />
            )}
            Agent 审核
          </button>
        </div>
      ) : (
      <div
        style={{ height: bottomHeight }}
        className="shrink-0 max-h-[60%] overflow-y-auto bg-bg-surface flex flex-col"
      >
      {/* PSD Layer Info & Diff Panel */}
      {(newPsd || oldPsd) && ((newPsd?.layer_count ?? 0) > 0 || (oldPsd?.layer_count ?? 0) > 0) && (
        <div className="border-t border-sky-500/25 bg-sky-500/6 px-4 py-2">
          <button
            onClick={() => setLayersOpen((o) => !o)}
            className="w-full flex items-center justify-between text-xs font-medium text-sky-300 cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5" />
              PSD 图层信息：
              {oldPsd && newPsd && oldPsd.layer_count !== newPsd.layer_count
                ? `${oldPsd.layer_count} → ${newPsd.layer_count} 层`
                : `${(newPsd ?? oldPsd)!.layer_count} 层`}
              {addedLayers.length > 0 && (
                <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 text-[10px]">
                  +{addedLayers.length} 新增
                </span>
              )}
              {removedLayers.length > 0 && (
                <span className="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-300 text-[10px]">
                  -{removedLayers.length} 删除
                </span>
              )}
            </span>
            <span className="text-[10px] text-sky-400/80">{layersOpen ? "收起图层" : "展开图层"}</span>
          </button>
          {layersOpen && (
            <div className="mt-2 space-y-1.5 max-h-32 overflow-y-auto text-[11px]">
              {addedLayers.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {addedLayers.map((l, idx) => (
                    <span key={`a-${idx}`} className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 font-mono">
                      + {l}
                    </span>
                  ))}
                </div>
              )}
              {removedLayers.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {removedLayers.map((l, idx) => (
                    <span key={`r-${idx}`} className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 font-mono line-through">
                      - {l}
                    </span>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-1">
                {(newPsd ?? oldPsd)!.layer_names.map((l, idx) => (
                  <span key={idx} className="px-1.5 py-0.5 rounded bg-bg-elevated border border-border-subtle text-text-secondary font-mono">
                    {l}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Lint Warnings Collapsible Strip */}
      {item.lint_warnings.length > 0 ? (
        <div className="border-t border-amber-500/30 bg-amber-500/8 px-4 py-2">
          <button
            onClick={() => setLintOpen((o) => !o)}
            className="w-full flex items-center justify-between text-xs font-medium text-amber-300 cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5" />
              切图规范体检告警（{item.lint_warnings.length} 项）
            </span>
            <span className="text-[10px] text-amber-400/80">{lintOpen ? "收起" : "展开"}</span>
          </button>
          {lintOpen && (
            <ul className="mt-1.5 space-y-1 text-[11px] text-amber-200/90">
              {item.lint_warnings.map((w, i) => (
                <li key={i} className="flex items-center gap-1.5">
                  <span className="px-1 py-0.2 rounded bg-amber-500/20 font-mono text-[10px] text-amber-300">
                    {w.code}
                  </span>
                  <span>{w.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        item.asset_kind === "image" &&
        item.change_type !== "deleted" && (
          <div className="border-t border-border-subtle bg-bg-surface/60 px-4 py-1.5 flex items-center gap-1.5 text-[11px] text-emerald-400/90">
            <ShieldCheck className="w-3.5 h-3.5" />
            切图规范体检全部通过
          </div>
        )
      )}

      {/* Inline Single Agent Review Error Card */}
      {agentSingleError && agentSingleError.relPath === item.rel_path && (
        <div className="border-t border-rose-500/35 bg-rose-500/10 px-4 py-2 text-xs text-rose-200 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold">Agent 审核失败</div>
            <div className="font-mono text-[11px] text-rose-300/90 mt-0.5 break-all">
              {agentSingleError.error}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => setSettingsModalOpen(true, "agent")}
              className="px-2 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 text-[10.5px] cursor-pointer"
            >
              检查设置
            </button>
            <button
              onClick={() => clearAgentFeedback()}
              className="px-1.5 py-1 text-text-muted hover:text-text-primary text-[10.5px] cursor-pointer"
            >
              关闭
            </button>
          </div>
        </div>
      )}

      {/* AI Agent Review Result Card */}
      {aiReview && (
        <div
          className={`border-t px-4 py-2.5 space-y-1.5 ${
            aiReview.verdict === "approve"
              ? "border-emerald-500/30 bg-emerald-500/8"
              : aiReview.verdict === "ignore"
                ? "border-zinc-500/30 bg-zinc-500/10"
                : "border-amber-500/35 bg-amber-500/10"
          }`}
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1 font-semibold text-text-primary">
              <Bot className="w-3.5 h-3.5 text-indigo-400" />
              AI 审核结论：
            </span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                aiReview.verdict === "approve"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : aiReview.verdict === "ignore"
                    ? "bg-zinc-600/30 text-zinc-300"
                    : "bg-amber-500/20 text-amber-300"
              }`}
            >
              {aiReview.verdict === "approve"
                ? "✓ 建议放行"
                : aiReview.verdict === "ignore"
                  ? "✕ 建议忽略"
                  : "⚠ 需人工复核"}
            </span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                aiReview.risk === "high"
                  ? "bg-rose-500/20 text-rose-300"
                  : aiReview.risk === "medium"
                    ? "bg-amber-500/20 text-amber-300"
                    : "bg-emerald-500/15 text-emerald-300"
              }`}
            >
              {aiReview.risk === "high" ? "高风险" : aiReview.risk === "medium" ? "中风险" : "低风险"}
            </span>
            <span className="text-[10.5px] font-mono text-text-muted">
              {aiReview.tool} · {aiReview.model} · {(aiReview.duration_ms / 1000).toFixed(1)}s
            </span>
            {aiReview.applied_status && (
              <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px]">
                已自动落库
              </span>
            )}
            <div className="ml-auto flex items-center gap-1.5">
              {aiReview.verdict === "approve" && item.review_status !== "approved" && (
                <button
                  onClick={() => handleStatusChange("approved")}
                  className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-[10.5px] font-medium cursor-pointer"
                >
                  采纳并放行
                </button>
              )}
              {aiReview.verdict === "ignore" && item.review_status !== "ignored" && (
                <button
                  onClick={() => handleStatusChange("ignored")}
                  className="px-2 py-0.5 rounded bg-zinc-600 hover:bg-zinc-500 text-white text-[10.5px] font-medium cursor-pointer"
                >
                  采纳忽略
                </button>
              )}
              {aiReview.suggested_note && humanNote !== aiReview.suggested_note && (
                <button
                  onClick={() => {
                    setHumanNote(aiReview.suggested_note);
                    updateItemReview(item, { human_note: aiReview.suggested_note });
                  }}
                  className="px-2 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-secondary text-[10.5px] cursor-pointer"
                >
                  采用建议备注
                </button>
              )}
            </div>
          </div>

          <p className="text-xs text-text-primary leading-relaxed">{aiReview.summary}</p>
          {aiReview.findings.length > 0 && (
            <ul className="space-y-0.5 text-[11px] text-text-secondary pl-3 list-disc">
              {aiReview.findings.map((f, idx) => (
                <li key={idx}>{f}</li>
              ))}
            </ul>
          )}
          {(aiReview.has_raw_output || aiReview.raw_output) && (
            <div className="pt-1">
              <button
                onClick={async () => {
                  if (rawOutputOpen) {
                    setRawOutputOpen(false);
                    return;
                  }
                  setRawOutputOpen(true);
                  if (aiReview.raw_output) {
                    setRawOutputText(aiReview.raw_output);
                    return;
                  }
                  setRawOutputLoading(true);
                  try {
                    const txt = await api.getAgentReviewRawOutput(aiReview.id);
                    setRawOutputText(txt);
                  } catch (e) {
                    setRawOutputText(`读取失败: ${String(e)}`);
                  } finally {
                    setRawOutputLoading(false);
                  }
                }}
                className="text-[10.5px] text-indigo-400 hover:text-indigo-300 cursor-pointer"
              >
                {rawOutputOpen ? "收起原始模型输出" : "查看原始模型输出（诊断排障）"}
              </button>
              {rawOutputOpen && (
                <div className="mt-1.5 relative">
                  {rawOutputLoading ? (
                    <div className="text-[11px] text-text-muted flex items-center gap-1.5 py-1">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      正在加载原始输出...
                    </div>
                  ) : (
                    <pre className="max-h-36 overflow-auto rounded-lg bg-bg-base/90 border border-border-subtle p-2 text-[10.5px] font-mono text-text-secondary whitespace-pre-wrap break-all select-text">
                      {rawOutputText || "(无原始输出)"}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bottom 3-Stage Review Gate & Agent Sync Panel */}
      <div className="border-t border-border-subtle bg-bg-surface p-3.5 space-y-2.5">
        {/* Status Action Buttons */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-text-muted mr-1">门禁状态:</span>
          {(
            [
              ["pending", "待审核", <Clock key="p" className="w-3.5 h-3.5" />, "bg-zinc-600 text-white"],
              [
                "approved",
                "放行给 Agent (A)",
                <CheckCircle2 key="a" className="w-3.5 h-3.5" />,
                "bg-sky-600 text-white shadow-sm shadow-sky-600/30",
              ],
              [
                "rejected",
                "打回返修 (R)",
                <RotateCcw key="r" className="w-3.5 h-3.5" />,
                "bg-rose-600 text-white shadow-sm shadow-rose-600/30",
              ],
              [
                "synced",
                "已同步 (S)",
                <CheckCheck key="s" className="w-3.5 h-3.5" />,
                "bg-emerald-600 text-white shadow-sm shadow-emerald-600/30",
              ],
              [
                "ignored",
                "忽略 (I)",
                <XCircle key="i" className="w-3.5 h-3.5" />,
                "bg-zinc-700 text-zinc-100",
              ],
            ] as const
          ).map(([st, label, icon, activeCls]) => {
            const active = item.review_status === st;
            return (
              <button
                key={st}
                onClick={() => handleStatusChange(st)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                  active
                    ? activeCls
                    : "bg-bg-elevated hover:bg-bg-hover text-text-secondary border border-border-subtle"
                }`}
              >
                {icon}
                {label}
              </button>
            );
          })}

          {/* One-click AI Agent Review trigger + quick config button */}
          <div className="ml-auto flex items-center gap-1">
            {item.updated_at && (
              <span className="hidden 2xl:inline-flex items-center gap-1 text-[10.5px] text-text-muted mr-1.5">
                {item.updated_by?.startsWith("agent") ? (
                  <Bot className="w-3 h-3 text-emerald-400" />
                ) : (
                  <History className="w-3 h-3" />
                )}
                {formatDateTime(item.updated_at)}
              </span>
            )}
            <button
              onClick={() => runAgentReviewSingle(item)}
              disabled={isThisReviewing || !!agentBatchState}
              title={`调用 ${activeAgentTool} (${activeAgentModel}) 对此资源进行 AI 审核`}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 disabled:opacity-50 text-white text-xs font-medium shadow-sm shadow-indigo-600/30 transition cursor-pointer"
            >
              {isThisReviewing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              {isThisReviewing
                ? `${activeAgentTool} 审核中...`
                : `Agent 审核 (${activeAgentTool})`}
            </button>
            <button
              onClick={() => setSettingsModalOpen(true, "agent")}
              title={`切换 Agent 工具或模型（当前：${activeAgentTool} / ${activeAgentModel}）`}
              className="p-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-text-muted hover:text-text-primary cursor-pointer"
            >
              <Settings2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Historical Sync Hint Banner when asset changed after previous sync */}
        {item.last_consumer_note && !item.consumer_note && (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-300">
            <Info className="w-3.5 h-3.5 shrink-0" />
            <span>
              历史同步参考（上次落盘位置）：
              <strong className="font-mono ml-1">{item.last_consumer_note}</strong>
            </span>
          </div>
        )}

        {/* Human Note + Consumer/Sync Note Inputs */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
          <div className="flex items-center gap-1.5">
            <input
              value={humanNote}
              onChange={(e) => setHumanNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveNotes();
              }}
              placeholder="审核备注（给 Agent 或自己的提示，如九宫格/切片要求）"
              className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <input
              value={consumerNote}
              onChange={(e) => setConsumerNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveNotes();
              }}
              placeholder="同步记录（如 Unity 路径 Assets/UI/...，Agent 回写也会显示在此）"
              className="flex-1 bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs font-mono text-text-primary placeholder:font-sans placeholder:text-text-muted focus:outline-none focus:border-emerald-500"
            />
            <button
              onClick={handleSaveNotes}
              title="保存备注"
              className="px-2.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-primary inline-flex items-center gap-1 cursor-pointer shrink-0"
            >
              <Save className="w-3.5 h-3.5" />
              保存
            </button>
          </div>
        </div>
      </div>
      </div>
      )}
    </section>
  );
};
