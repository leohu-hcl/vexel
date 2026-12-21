import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  CheckCheck,
  CheckSquare,
  Copy,
  Eye,
  Folder,
  GitCompare,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  X,
} from "lucide-react";
import {
  Button,
  Checkbox,
  Input,
  Kbd,
  SegmentedControl,
  Select,
  StatusPill,
  Textarea,
  type StatusTone,
} from "@vexel/ui-kit";
import type { PluginContext, WorkspaceConfig } from "@vexel/sdk";
import type { ReviewListResult, ReviewQueueItem, ReviewStatus } from "@vexel/contracts/review";
import {
  emitReviewLocalUpdates,
  onReviewLocalUpdates,
  type ReviewRecordUpdate,
} from "./reviewEvents";

interface UndoEntry {
  relPath: string;
  contentHash: string;
  prevStatus: ReviewStatus;
  prevNote: string;
}

const STATUS_META: Record<ReviewStatus, { label: string; tone: StatusTone }> = {
  pending: { label: "待审核", tone: "pending" },
  approved: { label: "已放行", tone: "approved" },
  rejected: { label: "需返修", tone: "rejected" },
  synced: { label: "已同步", tone: "synced" },
  ignored: { label: "已忽略", tone: "neutral" },
};

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function itemKey(item: { relPath: string; contentHash: string }): string {
  return `${item.relPath}\0${item.contentHash}`;
}

function recomputeStats(items: ReviewQueueItem[]): ReviewListResult["stats"] {
  let pending = 0;
  let approved = 0;
  let rejected = 0;
  let synced = 0;
  let ignored = 0;
  for (const it of items) {
    switch (it.status) {
      case "pending":
        pending++;
        break;
      case "approved":
        approved++;
        break;
      case "rejected":
        rejected++;
        break;
      case "synced":
        synced++;
        break;
      case "ignored":
        ignored++;
        break;
    }
  }
  return { total: items.length, pending, approved, rejected, synced, ignored };
}

function patchQueueData(
  prev: ReviewListResult | null,
  records: ReviewRecordUpdate[],
): ReviewListResult | null {
  if (!prev || records.length === 0) return prev;
  const byExact = new Map<string, ReviewRecordUpdate>();
  const byPath = new Map<string, ReviewRecordUpdate>();
  for (const rec of records) {
    byExact.set(itemKey(rec), rec);
    byPath.set(rec.relPath, rec);
  }
  let changed = false;
  const nextItems = prev.items.map((it) => {
    const hit = byExact.get(itemKey(it)) ?? byPath.get(it.relPath);
    if (!hit) return it;
    if (
      it.status === hit.status &&
      it.humanNote === hit.humanNote &&
      it.actor === hit.actor &&
      it.updatedMs === hit.updatedMs
    ) {
      return it;
    }
    changed = true;
    return {
      ...it,
      status: hit.status,
      humanNote: hit.humanNote,
      consumerNote: hit.consumerNote ?? it.consumerNote,
      actor: hit.actor,
      updatedMs: hit.updatedMs,
    };
  });
  if (!changed) return prev;
  return {
    ...prev,
    items: nextItems,
    stats: recomputeStats(nextItems),
  };
}

interface QueueRowProps {
  item: ReviewQueueItem;
  idx: number;
  active: boolean;
  checked: boolean;
  thumbUrl: string | null;
  onSelect: (idx: number) => void;
  onDoubleClick: (item: ReviewQueueItem) => void;
  onToggleCheck: (idx: number, shiftKey: boolean) => void;
  onContextMenu: (e: React.MouseEvent, item: ReviewQueueItem, idx: number) => void;
}

