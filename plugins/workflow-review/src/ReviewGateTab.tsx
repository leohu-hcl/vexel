import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCheck,
  Eye,
  GitCompare,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { Button, Input, Kbd, SegmentedControl, StatusPill, type StatusTone } from "@vexel/ui-kit";
import type {
  PluginContext,
  ReviewListResult,
  ReviewQueueItem,
  ReviewStatus,
  WorkspaceConfig,
} from "@vexel/sdk";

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
  const [search, setSearch] = useState("");
  const [data, setData] = useState<ReviewListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [noteDraft, setNoteDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [lastExternalSync, setLastExternalSync] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setSourceMode(workspace.versionProvider ? "diff" : "live");
  }, [workspace.id, workspace.versionProvider]);

  const loadQueue = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const payload =
          sourceMode === "diff" && workspace.versionProvider
            ? { workspaceId: workspace.id, fromRev: "baseline", toRev: "latest" }
            : { workspaceId: workspace.id };
        const res = await ctx.host.call<ReviewListResult>("review", "list", payload);
        setData(res);
      } catch (err) {
        if (sourceMode === "diff") {
          // Graceful fallback to live folder if workspace has no revisions yet
          try {
            const fallback = await ctx.host.call<ReviewListResult>("review", "list", {
              workspaceId: workspace.id,
            });
            setData(fallback);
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
    void loadQueue();
  }, [loadQueue]);

  // Listen to 3s WAL external changes written by `vexel-cli`
  useEffect(() => {
    const sub = ctx.host.onEvent<{ timestampMs?: number }>("vexel:review-external-change", () => {
      setLastExternalSync(new Date().toLocaleTimeString());
      void loadQueue(true);
    });
    return () => sub.dispose();
  }, [ctx, loadQueue]);

  const filteredItems = useMemo(() => {
    const list = data?.items ?? [];
    const q = search.trim().toLowerCase();
    return list.filter((it) => {
      if (statusFilter !== "all" && it.status !== statusFilter) return false;
      if (q && !it.relPath.toLowerCase().includes(q) && !it.humanNote.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data, statusFilter, search]);

  const safeIdx = Math.min(selectedIdx, Math.max(0, filteredItems.length - 1));
  const current: ReviewQueueItem | null = filteredItems[safeIdx] ?? null;

  useEffect(() => {
    setNoteDraft(current?.humanNote ?? "");
    if (current) {
      ctx.host.selection.setAsset(current.asset);
    }
  }, [current?.relPath, current?.contentHash, current?.humanNote]);

  const applyStatus = useCallback(
    async (item: ReviewQueueItem, nextStatus: ReviewStatus, customNote?: string, recordUndo = true) => {
      setSaving(true);
      try {
        const noteToSave = customNote !== undefined ? customNote : noteDraft;
        await ctx.host.call("review", "set", {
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
            {
              relPath: item.relPath,
              contentHash: item.contentHash,
              prevStatus: item.status,
              prevNote: item.humanNote,
            },
          ]);
        }
        await loadQueue(true);
      } catch (err) {
        ctx.host.toast("error", `更新状态失败: ${String(err)}`);
      } finally {
        setSaving(false);
      }
    },
    [ctx, workspace.id, noteDraft, loadQueue],
  );

  const handleUndo = useCallback(async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    setUndoStack((prev) => prev.slice(0, -1));
    try {
      await ctx.host.call("review", "set", {
        workspaceId: workspace.id,
        relPath: last.relPath,
        contentHash: last.contentHash,
        status: last.prevStatus,
        humanNote: last.prevNote,
        actor: "human",
      });
      ctx.host.toast("info", `已撤销 ${last.relPath} 的门禁操作`);
      await loadQueue(true);
    } catch (err) {
      ctx.host.toast("error", `撤销失败: ${String(err)}`);
    }
  }, [ctx, workspace.id, undoStack, loadQueue]);

  // Keyboard review workflow: J / K / A / R / S / Ctrl+Z
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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

  const openInStage = (item: ReviewQueueItem) => {
    if (item.oldAsset) {
      ctx.host.selection.openCompare({
        left: item.oldAsset,
        right: item.asset,
        leftLabel: "基线旧版",
        rightLabel: "当前版本",
        title: item.relPath,
      });
    } else {
      ctx.host.selection.openInspect(item.asset);
    }
  };

  const stats = data?.stats;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Top toolbar */}
      <div className="px-4 py-2.5 border-b border-vx-line bg-vx-rail/80 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          {hasSnapshots && (
            <SegmentedControl
              value={sourceMode}
              onChange={setSourceMode}
              options={[
                { value: "diff", label: "基线 Diff" },
                { value: "live", label: "当前全量" },
              ]}
            />
          )}
          <div className="flex items-center gap-1">
            {(
              [
                ["all", `全部 ${stats?.total ?? 0}`],
                ["pending", `待审 ${stats?.pending ?? 0}`],
                ["approved", `放行 ${stats?.approved ?? 0}`],
                ["rejected", `返修 ${stats?.rejected ?? 0}`],
                ["synced", `已同步 ${stats?.synced ?? 0}`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setStatusFilter(key);
                  setSelectedIdx(0);
                }}
                className={`h-6 px-2 rounded-[5px] text-[11px] vx-mono cursor-pointer transition-colors ${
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

        <div className="flex items-center gap-2">
          {lastExternalSync && (
            <span className="text-[11px] vx-mono text-vx-ok">
              WAL 实时同步 {lastExternalSync}
            </span>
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
              className="pl-7 w-[190px]"
            />
          </div>
          <Button
            size="sm"
            variant="ghost"
            disabled={undoStack.length === 0}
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

      {/* Main split pane */}
      <div className="flex-1 min-h-0 flex">
        {/* Left queue list */}
        <div className="w-[380px] shrink-0 border-r border-vx-line overflow-y-auto bg-vx-ground/60">
          {filteredItems.length === 0 ? (
            <div className="p-6 text-center text-[12px] text-vx-ink-muted">
              {loading ? "正在读取工作区资产…" : "当前筛选条件下暂无条目"}
            </div>
          ) : (
            filteredItems.map((item, idx) => {
              const active = idx === safeIdx;
              const meta = STATUS_META[item.status];
              return (
                <button
                  key={`${item.relPath}:${item.contentHash}`}
                  type="button"
                  onClick={() => setSelectedIdx(idx)}
                  onDoubleClick={() => openInStage(item)}
                  className={`w-full px-3 py-2 border-b border-vx-line text-left flex items-center gap-2.5 cursor-pointer transition-colors ${
                    active ? "bg-vx-studio/14" : "hover:bg-white/[0.03]"
                  }`}
                >
                  <div className="w-9 h-9 rounded-[5px] border border-vx-line bg-vx-surface overflow-hidden shrink-0 flex items-center justify-center">
                    {item.asset.kind === "image" || item.asset.kind === "psd" ? (
                      <img
                        src={ctx.host.assetUrl("thumb", item.asset.assetRef)}
                        alt=""
                        loading="lazy"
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
                      <span className="text-[12px] text-vx-ink truncate font-medium">
                        {item.relPath}
                      </span>
                      <StatusPill tone={meta.tone} className="shrink-0">
                        {meta.label}
                      </StatusPill>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5 text-[10.5px] vx-mono text-vx-ink-muted">
                      <span>
                        {item.asset.width && item.asset.height
                          ? `${item.asset.width}×${item.asset.height}`
                          : item.change}{" "}
                        · {formatBytes(item.asset.sizeBytes)}
                      </span>
                      {item.actor !== "none" && <span>by {item.actor}</span>}
                    </div>
                    {item.humanNote && (
                      <div className="text-[11px] text-vx-ink-soft truncate mt-0.5">
                        {item.humanNote}
                      </div>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Right focus preview & keyboard gate controls */}
        <div className="flex-1 min-w-0 flex flex-col bg-vx-ground/90">
          {!current ? (
            <div className="flex-1 flex items-center justify-center text-[12px] text-vx-ink-muted">
              请选择左侧资产进入审核门禁（支持 J / K 切换，A 放行，R 返修，S 已同步）
            </div>
          ) : (
            <>
              <div className="px-4 py-2.5 border-b border-vx-line flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="vx-mono text-[12.5px] font-medium text-vx-ink truncate">
                      {current.relPath}
                    </span>
                    <StatusPill tone={STATUS_META[current.status].tone}>
                      {STATUS_META[current.status].label}
                    </StatusPill>
                    {current.change !== "live" && (
                      <span className="vx-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-vx-ink-soft uppercase">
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
                    className="max-w-full max-h-full object-contain rounded-[4px] border border-vx-line shadow-lg"
                  />
                ) : (
                  <div className="px-5 py-4 rounded-[8px] border border-vx-line bg-vx-rail text-[12px] text-vx-ink-soft">
                    该资源类型（{current.asset.mimeType}）可点击右上角在对应格式预览器中查看。
                  </div>
                )}
              </div>

              {/* Gate action & note bar */}
              <div className="p-3.5 border-t border-vx-line bg-vx-rail flex flex-col gap-2.5">
                <div className="flex items-start gap-2">
                  <textarea
                    ref={noteRef}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    rows={2}
                    placeholder="填写审核意见、返修要求或九宫格备注（例如 [9-Slice Unity L=12 B=14 R=12 T=16]）…"
                    className="flex-1 rounded-[6px] border border-vx-line bg-vx-surface px-2.5 py-1.5 text-[12px] text-vx-ink placeholder:text-vx-ink-muted resize-none focus:outline-2 focus:outline-vx-studio"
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
                  <div className="flex items-center gap-2">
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

                  <div className="flex items-center gap-1.5 text-[11px] text-vx-ink-muted">
                    <Kbd>J</Kbd>/<Kbd>K</Kbd> 切换 · <Kbd>Ctrl+Z</Kbd> 撤销 ·{" "}
                    <span className="vx-mono">
                      {safeIdx + 1}/{filteredItems.length}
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
