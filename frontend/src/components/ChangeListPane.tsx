import React, { useMemo } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCheck,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  Download,
  DownloadCloud,
  FileImage,
  FileQuestion,
  FolderOpen,
  FolderTree,
  Grid2X2,
  List,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  XCircle,
  Zap,
} from "lucide-react";
import { api, formatBytes, pickDirectory, thumbUrl } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { ChangeType, DiffItem, ReviewStatus } from "../types";
import { buildFullNasPath, openContextMenu } from "./ContextMenu";

const CHANGE_BADGE: Record<ChangeType, { label: string; cls: string }> = {
  added: { label: "新增", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30" },
  modified: { label: "修改", cls: "bg-amber-500/15 text-amber-400 border-amber-500/30" },
  renamed: { label: "移动", cls: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30" },
  deleted: { label: "删除", cls: "bg-rose-500/15 text-rose-400 border-rose-500/30" },
};

const STATUS_BADGE: Record<ReviewStatus, { label: string; cls: string }> = {
  pending: { label: "待审核", cls: "bg-zinc-500/15 text-zinc-300 border-zinc-500/30" },
  approved: { label: "已放行", cls: "bg-sky-500/15 text-sky-300 border-sky-500/30" },
  synced: { label: "已同步", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  ignored: { label: "已忽略", cls: "bg-zinc-700/30 text-zinc-400 border-zinc-600/30" },
};

export const ChangeListPane: React.FC = () => {
  const {
    projects,
    activeProjectId,
    diffResult,
    diffLoading,
    selectedDiffPath,
    checkedPaths,
    searchQuery,
    filterChangeType,
    filterReviewStatus,
    onlyDimChanged,
    onlyLint,
    onlyMetadataOnly,
    viewMode,
    gridScale,
    globalConfig,
    agentBatchState,
    agentLastBatchSummary,
    setFilters,
    setSelectedDiffPath,
    toggleCheckedPath,
    setCheckedPaths,
    updateItemReview,
    batchUpdateStatus,
    runAgentReviewSingle,
    runAgentReviewBatch,
    cancelAgentBatch,
    clearAgentFeedback,
    refreshActiveProject,
    setSettingsModalOpen,
    locateInAssetBrowser,
    showToast,
  } = useVaultStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const filteredItems = useMemo(() => {
    if (!diffResult) return [];
    const q = searchQuery.trim().toLowerCase();
    return diffResult.items.filter((item) => {
      if (filterChangeType !== "all" && item.change_type !== filterChangeType) return false;
      if (filterReviewStatus !== "all" && item.review_status !== filterReviewStatus) return false;
      if (onlyDimChanged && !item.dimension_changed) return false;
      if (onlyLint && item.lint_warnings.length === 0) return false;
      if (onlyMetadataOnly && item.new_storage_state !== "metadata_only") return false;
      if (q) {
        const hay =
          `${item.rel_path} ${item.old_path ?? ""} ${item.human_note} ${item.consumer_note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    diffResult,
    searchQuery,
    filterChangeType,
    filterReviewStatus,
    onlyDimChanged,
    onlyLint,
    onlyMetadataOnly,
  ]);

  const checkedItems = useMemo(
    () => filteredItems.filter((i) => checkedPaths.includes(i.rel_path)),
    [filteredItems, checkedPaths],
  );

  const allVisibleChecked =
    filteredItems.length > 0 && checkedItems.length === filteredItems.length;

  const handleBatchExport = async (targets: DiffItem[] = checkedItems) => {
    if (!activeProjectId || !diffResult || targets.length === 0) return;
    const outDir = await pickDirectory("选择批量导出目标文件夹");
    if (!outDir) return;
    try {
      const exportable = targets
        .filter((i) => i.change_type !== "deleted")
        .map((i) => i.rel_path);
      const res = await api.exportFiles(
        activeProjectId,
        diffResult.to_revision.id,
        exportable,
        outDir,
        false,
      );
      showToast(
        "success",
        `已导出 ${res.exported.length} 个文件${
          res.skipped_metadata_only.length > 0
            ? `（跳过 ${res.skipped_metadata_only.length} 个仅元数据大文件）`
            : ""
        }`,
      );
    } catch (e) {
      showToast("error", `批量导出失败: ${String(e)}`);
    }
  };

  const handleItemContextMenu = (e: React.MouseEvent, item: DiffItem) => {
    if (!diffResult || !activeProject) return;
    const activeTool = globalConfig?.agent_review?.active_tool ?? "agy";
    const isMulti = checkedPaths.includes(item.rel_path) && checkedItems.length > 1;

    if (isMulti) {
      openContextMenu(e, [
        { type: "header", label: `批量操作 · 已选 ${checkedItems.length} 项` },
        {
          label: `批量放行给 Agent (${checkedItems.length})`,
          icon: <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />,
          onClick: () => batchUpdateStatus(checkedItems, "approved"),
        },
        {
          label: "批量标记为已同步",
          icon: <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />,
          onClick: () => batchUpdateStatus(checkedItems, "synced"),
        },
        {
          label: "批量标记为忽略",
          icon: <XCircle className="w-3.5 h-3.5 text-zinc-400" />,
          onClick: () => batchUpdateStatus(checkedItems, "ignored"),
        },
        {
          label: "批量重置为待审核",
          icon: <Clock className="w-3.5 h-3.5" />,
          onClick: () => batchUpdateStatus(checkedItems, "pending"),
        },
        { type: "separator" },
        {
          label: `AI 联合审核已选 ${checkedItems.length} 项 (${activeTool})`,
          icon: <Bot className="w-3.5 h-3.5 text-violet-400" />,
          disabled: !!agentBatchState,
          onClick: () => runAgentReviewBatch(checkedItems),
        },
        { type: "separator" },
        {
          label: "批量导出选中文件...",
          icon: <Download className="w-3.5 h-3.5" />,
          onClick: () => handleBatchExport(checkedItems),
        },
        {
          label: "复制已选相对路径（多行）",
          icon: <Copy className="w-3.5 h-3.5" />,
          onClick: () => {
            navigator.clipboard.writeText(checkedItems.map((i) => i.rel_path).join("\n"));
            showToast("info", `已复制 ${checkedItems.length} 条相对路径`);
          },
        },
        { type: "separator" },
        {
          label: "取消勾选全部",
          onClick: () => setCheckedPaths([]),
        },
      ]);
      return;
    }

    // Single item right-click also focuses it in Inspector
    setSelectedDiffPath(item.rel_path);
    const fileName = item.rel_path.split("/").pop() || item.rel_path;
    const fullNas = buildFullNasPath(activeProject.source_path, item.rel_path);
    const ai = item.agent_review;

    openContextMenu(e, [
      { type: "header", label: fileName },
      {
        label: "放行给 Agent",
        shortcut: "A",
        icon: <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />,
        checked: item.review_status === "approved",
        onClick: () => updateItemReview(item, { status: "approved" }),
      },
      {
        label: "标记为已同步",
        shortcut: "S",
        icon: <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />,
        checked: item.review_status === "synced",
        onClick: () => updateItemReview(item, { status: "synced" }),
      },
      {
        label: "标记为忽略",
        shortcut: "I",
        icon: <XCircle className="w-3.5 h-3.5 text-zinc-400" />,
        checked: item.review_status === "ignored",
        onClick: () => updateItemReview(item, { status: "ignored" }),
      },
      {
        label: "重置为待审核",
        icon: <Clock className="w-3.5 h-3.5" />,
        checked: item.review_status === "pending",
        onClick: () => updateItemReview(item, { status: "pending" }),
      },
      { type: "separator" },
      {
        label: `使用 ${activeTool} 审核此项`,
        icon: <Bot className="w-3.5 h-3.5 text-violet-400" />,
        disabled: !!agentBatchState,
        onClick: () => runAgentReviewSingle(item),
      },
      ...(() => {
        const dirIdx = item.rel_path.lastIndexOf("/");
        const itemDir = dirIdx > 0 ? item.rel_path.slice(0, dirIdx) : "";
        const sameDirItems = diffResult.items.filter((it) => {
          const i = it.rel_path.lastIndexOf("/");
          const d = i > 0 ? it.rel_path.slice(0, i) : "";
          return d === itemDir;
        });
        if (sameDirItems.length <= 1) return [];
        return [
          {
            label: `使用 ${activeTool} 联合审核同目录变更 (${itemDir || "/"} · ${sameDirItems.length} 项)`,
            icon: <Bot className="w-3.5 h-3.5 text-indigo-400" />,
            disabled: !!agentBatchState,
            onClick: () => runAgentReviewBatch(sameDirItems),
          },
        ];
      })(),
      ...(ai && (ai.verdict === "approve" || ai.verdict === "ignore")
        ? [
            {
              label:
                ai.verdict === "approve"
                  ? "一键采纳 AI 建议（放行）"
                  : "一键采纳 AI 建议（忽略）",
              icon: <Zap className="w-3.5 h-3.5 text-amber-400" />,
              onClick: () =>
                updateItemReview(item, {
                  status: ai.verdict === "approve" ? "approved" : "ignored",
                  human_note: ai.suggested_note || undefined,
                }),
            },
          ]
        : []),
      { type: "separator" },
      ...(item.change_type !== "deleted" && item.new_storage_state !== "metadata_only"
        ? [
            {
              label: "导出新版文件...",
              icon: <Download className="w-3.5 h-3.5" />,
              onClick: () => handleBatchExport([item]),
            },
          ]
        : []),
      ...(diffResult.from_revision &&
      item.old_sha256 &&
      item.old_storage_state !== "metadata_only"
        ? [
            {
              label: "取回旧版文件...",
              icon: <RotateCcw className="w-3.5 h-3.5" />,
              onClick: async () => {
                const outDir = await pickDirectory("选择取回旧版文件的目录");
                if (!outDir) return;
                try {
                  const rel = item.old_path ?? item.rel_path;
                  const res = await api.exportFiles(
                    activeProject.id,
                    diffResult.from_revision!.id,
                    [rel],
                    outDir,
                    false,
                  );
                  if (res.exported.length > 0) {
                    showToast("success", `已取回旧版至 ${res.exported[0].output_path}`);
                  }
                } catch (err) {
                  showToast("error", `取回失败: ${String(err)}`);
                }
              },
            },
          ]
        : []),
      ...(item.change_type !== "deleted" && item.new_storage_state === "metadata_only"
        ? [
            {
              label: "从 NAS 补拉完整原文件入库",
              icon: <DownloadCloud className="w-3.5 h-3.5 text-violet-400" />,
              onClick: async () => {
                try {
                  await api.pullMetadataBlob(
                    activeProject.id,
                    diffResult.to_revision.id,
                    item.rel_path,
                  );
                  showToast("success", "已从 NAS 补拉完整原文件并更新预览");
                  await refreshActiveProject();
                } catch (err) {
                  showToast("error", `补拉失败: ${String(err)}`);
                }
              },
            },
          ]
        : []),
      { type: "separator" },
      {
        label: "复制路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        children: [
          {
            label: "复制相对路径",
            onClick: () => {
              navigator.clipboard.writeText(item.rel_path);
              showToast("info", "已复制相对路径");
            },
          },
          {
            label: "复制文件名",
            onClick: () => {
              navigator.clipboard.writeText(fileName);
              showToast("info", `已复制 ${fileName}`);
            },
          },
          {
            label: "复制完整 NAS 路径",
            onClick: () => {
              navigator.clipboard.writeText(fullNas);
              showToast("info", "已复制完整 NAS 路径");
            },
          },
        ],
      },
      ...(item.change_type !== "deleted"
        ? [
            {
              label: "在「全量资产」所属目录中查看",
              icon: <FolderTree className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () => locateInAssetBrowser(item.rel_path),
            },
          ]
        : []),
      {
        label: "在资源管理器中定位 NAS 源文件",
        icon: <FolderOpen className="w-3.5 h-3.5" />,
        onClick: () =>
          api.revealInExplorer(fullNas, true).catch((err) => showToast("error", String(err))),
      },
    ]);
  };

  if (diffLoading && !diffResult) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-text-muted">
        正在计算版本差异...
      </div>
    );
  }

  if (!diffResult) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-center p-8 text-text-muted">
        <Sparkles className="w-8 h-8 text-indigo-400/70 mb-3" />
        <p className="text-sm font-medium text-text-primary">尚未产生资源版本快照</p>
        <p className="text-xs mt-1 max-w-xs">
          点击右上角「扫描 NAS 变更」拉取首个版本，之后每次美术更新都能在这里精准核对视觉差异。
        </p>
      </div>
    );
  }

  const gridCols =
    gridScale === "sm"
      ? "grid-cols-3"
      : gridScale === "lg"
        ? "grid-cols-1 xl:grid-cols-2"
        : "grid-cols-2";

  return (
    <section className="w-[410px] xl:w-[460px] shrink-0 bg-bg-base/60 border-r border-border-subtle flex flex-col min-w-0">
      {/* Summary & Search Bar */}
      <div className="p-2.5 border-b border-border-subtle space-y-2 bg-bg-surface/60">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={searchQuery}
              onChange={(e) => setFilters({ searchQuery: e.target.value })}
              placeholder="搜索路径、文件名、备注..."
              className="w-full bg-bg-base border border-border-subtle rounded-lg pl-8 pr-3 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
            />
          </div>
          <div className="flex items-center bg-bg-base border border-border-subtle rounded-lg p-0.5">
            <button
              onClick={() => setFilters({ viewMode: "list" })}
              title="列表视图"
              className={`p-1 rounded-md transition cursor-pointer ${
                viewMode === "list"
                  ? "bg-bg-elevated text-text-primary shadow-sm"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setFilters({ viewMode: "grid" })}
              title="缩略图网格视图"
              className={`p-1 rounded-md transition cursor-pointer ${
                viewMode === "grid"
                  ? "bg-bg-elevated text-text-primary shadow-sm"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              <Grid2X2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Review Status Filter Pills */}
        <div className="flex items-center gap-1 flex-wrap text-[11px]">
          {(
            [
              ["all", `全部 ${diffResult.stats.total}`],
              ["pending", `待审 ${diffResult.stats.review_progress.pending}`],
              ["approved", `已放行 ${diffResult.stats.review_progress.approved}`],
              ["synced", `已同步 ${diffResult.stats.review_progress.synced}`],
              ["ignored", `忽略 ${diffResult.stats.review_progress.ignored}`],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              onClick={() => setFilters({ filterReviewStatus: val })}
              className={`px-2 py-0.5 rounded-full border transition cursor-pointer ${
                filterReviewStatus === val
                  ? "bg-indigo-600/20 border-indigo-500/50 text-indigo-300 font-medium"
                  : "bg-bg-base/70 border-border-subtle text-text-secondary hover:text-text-primary"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Change Type & Anomaly Toggles */}
        <div className="flex items-center gap-1 flex-wrap text-[10.5px]">
          <select
            value={filterChangeType}
            onChange={(e) =>
              setFilters({ filterChangeType: e.target.value as "all" | ChangeType })
            }
            className="bg-bg-base border border-border-subtle rounded-md px-2 py-0.5 text-[11px] text-text-secondary focus:outline-none cursor-pointer"
          >
            <option value="all">全部变更类型</option>
            <option value="modified">仅修改 ({diffResult.stats.modified})</option>
            <option value="added">仅新增 ({diffResult.stats.added})</option>
            <option value="renamed">仅重命名/移动 ({diffResult.stats.renamed})</option>
            <option value="deleted">仅删除 ({diffResult.stats.deleted})</option>
          </select>

          <button
            onClick={() => setFilters({ onlyDimChanged: !onlyDimChanged })}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition cursor-pointer ${
              onlyDimChanged
                ? "bg-rose-500/20 border-rose-500/40 text-rose-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            <AlertTriangle className="w-3 h-3" />
            尺寸变动 ({diffResult.stats.dimension_changed})
          </button>

          <button
            onClick={() => setFilters({ onlyLint: !onlyLint })}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition cursor-pointer ${
              onlyLint
                ? "bg-amber-500/20 border-amber-500/40 text-amber-300"
                : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
            }`}
          >
            <ShieldAlert className="w-3 h-3" />
            告警 ({diffResult.stats.with_lint_warnings})
          </button>

          {diffResult.stats.metadata_only > 0 && (
            <button
              onClick={() => setFilters({ onlyMetadataOnly: !onlyMetadataOnly })}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition cursor-pointer ${
                onlyMetadataOnly
                  ? "bg-violet-500/20 border-violet-500/40 text-violet-300"
                  : "bg-bg-base border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              <Database className="w-3 h-3" />
              仅元数据 ({diffResult.stats.metadata_only})
            </button>
          )}
        </div>
      </div>

      {/* Select-All Strip & Quick AI Review All Pending */}
      <div className="px-3 py-1.5 border-b border-border-subtle/70 flex items-center justify-between gap-2 text-[11px] text-text-muted">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={allVisibleChecked}
            onChange={(e) =>
              setCheckedPaths(e.target.checked ? filteredItems.map((i) => i.rel_path) : [])
            }
            className="accent-indigo-500 rounded"
          />
          <span>
            显示 {filteredItems.length} 项
            {checkedItems.length > 0 ? ` · 已选 ${checkedItems.length}` : ""}
          </span>
        </label>

        {(() => {
          const pendingVisible = filteredItems.filter((i) => i.review_status === "pending");
          if (pendingVisible.length > 0 && !agentBatchState) {
            const activeTool = globalConfig?.agent_review?.active_tool ?? "agy";
            return (
              <button
                onClick={() => runAgentReviewBatch(pendingVisible)}
                title={`使用 ${activeTool} 批量审核当前列表中的 ${pendingVisible.length} 个待审项`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-violet-600/20 hover:bg-violet-600/30 border border-violet-500/40 text-violet-300 text-[10.5px] font-medium cursor-pointer"
              >
                <Bot className="w-3 h-3" />
                Agent 审核待审 ({pendingVisible.length})
              </button>
            );
          }
          return <span className="text-[10px]">快捷键: J/K · A 放行 · S 同步 · I 忽略</span>;
        })()}
      </div>

      {/* Live Batch AI Review Progress Strip */}
      {agentBatchState && (
        <div className="px-3 py-2 border-b border-indigo-500/30 bg-indigo-500/10 flex items-center gap-2 text-[11px]">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400 shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-indigo-200 font-medium truncate">
              AI 审核中（第 {agentBatchState.chunkIndex}/{agentBatchState.chunkTotal} 批 · 已完{" "}
              {agentBatchState.current}/{agentBatchState.total}）：{agentBatchState.relPath}
            </div>
            <div className="h-1 mt-1 bg-bg-base rounded-full overflow-hidden">
              <div
                style={{
                  width: `${Math.round((agentBatchState.current / Math.max(1, agentBatchState.total)) * 100)}%`,
                }}
                className="h-full bg-indigo-500 transition-all"
              />
            </div>
          </div>
          <button
            onClick={() => cancelAgentBatch()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 text-[10.5px] cursor-pointer shrink-0"
          >
            <Square className="w-2.5 h-2.5" />
            停止
          </button>
        </div>
      )}

      {/* Persistent Batch Summary / Error Banner */}
      {!agentBatchState && agentLastBatchSummary && (
        <div
          className={`px-3 py-2 border-b text-[11px] space-y-1 ${
            agentLastBatchSummary.failed > 0
              ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
              : "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">
              AI 批量审核{agentLastBatchSummary.cancelled ? "已中止" : "完成"}：成功{" "}
              {agentLastBatchSummary.succeeded}/{agentLastBatchSummary.total}
              {agentLastBatchSummary.failed > 0 ? ` · 失败 ${agentLastBatchSummary.failed}` : ""}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {agentLastBatchSummary.failed > 0 && (
                <button
                  onClick={() => setSettingsModalOpen(true, "agent")}
                  className="px-1.5 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 text-[10px] cursor-pointer"
                >
                  检查 Agent 设置
                </button>
              )}
              <button
                onClick={() => clearAgentFeedback()}
                className="text-text-muted hover:text-text-primary cursor-pointer"
              >
                关闭
              </button>
            </div>
          </div>
          {agentLastBatchSummary.batch_summaries && agentLastBatchSummary.batch_summaries.length > 0 && (
            <div className="text-[11px] text-text-primary bg-bg-base/60 rounded-lg px-2.5 py-1.5 leading-relaxed">
              <strong className="text-indigo-300">整批联合总评：</strong>
              {agentLastBatchSummary.batch_summaries.join(" | ")}
            </div>
          )}
          {agentLastBatchSummary.errors.length > 0 && (
            <div className="text-[10.5px] font-mono text-rose-300/90 break-all line-clamp-3">
              {agentLastBatchSummary.errors[0]}
            </div>
          )}
        </div>
      )}

      {/* Items Container */}
      <div className="flex-1 overflow-y-auto p-2">
        {filteredItems.length === 0 ? (
          <div className="text-center py-12 text-xs text-text-muted">
            当前筛选条件下无变更项。
          </div>
        ) : viewMode === "list" ? (
          <div className="space-y-1">
            {filteredItems.map((item) => (
              <DiffListRow
                key={`${item.rel_path}:${item.content_fingerprint}`}
                item={item}
                selected={selectedDiffPath === item.rel_path}
                checked={checkedPaths.includes(item.rel_path)}
                onSelect={() => setSelectedDiffPath(item.rel_path)}
                onToggleCheck={() => toggleCheckedPath(item.rel_path)}
                onContextMenu={(e) => handleItemContextMenu(e, item)}
              />
            ))}
          </div>
        ) : (
          <div className={`grid ${gridCols} gap-2`}>
            {filteredItems.map((item) => (
              <DiffGridCard
                key={`${item.rel_path}:${item.content_fingerprint}`}
                item={item}
                selected={selectedDiffPath === item.rel_path}
                checked={checkedPaths.includes(item.rel_path)}
                onSelect={() => setSelectedDiffPath(item.rel_path)}
                onToggleCheck={() => toggleCheckedPath(item.rel_path)}
                onContextMenu={(e) => handleItemContextMenu(e, item)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Multi-select Floating Batch Bar */}
      {checkedItems.length > 0 && (
        <div className="p-2 border-t border-border-strong bg-bg-elevated flex flex-wrap items-center gap-1.5">
          <button
            onClick={() => runAgentReviewBatch(checkedItems)}
            disabled={!!agentBatchState}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-[11px] font-medium cursor-pointer"
          >
            <Bot className="w-3 h-3" />
            AI 审核 ({checkedItems.length})
          </button>
          <button
            onClick={() => batchUpdateStatus(checkedItems, "approved")}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium cursor-pointer"
          >
            <CheckCircle2 className="w-3 h-3" />
            放行
          </button>
          <button
            onClick={() => batchUpdateStatus(checkedItems, "synced")}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium cursor-pointer"
          >
            <CheckCheck className="w-3 h-3" />
            标已同步
          </button>
          <button
            onClick={() => batchUpdateStatus(checkedItems, "ignored")}
            className="flex items-center gap-1 px-2 py-1 rounded-md bg-bg-hover hover:bg-zinc-700 text-text-secondary text-[11px] cursor-pointer"
          >
            <XCircle className="w-3 h-3" />
            忽略
          </button>
          <button
            onClick={() => handleBatchExport()}
            className="ml-auto flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-[11px] font-medium cursor-pointer"
          >
            <Download className="w-3 h-3" />
            导出选中
          </button>
        </div>
      )}
    </section>
  );
};

const DiffListRow: React.FC<{
  item: DiffItem;
  selected: boolean;
  checked: boolean;
  onSelect: () => void;
  onToggleCheck: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}> = ({ item, selected, checked, onSelect, onToggleCheck, onContextMenu }) => {
  const ct = CHANGE_BADGE[item.change_type];
  const st = STATUS_BADGE[item.review_status];
  const thumbKey = item.new_thumb_key ?? item.old_thumb_key;
  const parts = item.rel_path.split("/");
  const fileName = parts.pop() || item.rel_path;
  const dirPrefix = parts.join("/");
  const oldImg = item.old_meta?.image;
  const newImg = item.new_meta?.image;

  return (
    <div
      onClick={onSelect}
      onContextMenu={onContextMenu}
      className={`group flex items-center gap-2.5 p-2 rounded-xl border transition cursor-pointer ${
        selected
          ? "bg-bg-elevated border-indigo-500/60 shadow-sm"
          : "bg-bg-surface/60 border-border-subtle/70 hover:bg-bg-elevated/60 hover:border-border-strong"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onClick={(e) => e.stopPropagation()}
        onChange={onToggleCheck}
        className="accent-indigo-500 shrink-0"
      />

      {/* Thumbnail */}
      <div className="w-11 h-11 rounded-lg checkerboard-bg border border-border-subtle shrink-0 flex items-center justify-center overflow-hidden">
        {thumbKey ? (
          <img
            src={thumbUrl(thumbKey)}
            alt={fileName}
            loading="lazy"
            decoding="async"
            className="max-w-full max-h-full object-contain"
          />
        ) : item.asset_kind === "image" ? (
          <FileImage className="w-5 h-5 text-text-muted" />
        ) : (
          <FileQuestion className="w-5 h-5 text-text-muted" />
        )}
      </div>

      {/* Info */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className={`px-1.5 py-0.2 rounded text-[10px] font-semibold border shrink-0 ${ct.cls}`}>
            {ct.label}
          </span>
          <span className="text-xs font-medium text-text-primary truncate" title={item.rel_path}>
            {fileName}
          </span>
          {(item.human_note || item.consumer_note) && (
            <span title="有备注记录" className="inline-flex shrink-0">
              <MessageSquareText className="w-3 h-3 text-indigo-400" />
            </span>
          )}
        </div>

        <div className="text-[10.5px] text-text-muted truncate mt-0.5">
          {item.old_path ? (
            <span>
              <span className="line-through opacity-70">{item.old_path}</span> → {item.rel_path}
            </span>
          ) : (
            dirPrefix || "/"
          )}
        </div>

        <div className="mt-1 flex items-center gap-1.5 flex-wrap">
          <span className={`px-1.5 py-0.2 rounded-full text-[9.5px] font-medium border ${st.cls}`}>
            {st.label}
          </span>

          {item.agent_review && (
            <span
              title={`AI (${item.agent_review.tool}/${item.agent_review.model}): ${item.agent_review.summary}`}
              className={`inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full text-[9.5px] font-medium border ${
                item.agent_review.verdict === "approve"
                  ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                  : item.agent_review.verdict === "ignore"
                    ? "bg-zinc-600/20 border-zinc-500/35 text-zinc-400"
                    : "bg-amber-500/15 border-amber-500/35 text-amber-300"
              }`}
            >
              <Bot className="w-2.5 h-2.5" />
              {item.agent_review.verdict === "approve"
                ? "AI通过"
                : item.agent_review.verdict === "ignore"
                  ? "AI忽略"
                  : "AI待复核"}
            </span>
          )}

          {item.dimension_changed && oldImg && newImg && (
            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-300 text-[10px] font-mono font-semibold">
              <AlertTriangle className="w-2.5 h-2.5" />
              {oldImg.width}×{oldImg.height}→{newImg.width}×{newImg.height}
            </span>
          )}

          {!item.dimension_changed && newImg && (
            <span className="text-[10px] font-mono text-text-muted">
              {newImg.width}×{newImg.height}
            </span>
          )}

          {item.lint_warnings.length > 0 && (
            <span
              title={item.lint_warnings.map((w) => w.message).join("\n")}
              className="inline-flex items-center gap-0.5 text-[10px] text-amber-400 font-medium"
            >
              <ShieldAlert className="w-3 h-3" />
              {item.lint_warnings.length}
            </span>
          )}

          {(item.asset_kind === "psd" || /\.(psd|psb)$/i.test(item.rel_path)) && (
            <span className="px-1.5 py-0.2 rounded bg-sky-500/20 text-sky-300 text-[9.5px] font-semibold">
              PSD
            </span>
          )}

          {item.new_storage_state === "metadata_only" && (
            <span className="px-1.5 py-0.2 rounded bg-violet-500/15 text-violet-300 text-[9.5px]">
              仅元数据
            </span>
          )}

          <span className="ml-auto text-[10px] text-text-muted font-mono">
            {formatBytes(item.new_size ?? item.old_size ?? 0)}
          </span>
        </div>
      </div>
    </div>
  );
};

const DiffGridCard: React.FC<{
  item: DiffItem;
  selected: boolean;
  checked: boolean;
  onSelect: () => void;
  onToggleCheck: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}> = ({ item, selected, checked, onSelect, onToggleCheck, onContextMenu }) => {
  const ct = CHANGE_BADGE[item.change_type];
  const st = STATUS_BADGE[item.review_status];
  const thumbKey = item.new_thumb_key ?? item.old_thumb_key;
  const fileName = item.rel_path.split("/").pop() || item.rel_path;
  const newImg = item.new_meta?.image;

  return (
    <div
      onClick={onSelect}
      onContextMenu={onContextMenu}
      className={`rounded-xl border overflow-hidden transition cursor-pointer flex flex-col ${
        selected
          ? "bg-bg-elevated border-indigo-500/70 ring-1 ring-indigo-500/40"
          : "bg-bg-surface/70 border-border-subtle hover:border-border-strong"
      }`}
    >
      <div className="relative h-28 checkerboard-bg flex items-center justify-center p-2">
        <input
          type="checkbox"
          checked={checked}
          onClick={(e) => e.stopPropagation()}
          onChange={onToggleCheck}
          className="absolute top-2 left-2 accent-indigo-500 z-10"
        />
        <span className={`absolute top-2 right-2 px-1.5 py-0.5 rounded text-[9.5px] font-semibold border ${ct.cls}`}>
          {ct.label}
        </span>
        {item.dimension_changed && (
          <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[9.5px] font-semibold flex items-center gap-0.5">
            <AlertTriangle className="w-2.5 h-2.5" />
            尺寸变化
          </span>
        )}
        {!item.dimension_changed &&
          (item.asset_kind === "psd" || /\.(psd|psb)$/i.test(item.rel_path)) && (
            <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-sky-600/90 text-white text-[9.5px] font-bold">
              PSD
            </span>
          )}
        {thumbKey ? (
          <img
            src={thumbUrl(thumbKey)}
            alt={fileName}
            loading="lazy"
            decoding="async"
            className="max-w-full max-h-full object-contain"
          />
        ) : (
          <FileQuestion className="w-8 h-8 text-text-muted" />
        )}
      </div>
      <div className="p-2 space-y-1">
        <div className="text-[11px] font-medium text-text-primary truncate" title={item.rel_path}>
          {fileName}
        </div>
        <div className="flex items-center justify-between gap-1">
          <span className={`px-1.5 py-0.2 rounded-full text-[9.5px] border ${st.cls}`}>
            {st.label}
          </span>
          <span className="text-[10px] font-mono text-text-muted">
            {newImg ? `${newImg.width}×${newImg.height}` : formatBytes(item.new_size ?? item.old_size ?? 0)}
          </span>
        </div>
      </div>
    </div>
  );
};