const QueueRow = memo(function QueueRow({
  item,
  idx,
  active,
  checked,
  thumbUrl,
  onSelect,
  onDoubleClick,
  onToggleCheck,
  onContextMenu,
}: QueueRowProps) {
  const meta = STATUS_META[item.status];
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(idx)}
      onDoubleClick={() => onDoubleClick(item)}
      onContextMenu={(e) => onContextMenu(e, item, idx)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onSelect(idx);
      }}
      className={`h-[68px] w-full px-2.5 border-b border-vx-line text-left flex items-center gap-2 cursor-pointer transition-colors select-none ${
        active
          ? "bg-vx-studio/16"
          : checked
            ? "bg-vx-studio/[0.08] hover:bg-vx-studio/[0.12]"
            : "hover:bg-white/[0.03]"
      }`}
    >
      <button
        type="button"
        aria-label={checked ? "取消勾选" : "勾选条目"}
        onClick={(e) => {
          e.stopPropagation();
          onToggleCheck(idx, e.shiftKey);
        }}
        className={`w-5 h-5 rounded-[4px] flex items-center justify-center shrink-0 cursor-pointer transition-colors ${
          checked ? "text-vx-studio" : "text-vx-ink-muted hover:text-vx-ink"
        }`}
      >
        {checked ? <CheckSquare className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
      </button>

      <div className="w-9 h-9 rounded-[4px] border border-vx-line bg-vx-surface overflow-hidden shrink-0 flex items-center justify-center">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt=""
            loading="lazy"
            decoding="async"
            className="w-full h-full object-contain"
          />
        ) : (
          <span className="vx-mono text-[9px] text-vx-ink-muted uppercase">
            {item.relPath.split(".").pop()?.slice(0, 4) ?? "FILE"}
          </span>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-1.5">
          <span className="text-[12px] text-vx-ink truncate font-medium" title={item.relPath}>
            {item.relPath}
          </span>
          <StatusPill tone={meta.tone} className="shrink-0">
            {meta.label}
          </StatusPill>
        </div>
        <div className="flex items-center justify-between gap-2 mt-0.5 text-[10.5px] vx-mono text-vx-ink-muted">
          <span className="truncate">
            {item.asset.width && item.asset.height
              ? `${item.asset.width}×${item.asset.height}`
              : item.change}{" "}
            · {formatBytes(item.asset.sizeBytes)}
          </span>
          {item.actor !== "none" && <span className="shrink-0">by {item.actor}</span>}
        </div>
        {item.humanNote && (
          <div className="text-[10.5px] text-vx-ink-soft truncate mt-0.5" title={item.humanNote}>
            {item.humanNote}
          </div>
        )}
      </div>
    </div>
  );
});

export function ReviewGateTab({
  ctx,
  workspace,
}: {
  ctx: PluginContext;
  workspace: WorkspaceConfig;
}) {
  const hasSnapshots = Boolean(workspace.versionProvider);
  const [sourceMode, setSourceMode] = useState<"live" | "diff">(hasSnapshots ? "diff" : "live");
  const [statusFilter, setStatusFilter] = useState<"all" | ReviewStatus>("all");
  const [dirFilter, setDirFilter] = useState<string>("__all__");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<ReviewListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [noteDraft, setNoteDraft] = useState("");
  const [batchNote, setBatchNote] = useState("");
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [saving, setSaving] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoEntry[][]>([]);
  const [lastExternalSync, setLastExternalSync] = useState<string | null>(null);
  const [queueOpen, setQueueOpen] = useState(true);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const filteredItemsRef = useRef<ReviewQueueItem[]>([]);
  const lastCheckedIdxRef = useRef<number | null>(null);
  const userPickedModeRef = useRef(false);
  const skipNextLoadRef = useRef(false);

  useEffect(() => {
    userPickedModeRef.current = false;
    setDirFilter("__all__");
    setCheckedKeys(new Set());
    lastCheckedIdxRef.current = null;
    setSelectedIdx(0);
    setSourceMode(workspace.versionProvider ? "diff" : "live");
  }, [workspace.id, workspace.versionProvider]);

  const applyLocalPatches = useCallback((records: ReviewRecordUpdate[]) => {
    setData((prev) => patchQueueData(prev, records));
  }, []);

  const loadQueue = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const payload =
          sourceMode === "diff" && workspace.versionProvider
            ? { workspaceId: workspace.id, fromRev: "baseline", toRev: "latest" }
            : { workspaceId: workspace.id };
        const res = await ctx.host.call<ReviewListResult>("review", "list", payload);

        // If workspace only has its initial baseline snapshot (e.g. diff:r001->r001),
        // automatically show the full snapshot on initial load instead of an empty screen.
        if (sourceMode === "diff" && res.items.length === 0 && !userPickedModeRef.current) {
          const diffPair = res.scope.startsWith("diff:") ? res.scope.slice(5).split("->") : null;
          if (diffPair && diffPair.length === 2 && diffPair[0] === diffPair[1]) {
            const fullRes = await ctx.host.call<ReviewListResult>("review", "list", {
              workspaceId: workspace.id,
            });
            setData(fullRes);
            skipNextLoadRef.current = true;
            setSourceMode("live");
            return;
          }
        }
        setData(res);
      } catch (err) {
        if (sourceMode === "diff") {
          try {
            const fallback = await ctx.host.call<ReviewListResult>("review", "list", {
              workspaceId: workspace.id,
            });
            setData(fallback);
            skipNextLoadRef.current = true;
            setSourceMode("live");
          } catch (e2) {
            if (!silent) ctx.host.toast("error", `加载审核队列失败: ${String(e2)}`);
          }
        } else if (!silent) {
          ctx.host.toast("error", `加载审核队列失败: ${String(err)}`);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [ctx, workspace.id, workspace.versionProvider, sourceMode],
  );

  useEffect(() => {
    if (skipNextLoadRef.current) {
      skipNextLoadRef.current = false;
      return;
    }
    void loadQueue();
  }, [loadQueue]);

  // Listen to 3s SQLite PRAGMA data_version external changes (e.g. vexel-cli)
  useEffect(() => {
    const sub = ctx.host.onEvent<{ timestampMs?: number }>("vexel:review-external-change", () => {
      setLastExternalSync(new Date().toLocaleTimeString());
      void loadQueue(true);
    });
    return () => sub.dispose();
  }, [ctx, loadQueue]);

  // Instant in-memory sync with ReviewInspectorPanel via host EventBus (zero IPC round-trip)
  useEffect(() => {
    const sub = onReviewLocalUpdates(ctx, ({ workspaceId, records }) => {
      if (workspaceId === workspace.id) {
        applyLocalPatches(records);
      }
    });
    return () => sub.dispose();
  }, [ctx, workspace.id, applyLocalPatches]);

  // Compute unique folder hierarchy prefixes with recursive item counts
  const folderOptions = useMemo(() => {
    const items = data?.items ?? [];
    const counts = new Map<string, number>();
    let rootCount = 0;
    for (const it of items) {
      const normalized = it.relPath.replace(/\\/g, "/");
      const slashIdx = normalized.indexOf("/");
      if (slashIdx === -1) {
        rootCount++;
        continue;
      }
      const parts = normalized.split("/");
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        counts.set(acc, (counts.get(acc) ?? 0) + 1);
      }
    }
    const sorted = Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    return { total: items.length, rootCount, folders: sorted };
  }, [data?.items]);

  const filteredItems = useMemo(() => {
    const list = data?.items ?? [];
    const q = search.trim().toLowerCase();
    return list.filter((it) => {
      if (statusFilter !== "all" && it.status !== statusFilter) return false;
      if (dirFilter === "__root__") {
        if (it.relPath.includes("/")) return false;
      } else if (dirFilter !== "__all__") {
        if (!it.relPath.startsWith(`${dirFilter}/`)) return false;
      }
      if (q && !it.relPath.toLowerCase().includes(q) && !it.humanNote.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data?.items, statusFilter, dirFilter, search]);

  const safeIdx = Math.min(selectedIdx, Math.max(0, filteredItems.length - 1));
  const current: ReviewQueueItem | null = filteredItems[safeIdx] ?? null;
  filteredItemsRef.current = filteredItems;

  const rowVirtualizer = useVirtualizer({
    count: filteredItems.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 68,
    overscan: 6,
  });

  // Keep keyboard-navigated row visible inside the virtualized list
  useEffect(() => {
    if (filteredItems.length > 0) {
      rowVirtualizer.scrollToIndex(safeIdx, { align: "auto" });
    }
  }, [safeIdx, filteredItems.length, rowVirtualizer]);

  // Sync draft note when focused item or its persisted note changes
  useEffect(() => {
    setNoteDraft(current?.humanNote ?? "");
  }, [current?.relPath, current?.contentHash, current?.humanNote]);

  // Notify host selection only when focused asset identity actually changes
  useEffect(() => {
    if (current) {
      ctx.host.selection.setAsset(current.asset);
    }
  }, [ctx, current?.relPath, current?.contentHash]);

  const checkedItems = useMemo(() => {
    if (checkedKeys.size === 0) return [];
    const list = data?.items ?? [];
    return list.filter((it) => checkedKeys.has(itemKey(it)));
  }, [data?.items, checkedKeys]);

  const visibleCheckedCount = useMemo(() => {
    if (checkedKeys.size === 0) return 0;
    let count = 0;
    for (const it of filteredItems) {
      if (checkedKeys.has(itemKey(it))) count++;
    }
    return count;
  }, [filteredItems, checkedKeys]);

  const allVisibleChecked =
    filteredItems.length > 0 && visibleCheckedCount === filteredItems.length;

  const handleToggleCheck = useCallback(
    (idx: number, shiftKey: boolean) => {
      const target = filteredItems[idx];
      if (!target) return;
      const key = itemKey(target);
      setCheckedKeys((prev) => {
        const next = new Set(prev);
        const shouldSelect = !next.has(key);
        if (shiftKey && lastCheckedIdxRef.current !== null) {
          const lo = Math.min(lastCheckedIdxRef.current, idx);
          const hi = Math.max(lastCheckedIdxRef.current, idx);
          for (let i = lo; i <= hi; i++) {
            const it = filteredItems[i];
            if (!it) continue;
            const k = itemKey(it);
            if (shouldSelect) next.add(k);
            else next.delete(k);
          }
        } else {
          if (shouldSelect) next.add(key);
          else next.delete(key);
        }
        return next;
      });
      lastCheckedIdxRef.current = idx;
    },
    [filteredItems],
  );

  const handleToggleSelectAllVisible = useCallback(() => {
    if (filteredItems.length === 0) return;
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (allVisibleChecked) {
        for (const it of filteredItems) next.delete(itemKey(it));
      } else {
        for (const it of filteredItems) next.add(itemKey(it));
      }
      return next;
    });
  }, [filteredItems, allVisibleChecked]);

  const handleSelectVisiblePending = useCallback(() => {
    const next = new Set<string>();
    for (const it of filteredItems) {
      if (it.status === "pending") {
        next.add(itemKey(it));
      }
    }
    setCheckedKeys(next);
    if (next.size === 0) {
      ctx.host.toast("info", "当前筛选范围内没有「待审核」条目");
    }
  }, [filteredItems, ctx]);

  const applyStatus = useCallback(
    async (
      item: ReviewQueueItem,
      nextStatus: ReviewStatus,
      customNote?: string,
      recordUndo = true,
    ) => {
      setSaving(true);
      try {
        const noteToSave = customNote !== undefined ? customNote : noteDraft;
        const saved = await ctx.host.call<ReviewRecordUpdate>("review", "set", {
          workspaceId: workspace.id,
          relPath: item.relPath,
          contentHash: item.contentHash,
          status: nextStatus,
          humanNote: noteToSave,
          actor: "human",
        });
        if (recordUndo) {
          setUndoStack((prev) => [
            ...prev.slice(-24),
            [
              {
                relPath: item.relPath,
                contentHash: item.contentHash,
                prevStatus: item.status,
                prevNote: item.humanNote,
              },
            ],
          ]);
        }
        applyLocalPatches([saved]);
        emitReviewLocalUpdates(ctx, workspace.id, [saved]);
        if (recordUndo && autoAdvance && statusFilter === "all") {
          setSelectedIdx((i) => Math.min(i + 1, Math.max(0, filteredItems.length - 1)));
        }
      } catch (err) {
        ctx.host.toast("error", `更新状态失败: ${String(err)}`);
      } finally {
        setSaving(false);
      }
    },
    [
      ctx,
      workspace.id,
      noteDraft,
      applyLocalPatches,
      autoAdvance,
      statusFilter,
      filteredItems.length,
    ],
  );

  const applyBatchStatus = useCallback(
    async (targetItems: ReviewQueueItem[], nextStatus: ReviewStatus, sharedNote?: string) => {
      if (targetItems.length === 0) return;
      setSaving(true);
      try {
        const trimmedShared = sharedNote?.trim();
        const payloadItems = targetItems.map((it) => ({
          relPath: it.relPath,
          contentHash: it.contentHash,
          status: nextStatus,
          ...(trimmedShared ? { humanNote: trimmedShared } : {}),
        }));
        const updated = await ctx.host.call<ReviewRecordUpdate[]>("review", "batchSet", {
          workspaceId: workspace.id,
          items: payloadItems,
          actor: "human",
        });
        setUndoStack((prev) => [
          ...prev.slice(-24),
          targetItems.map((it) => ({
            relPath: it.relPath,
            contentHash: it.contentHash,
            prevStatus: it.status,
            prevNote: it.humanNote,
          })),
        ]);
        applyLocalPatches(updated);
        emitReviewLocalUpdates(ctx, workspace.id, updated);
        setCheckedKeys(new Set());
        lastCheckedIdxRef.current = null;
        setBatchNote("");
        ctx.host.toast(
          "success",
          `已批量更新 ${updated.length} 项 → ${STATUS_META[nextStatus].label}`,
        );
      } catch (err) {
        ctx.host.toast("error", `批量更新状态失败: ${String(err)}`);
      } finally {
        setSaving(false);
      }
    },
    [ctx, workspace.id, applyLocalPatches],
  );

  const handleUndo = useCallback(async () => {
    const lastBatch = undoStack[undoStack.length - 1];
    if (!lastBatch || lastBatch.length === 0) return;
    setUndoStack((prev) => prev.slice(0, -1));
    setSaving(true);
    try {
      const updated = await ctx.host.call<ReviewRecordUpdate[]>("review", "batchSet", {
        workspaceId: workspace.id,
        items: lastBatch.map((entry) => ({
          relPath: entry.relPath,
          contentHash: entry.contentHash,
          status: entry.prevStatus,
          humanNote: entry.prevNote,
        })),
        actor: "human",
      });
      applyLocalPatches(updated);
      emitReviewLocalUpdates(ctx, workspace.id, updated);
      ctx.host.toast(
        "info",
        lastBatch.length === 1
          ? `已撤销 ${lastBatch[0].relPath} 的门禁操作`
          : `已批量撤销 ${lastBatch.length} 项门禁操作`,
      );
    } catch (err) {
      ctx.host.toast("error", `撤销失败: ${String(err)}`);
    } finally {
      setSaving(false);
    }
  }, [ctx, workspace.id, undoStack, applyLocalPatches]);

  // Keyboard review workflow: J / K / A / R / S / Ctrl+Z (guarded when tab is hidden or dialog open)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      if (ctx.host.isOverlayOpen()) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !inInput) {
        e.preventDefault();
        void handleUndo();
        return;
      }
      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;

      const k = e.key.toLowerCase();
      if (k === "j") {
        e.preventDefault();
        setSelectedIdx((i) => Math.min(i + 1, Math.max(0, filteredItems.length - 1)));
      } else if (k === "k") {
        e.preventDefault();
        setSelectedIdx((i) => Math.max(0, i - 1));
      } else if (k === "a" && current) {
        e.preventDefault();
        void applyStatus(current, "approved");
      } else if (k === "r" && current) {
        e.preventDefault();
        void applyStatus(current, "rejected");
      } else if (k === "s" && current) {
        e.preventDefault();
        void applyStatus(current, "synced");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filteredItems.length, current, applyStatus, handleUndo]);

  const openInStage = useCallback(
    (item: ReviewQueueItem) => {
      if (item.oldAsset) {
        ctx.host.selection.openCompare({
          left: item.oldAsset,
          right: item.asset,
          leftLabel: "基线旧版",
          rightLabel: "当前版本",
          title: item.relPath,
        });
      } else {
        ctx.host.selection.openInspect(
          item.asset,
          filteredItemsRef.current.map((it) => it.asset),
        );
      }
    },
    [ctx],
  );

  const handleRowContextMenu = useCallback(
    (e: React.MouseEvent, item: ReviewQueueItem, idx: number) => {
      e.preventDefault();
      e.stopPropagation();
      setSelectedIdx(idx);
      ctx.host.showContextMenu(e.clientX, e.clientY, [
        { type: "header", label: item.relPath },
        {
          label: "放行",
          shortcut: "A",
          icon: <Check className="w-3.5 h-3.5 text-vx-ok" />,
          onClick: () => void applyStatus(item, "approved", item.humanNote),
        },
        {
          label: "打回返修",
          shortcut: "R",
          icon: <X className="w-3.5 h-3.5 text-vx-danger" />,
          onClick: () => void applyStatus(item, "rejected", item.humanNote),
        },
        {
          label: "标为已同步",
          shortcut: "S",
          icon: <CheckCheck className="w-3.5 h-3.5 text-vx-studio" />,
          onClick: () => void applyStatus(item, "synced", item.humanNote),
        },
        {
          label: "忽略",
          onClick: () => void applyStatus(item, "ignored", item.humanNote),
        },
        {
          label: "重置为待审核",
          onClick: () => void applyStatus(item, "pending", item.humanNote),
        },
        { type: "separator" },
        {
          label: item.oldAsset ? "进入 4 模式视觉 Diff" : "在专业舞台检视",
          icon: item.oldAsset ? (
            <GitCompare className="w-3.5 h-3.5 text-vx-studio" />
          ) : (
            <Eye className="w-3.5 h-3.5 text-vx-studio" />
          ),
          onClick: () => openInStage(item),
        },
        {
          label: "复制相对路径",
          icon: <Copy className="w-3.5 h-3.5 text-vx-ink-muted" />,
          onClick: () => {
            if (navigator.clipboard?.writeText) {
              void navigator.clipboard
                .writeText(item.relPath)
                .then(() => ctx.host.toast("success", `已复制路径：${item.relPath}`))
                .catch(() => ctx.host.toast("error", "写入剪贴板失败"));
            }
          },
        },
      ]);
    },
    [ctx, applyStatus, openInStage],
  );

  const stats = data?.stats;

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col">
      {/* Top toolbar */}
      <div className="px-4 py-2 border-b border-vx-line bg-vx-rail/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            size="sm"
            variant="ghost"
            title={queueOpen ? "折叠审核队列" : "展开审核队列"}
            icon={
              queueOpen ? (
                <PanelLeftClose className="w-3.5 h-3.5" />
              ) : (
                <PanelLeftOpen className="w-3.5 h-3.5" />
              )
            }
            onClick={() => setQueueOpen((v) => !v)}
          />
          {hasSnapshots && (
            <SegmentedControl
              value={sourceMode}
              onChange={(next) => {
                userPickedModeRef.current = true;
                setCheckedKeys(new Set());
                setDirFilter("__all__");
                setSelectedIdx(0);
                setSourceMode(next);
              }}
              options={[
                { value: "diff", label: "基线 Diff" },
                { value: "live", label: "当前全量" },
              ]}
            />
          )}
          <div className="flex items-center gap-1 flex-wrap">
            {(
              [
                ["all", `全部 ${stats?.total ?? 0}`],
                ["pending", `待审 ${stats?.pending ?? 0}`],
                ["approved", `放行 ${stats?.approved ?? 0}`],
                ["rejected", `返修 ${stats?.rejected ?? 0}`],
                ["synced", `已同步 ${stats?.synced ?? 0}`],
                ["ignored", `忽略 ${stats?.ignored ?? 0}`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setStatusFilter(key);
                  setSelectedIdx(0);
                }}
                className={`h-6 px-2 rounded-[6px] text-[11px] vx-mono whitespace-nowrap cursor-pointer transition-colors ${
                  statusFilter === key
                    ? "bg-vx-studio/20 text-vx-ink border border-vx-studio/45"
                    : "text-vx-ink-soft hover:bg-white/[0.05] border border-transparent"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {lastExternalSync && (
            <span className="text-[11px] vx-mono text-vx-ok whitespace-nowrap">
              WAL 实时同步 {lastExternalSync}
            </span>
          )}

          {/* Directory prefix filter */}
          {folderOptions.folders.length > 0 && (
            <Select
              value={dirFilter}
              onChange={(e) => {
                setDirFilter(e.target.value);
                setSelectedIdx(0);
              }}
              leadingIcon={<Folder className="w-3.5 h-3.5" />}
              title="按目录筛选后可一键全选并批量审核"
              wrapperClassName="max-w-[200px]"
              className="text-[11.5px]"
            >
              <option value="__all__">全部目录 ({folderOptions.total})</option>
              {folderOptions.rootCount > 0 && (
                <option value="__root__">/ 根目录 ({folderOptions.rootCount})</option>
              )}
              {folderOptions.folders.map(([dir, count]) => (
                <option key={dir} value={dir}>
                  {dir} ({count})
                </option>
              ))}
            </Select>
          )}

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-vx-ink-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setSelectedIdx(0);
              }}
              placeholder="筛选路径或备注…"
              className="pl-7 w-[170px]"
            />
          </div>

          <Button
            size="sm"
            variant="ghost"
            disabled={undoStack.length === 0 || saving}
            icon={<RotateCcw className="w-3.5 h-3.5" />}
            onClick={() => void handleUndo()}
          >
            撤销 ({undoStack.length})
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={loading}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />}
            onClick={() => void loadQueue()}
          >
            刷新
          </Button>
        </div>
      </div>

      {/* Contextual Batch Action Bar (appears whenever >=1 item is checked) */}
      {checkedItems.length > 0 && (
        <div className="px-4 py-2 border-b border-vx-studio/35 bg-vx-studio/[0.11] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="text-[12px] font-medium text-vx-ink whitespace-nowrap">
              已勾选 <span className="vx-mono text-vx-studio font-semibold">{checkedItems.length}</span> 项
            </span>
            <Input
              value={batchNote}
              onChange={(e) => setBatchNote(e.target.value)}
              placeholder="可选：统一追加/覆盖备注（留空保留各条原备注）…"
              className="w-[260px] h-7 text-[11.5px]"
            />
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Button
              size="sm"
              variant="primary"
              disabled={saving}
              icon={<Check className="w-3.5 h-3.5" />}
              onClick={() => void applyBatchStatus(checkedItems, "approved", batchNote)}
            >
              批量放行 ({checkedItems.length})
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={saving}
              icon={<X className="w-3.5 h-3.5" />}
              onClick={() => void applyBatchStatus(checkedItems, "rejected", batchNote)}
            >
              批量返修
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={saving}
              icon={<CheckCheck className="w-3.5 h-3.5" />}
              onClick={() => void applyBatchStatus(checkedItems, "synced", batchNote)}
            >
              批量已同步
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void applyBatchStatus(checkedItems, "ignored", batchNote)}
            >
              批量忽略
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void applyBatchStatus(checkedItems, "pending", batchNote)}
            >
              重置待审
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setCheckedKeys(new Set());
                lastCheckedIdxRef.current = null;
              }}
            >
              取消勾选
            </Button>
          </div>
        </div>
      )}

      {/* Main split pane */}
      <div className="flex-1 min-h-0 flex">
        {/* Left virtualized queue list */}
        {queueOpen && (
        <div className="w-[336px] shrink-0 border-r border-vx-line flex flex-col min-h-0 bg-vx-rail/45">
          {/* Batch selection sub-header */}
          <div className="px-2.5 py-1.5 border-b border-vx-line bg-vx-rail/50 flex items-center justify-between gap-2 shrink-0 text-[11px]">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleToggleSelectAllVisible}
                disabled={filteredItems.length === 0}
                className="inline-flex items-center gap-1.5 text-vx-ink-soft hover:text-vx-ink disabled:opacity-40 cursor-pointer whitespace-nowrap"
              >
                {allVisibleChecked ? (
                  <CheckSquare className="w-3.5 h-3.5 text-vx-studio" />
                ) : (
                  <Square className="w-3.5 h-3.5" />
                )}
                <span>全选当前 ({filteredItems.length})</span>
              </button>
              <button
                type="button"
                onClick={handleSelectVisiblePending}
                disabled={filteredItems.length === 0}
                className="px-1.5 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.08] text-vx-ink-soft hover:text-vx-ink disabled:opacity-40 cursor-pointer whitespace-nowrap"
              >
                仅选待审
              </button>
            </div>
            <span className="text-[10px] text-vx-ink-muted whitespace-nowrap">
              {visibleCheckedCount > 0 ? `当前已选 ${visibleCheckedCount}` : "Shift 连选"}
            </span>
          </div>

          {/* Virtual scroll body */}
          <div ref={listScrollRef} className="flex-1 min-h-0 overflow-y-auto">
            {filteredItems.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-vx-ink-muted flex flex-col items-center gap-2.5">
                <span>
                  {loading
                    ? "正在读取工作区资产…"
                    : sourceMode === "diff"
                      ? "当前基线与最新版本一致，暂无增量变更"
                      : "当前筛选条件下暂无条目"}
                </span>
                {!loading && sourceMode === "diff" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      userPickedModeRef.current = true;
                      setSourceMode("live");
                    }}
                  >
                    切换至「当前全量」审核全部资产
                  </Button>
                )}
              </div>
            ) : (
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  width: "100%",
                  position: "relative",
                }}
              >
                {rowVirtualizer.getVirtualItems().map((vRow) => {
                  const item = filteredItems[vRow.index];
                  if (!item) return null;
                  const key = itemKey(item);
                  const isVisual = item.asset.kind === "image" || item.asset.kind === "psd";
                  const thumbUrl = isVisual
                    ? ctx.host.assetUrl("thumb", item.asset.assetRef)
                    : null;
                  return (
                    <div
                      key={key}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                    >
                      <QueueRow
                        item={item}
                        idx={vRow.index}
                        active={vRow.index === safeIdx}
                        checked={checkedKeys.has(key)}
                        thumbUrl={thumbUrl}
                        onSelect={setSelectedIdx}
                        onDoubleClick={openInStage}
                        onToggleCheck={handleToggleCheck}
                        onContextMenu={handleRowContextMenu}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        )}

        {/* Right focus preview & keyboard gate controls */}
        <div className="flex-1 min-w-0 flex flex-col bg-vx-ground/90">
          {!current ? (
            <div className="flex-1 flex items-center justify-center text-[12px] text-vx-ink-muted">
              请选择左侧资产进入审核门禁（支持勾选批量审核，或 J / K 切换，A 放行，R 返修，S 已同步）
            </div>
          ) : (
            <>
              <div className="px-4 py-2.5 border-b border-vx-line flex items-center justify-between gap-3 shrink-0">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="vx-mono text-[12.5px] font-medium text-vx-ink truncate">
                      {current.relPath}
                    </span>
                    <StatusPill tone={STATUS_META[current.status].tone}>
                      {STATUS_META[current.status].label}
                    </StatusPill>
                    {current.change !== "live" && (
                      <span className="vx-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-vx-ink-soft uppercase shrink-0">
                        {current.change}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] vx-mono text-vx-ink-muted mt-0.5">
                    {current.asset.width && current.asset.height
                      ? `${current.asset.width}×${current.asset.height}px`
                      : "非位图"}{" "}
                    · {formatBytes(current.asset.sizeBytes)} · 作用域：{data?.scope}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={
                    current.oldAsset ? (
                      <GitCompare className="w-3.5 h-3.5" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )
                  }
                  onClick={() => openInStage(current)}
                >
                  {current.oldAsset ? "进入 4 模式视觉 Diff" : "在专业舞台检视"}
                </Button>
              </div>

              {/* Preview area */}
              <div className="flex-1 min-h-0 flex items-center justify-center p-5 overflow-hidden bg-[radial-gradient(rgba(255,255,255,0.04)_1px,transparent_1px)] [background-size:16px_16px]">
                {current.asset.kind === "image" || current.asset.kind === "psd" ? (
                  <img
                    src={ctx.host.assetUrl("preview", current.asset.assetRef)}
                    alt={current.relPath}
                    decoding="async"
                    className="max-w-full max-h-full object-contain rounded-none border border-vx-line-strong"
                  />
                ) : (
                  <div className="px-5 py-4 rounded-[8px] border border-vx-line bg-vx-rail text-[12px] text-vx-ink-soft">
                    该资源类型（{current.asset.mimeType}）可点击右上角在对应格式预览器中查看。
                  </div>
                )}
              </div>

              {/* Gate action & note bar */}
              <div className="p-3.5 border-t border-vx-line bg-vx-rail flex flex-col gap-2.5 shrink-0">
                <div className="flex items-start gap-2">
                  <Textarea
                    ref={noteRef}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    rows={2}
                    placeholder="填写审核意见、返修要求或九宫格备注（例如 [9-Slice Unity L=12 B=14 R=12 T=16]）…"
                    className="flex-1"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={saving}
                    onClick={() => void applyStatus(current, current.status, noteDraft, false)}
                  >
                    仅存备注
                  </Button>
                </div>

                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={saving}
                      icon={<Check className="w-3.5 h-3.5" />}
                      onClick={() => void applyStatus(current, "approved")}
                    >
                      放行 <Kbd>A</Kbd>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={saving}
                      icon={<X className="w-3.5 h-3.5" />}
                      onClick={() => void applyStatus(current, "rejected")}
                    >
                      打回返修 <Kbd>R</Kbd>
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={saving}
                      icon={<CheckCheck className="w-3.5 h-3.5" />}
                      onClick={() => void applyStatus(current, "synced")}
                    >
                      标为已同步 <Kbd>S</Kbd>
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => void applyStatus(current, "ignored")}
                    >
                      忽略
                    </Button>
                  </div>

                  <div className="flex items-center gap-3 text-[11px] text-vx-ink-muted">
                    <Checkbox
                      checked={autoAdvance}
                      onChange={setAutoAdvance}
                      label="审后自动下一条"
                      className="whitespace-nowrap"
                    />
                    <span className="whitespace-nowrap">
                      <Kbd>J</Kbd>/<Kbd>K</Kbd> 切换 · <Kbd>Ctrl+Z</Kbd> 撤销 ·{" "}
                      <span className="vx-mono">
                        {safeIdx + 1}/{filteredItems.length}
                      </span>
                    </span>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
