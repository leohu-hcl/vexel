import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  Download,
  GitCompareArrows,
  History,
  Loader2,
  PanelLeft,
  Pin,
  RefreshCw,
  Search,
  Sparkles,
} from "lucide-react";
import { Button, EmptyState, Input, Select, StatusPill, ViewHeader } from "@vexel/ui-kit";
import type { DiffEntry, PluginContext, WorkspaceConfig } from "@vexel/sdk";
import type { RevisionSummary } from "@vexel/contracts/versioning";
import type {
  SnapshotCreateResult,
  SnapshotDiffResult,
  SnapshotScanPreview,
  SnapshotStats,
} from "./types";

type ChangeFilter = "all" | "modified" | "added" | "renamed" | "deleted" | "dim";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function isDimensionChanged(item: DiffEntry): boolean {
  const o = item.oldAsset;
  const n = item.newAsset;
  if (!o || !n) return false;
  return Boolean(o.width && n.width && (o.width !== n.width || o.height !== n.height));
}

export function VersioningView({ ctx }: { ctx: PluginContext }) {
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>(() => ctx.host.workspaces.list());
  const [activeWsId, setActiveWsId] = useState<string | null>(() => ctx.host.workspaces.activeId());

  const [revisions, setRevisions] = useState<RevisionSummary[]>([]);
  const [stats, setStats] = useState<SnapshotStats | null>(null);
  const [preview, setPreview] = useState<SnapshotScanPreview | null>(null);
  const [diffResult, setDiffResult] = useState<SnapshotDiffResult | null>(null);

  const [fromSel, setFromSel] = useState<string>("baseline");
  const [toSel, setToSel] = useState<string>("latest");
  const [filterKind, setFilterKind] = useState<ChangeFilter>("all");
  const [query, setQuery] = useState("");
  const [snapNote, setSnapNote] = useState("");

  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [hydratingPath, setHydratingPath] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [contribTick, setContribTick] = useState(0);

  useEffect(() => {
    const sync = () => {
      setWorkspaces(ctx.host.workspaces.list());
      setActiveWsId(ctx.host.workspaces.activeId());
    };
    const sub = ctx.host.workspaces.subscribe(sync);
    const subContrib = ctx.host.contributions.subscribe(() => setContribTick((t) => t + 1));
    void ctx.host.workspaces.refresh().then(sync);
    return () => {
      sub.dispose();
      subContrib.dispose();
    };
  }, [ctx]);

  const canMountWorkspace = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("workspace.mount");
  }, [contribTick, ctx]);

  const candidateWorkspaces = useMemo(
    () => workspaces.filter((w) => w.sourceKind !== "adhoc"),
    [workspaces],
  );

  const activeWs = useMemo(
    () =>
      candidateWorkspaces.find((w) => w.id === activeWsId) ??
      candidateWorkspaces.find((w) => w.versionProvider === "snapshot") ??
      candidateWorkspaces[0] ??
      null,
    [candidateWorkspaces, activeWsId],
  );

  const isVersioned = activeWs?.versionProvider === "snapshot";

  const reloadAll = useCallback(
    async (wsId: string, nextFrom = fromSel, nextTo = toSel) => {
      setLoading(true);
      try {
        const [revs, st] = await Promise.all([
          ctx.host.call<RevisionSummary[]>("snapshot", "listRevisions", { workspaceId: wsId }),
          ctx.host.call<SnapshotStats>("snapshot", "stats", { workspaceId: wsId }),
        ]);
        setRevisions(revs);
        setStats(st);
        if (revs.length > 0) {
          const effFrom =
            revs.length === 1 && (nextFrom === "baseline" || nextFrom === "prev")
              ? "empty"
              : nextFrom;
          const diff = await ctx.host.call<SnapshotDiffResult>("snapshot", "diff", {
            workspaceId: wsId,
            fromRev: effFrom,
            toRev: nextTo,
          });
          setDiffResult(diff);
        } else {
          setDiffResult(null);
        }
      } catch (err) {
        ctx.host.toast("error", `加载快照时间轴失败: ${String(err)}`);
      } finally {
        setLoading(false);
      }
    },
    [ctx, fromSel, toSel],
  );

  useEffect(() => {
    setPreview(null);
    if (!activeWs || !isVersioned) {
      setRevisions([]);
      setDiffResult(null);
      setStats(null);
      return;
    }
    void reloadAll(activeWs.id, fromSel, toSel);
  }, [activeWs?.id, isVersioned, fromSel, toSel]);

  const handleAttachLocalSnapshot = async () => {
    if (!activeWs) return;
    setWorking(true);
    try {
      await ctx.host.call("snapshot", "attach", {
        workspaceId: activeWs.id,
        createInitialSnapshot: true,
        initialNote: "启用本地 CAS 快照（初始基线）",
      });
      await ctx.host.workspaces.refresh();
      ctx.host.workspaces.setActive(activeWs.id);
      ctx.host.toast("success", `已为「${activeWs.name}」启用本地 CAS 快照并生成 r001 基线`);
      await reloadAll(activeWs.id, "empty", "latest");
    } catch (err) {
      ctx.host.toast("error", `启用本地快照失败: ${String(err)}`);
    } finally {
      setWorking(false);
    }
  };

  const handleScanPreview = async () => {
    if (!activeWs) return;
    setWorking(true);
    try {
      const p = await ctx.host.call<SnapshotScanPreview>("snapshot", "preview", {
        workspaceId: activeWs.id,
        forceStrict: false,
      });
      setPreview(p);
      if (p.hasChanges) {
        ctx.host.toast(
          "info",
          `检测到变更：新增 ${p.added} / 修改 ${p.modified} / 重命名 ${p.renamed} / 删除 ${p.deleted}`,
        );
      } else {
        ctx.host.toast("success", "源目录与最新快照完全一致，暂无新增变更");
      }
    } catch (err) {
      ctx.host.toast("error", `扫描变更失败: ${String(err)}`);
    } finally {
      setWorking(false);
    }
  };

  const handleCreateSnapshot = async () => {
    if (!activeWs) return;
    setWorking(true);
    try {
      const res = await ctx.host.call<SnapshotCreateResult>("snapshot", "create", {
        workspaceId: activeWs.id,
        note: snapNote.trim() || "手动拍摄快照",
        triggerKind: "manual",
      });
      if (!res.created) {
        ctx.host.toast("info", "与最新快照相比无文件变化，跳过空快照");
      } else if (res.revision) {
        setSnapNote("");
        setPreview(null);
        ctx.host.toast(
          "success",
          `已生成快照 ${res.revision.id}（新增对象 ${res.newBlobs} / 去重复用 ${res.dedupBlobs}，${res.durationMs}ms）`,
        );
        await reloadAll(activeWs.id, fromSel, "latest");
      }
    } catch (err) {
      ctx.host.toast("error", `创建快照失败: ${String(err)}`);
    } finally {
      setWorking(false);
    }
  };

  const handleSetBaseline = async (revId: string) => {
    if (!activeWs) return;
    try {
      await ctx.host.call("snapshot", "setBaseline", { workspaceId: activeWs.id, revId });
      ctx.host.toast("success", `已将 ${revId} 锁定为当前基线`);
      await reloadAll(activeWs.id, fromSel, toSel);
    } catch (err) {
      ctx.host.toast("error", `设置基线失败: ${String(err)}`);
    }
  };

  const handleHydrate = async (item: DiffEntry) => {
    if (!activeWs || !diffResult) return;
    setHydratingPath(item.relPath);
    try {
      await ctx.host.call("snapshot", "hydrate", {
        workspaceId: activeWs.id,
        revId: diffResult.toRev.id,
        relPath: item.relPath,
      });
      ctx.host.toast("success", `已按需补拉大文件实体到 CAS：${item.relPath}`);
      await reloadAll(activeWs.id, fromSel, toSel);
    } catch (err) {
      ctx.host.toast("error", `补拉实体失败: ${String(err)}`);
    } finally {
      setHydratingPath(null);
    }
  };

  const filteredItems = useMemo(() => {
    const items = diffResult?.items ?? [];
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (filterKind === "dim" && !isDimensionChanged(it)) return false;
      if (filterKind !== "all" && filterKind !== "dim" && it.change !== filterKind) return false;
      if (
        q &&
        !it.relPath.toLowerCase().includes(q) &&
        !(it.prevRelPath?.toLowerCase().includes(q) ?? false)
      ) {
        return false;
      }
      return true;
    });
  }, [diffResult, filterKind, query]);

  const diffScrollRef = useRef<HTMLDivElement | null>(null);
  const diffVirtualizer = useVirtualizer({
    count: filteredItems.length,
    getScrollElement: () => diffScrollRef.current,
    estimateSize: () => 54,
    overscan: 6,
  });

  useEffect(() => {
    if (diffScrollRef.current) {
      diffScrollRef.current.scrollTop = 0;
    }
  }, [activeWs?.id, fromSel, toSel, filterKind, query]);

  if (!activeWs) {
    return (
      <EmptyState
        icon={<History className="w-5 h-5" />}
        title="CAS 快照与版本时间轴"
        description="先在「资产画廊」打开任意目录或在「NAS 源」绑定共享目录，即可启用 SHA-256 去重快照、基线锁定与跨版本视觉 Diff。"
        action={
          canMountWorkspace ? (
            <Button
              variant="primary"
              size="md"
              onClick={() => void ctx.host.intents.invoke("workspace.mount")}
            >
              前往挂载工作区
            </Button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="flex-1 h-full flex min-h-0 bg-vx-ground overflow-hidden">
      {/* Left Sidebar: Snapshot Actions + Revision Timeline (collapsible 248px; workspace switching lives in global top bar) */}
      {sidebarOpen && (
      <aside className="w-[248px] shrink-0 bg-vx-rail border-r border-vx-line-strong flex flex-col overflow-hidden">
        <div className="h-10 px-3 border-b border-vx-line-strong flex items-center justify-between gap-2 shrink-0">
          <span className="vx-eyebrow truncate">
            版本快照
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {stats && isVersioned && (
              <span className="vx-mono text-[10px] text-vx-ink-muted">
                CAS {formatBytes(stats.casTotalBytes)}
              </span>
            )}
            <button
              type="button"
              title="收起时间轴侧栏"
              onClick={() => setSidebarOpen(false)}
              className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120"
            >
              <PanelLeft className="w-3 h-3" />
            </button>
          </div>
        </div>

        {!isVersioned ? (
          <div className="p-4 flex flex-col gap-3">
            <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col gap-2.5">
              <div className="flex items-center gap-2 text-[12.5px] font-medium text-vx-ink">
                <Sparkles className="w-4 h-4 text-vx-studio" />
                <span>当前本地目录未启用快照</span>
              </div>
              <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                原地挂接通用 CAS 快照引擎（不修改源目录文件），立即可拍摄版本快照、锁定交付基线、追踪重命名 ⇄ 与跨版本像素 Diff。
              </p>
              <Button
                variant="primary"
                size="sm"
                disabled={working}
                icon={working ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />}
                onClick={handleAttachLocalSnapshot}
              >
                {working ? "正在生成初始基线..." : "一键启用本地快照版本管理"}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {/* Snapshot Capture Controls */}
            <div className="p-3 border-b border-vx-line flex flex-col gap-2">
              <Input
                value={snapNote}
                onChange={(e) => setSnapNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCreateSnapshot();
                }}
                placeholder="快照说明（如：登录页二轮交付）"
                className="h-7 text-[11.5px]"
              />
              <div className="flex gap-1.5">
                <Button
                  variant="primary"
                  size="sm"
                  className="flex-1"
                  disabled={working}
                  icon={
                    working ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Camera className="w-3.5 h-3.5" />
                    )
                  }
                  onClick={handleCreateSnapshot}
                >
                  打快照
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={working}
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  onClick={handleScanPreview}
                >
                  扫描变更
                </Button>
              </div>
            </div>

            {/* Revision Timeline */}
            <div className="px-3 pt-2.5 pb-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.06em] text-vx-ink-muted">
              <span>Timeline ({revisions.length})</span>
              <span className="vx-mono">{stats?.casBlobCount ?? 0} blobs</span>
            </div>
            <div className="flex-1 overflow-y-auto px-2 pb-3 flex flex-col gap-1">
              {revisions.map((rev) => {
                const isSelectedTo = diffResult?.toRev.id === rev.id;
                return (
                  <div
                    key={rev.id}
                    onClick={() => setToSel(rev.id)}
                    className={`rounded-[6px] border p-2.5 flex flex-col gap-1.5 cursor-pointer transition-colors ${
                      isSelectedTo
                        ? "border-vx-studio/60 bg-vx-studio/10"
                        : "border-vx-line bg-vx-surface/70 hover:border-white/16"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="vx-mono text-[12px] font-semibold text-vx-ink">
                          {rev.label}
                        </span>
                        {rev.isBaseline && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] bg-vx-accent/25 text-[#b5bdf8] text-[9.5px] font-medium">
                            <Pin className="w-2.5 h-2.5" />
                            基线
                          </span>
                        )}
                        {rev.triggerKind === "auto_ingest" && (
                          <span className="px-1 py-0.5 rounded-[3px] bg-white/[0.06] text-vx-ink-muted text-[9.5px]">
                            自动
                          </span>
                        )}
                      </div>
                      <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                        {formatTime(rev.createdMs)}
                      </span>
                    </div>

                    {rev.note && (
                      <div className="text-[11px] text-vx-ink-soft truncate" title={rev.note}>
                        {rev.note}
                      </div>
                    )}

                    <div className="flex items-center justify-between vx-mono text-[10px]">
                      <div className="flex items-center gap-1.5">
                        {rev.modified > 0 && <span className="text-[#fcd34d]">~{rev.modified}</span>}
                        {rev.added > 0 && <span className="text-[#6ee7b7]">+{rev.added}</span>}
                        {rev.renamed > 0 && <span className="text-[#8fd3ff]">⇄{rev.renamed}</span>}
                        {rev.deleted > 0 && <span className="text-[#fca5a5]">-{rev.deleted}</span>}
                        <span className="text-vx-ink-muted">· {rev.totalFiles}项</span>
                      </div>
                      {!rev.isBaseline && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleSetBaseline(rev.id);
                          }}
                          className="text-[10px] text-vx-ink-muted hover:text-vx-studio cursor-pointer"
                        >
                          设基线
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </aside>
      )}

      {/* Main Content: From -> To Cumulative Diff Queue */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* Unified 40px From -> To Selector & Filter Bar */}
        <ViewHeader
          left={
            <>
              {!sidebarOpen && (
                <button
                  type="button"
                  title="展开时间轴侧栏"
                  onClick={() => setSidebarOpen(true)}
                  className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120 shrink-0"
                >
                  <PanelLeft className="w-3.5 h-3.5" />
                </button>
              )}
              <Select
                size="sm"
                value={fromSel}
                onChange={(e) => setFromSel(e.target.value)}
                disabled={!isVersioned || revisions.length === 0}
                className="vx-mono h-7"
              >
                <option value="baseline">[基线] Baseline</option>
                <option value="prev">上一版</option>
                <option value="empty">空 (全部文件)</option>
                {revisions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                    {r.isBaseline ? " [基线]" : ""}
                  </option>
                ))}
              </Select>
              <ArrowRight className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
              <Select
                size="sm"
                value={toSel}
                onChange={(e) => setToSel(e.target.value)}
                disabled={!isVersioned || revisions.length === 0}
                className="vx-mono h-7"
              >
                <option value="latest">最新</option>
                {revisions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                    {r.isBaseline ? " [基线]" : ""}
                  </option>
                ))}
              </Select>

              <Button
                size="sm"
                variant="secondary"
                disabled={!isVersioned || revisions.length === 0}
                icon={<Pin className="w-3 h-3 text-vx-accent" />}
                onClick={() => {
                  setFromSel("baseline");
                  setToSel("latest");
                }}
              >
                基线 → 最新
              </Button>
            </>
          }
          right={
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-vx-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选变更路径…"
                className="h-7 pl-8 w-48 text-[11.5px]"
              />
            </div>
          }
        />

        {/* Uncommitted Source Changes Preview Banner */}
        {preview && preview.hasChanges && (
          <div className="px-4 py-2 bg-vx-studio/12 border-b border-vx-studio/30 flex items-center justify-between gap-3 text-[11.5px]">
            <div className="flex items-center gap-2 text-vx-ink">
              <StatusPill tone="synced">待入库变更</StatusPill>
              <span className="vx-mono text-[11px]">
                新增 +{preview.added} · 修改 ~{preview.modified} · 重命名 ⇄{preview.renamed} · 删除 -{preview.deleted}
                {preview.skippedUnstable > 0 ? ` · 防半图跳过 ${preview.skippedUnstable}` : ""}
              </span>
            </div>
            <Button size="sm" variant="studio" disabled={working} onClick={handleCreateSnapshot}>
              立即入库为新快照
            </Button>
          </div>
        )}

        {/* Change Kind Filter Strip */}
        {diffResult && (
          <div className="h-9 px-4 border-b border-vx-line bg-vx-ground flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1">
              {(
                [
                  ["all", `全部 (${diffResult.stats.total})`],
                  ["modified", `修改 (${diffResult.stats.modified})`],
                  ["added", `新增 (${diffResult.stats.added})`],
                  ["renamed", `重命名 ⇄ (${diffResult.stats.renamed})`],
                  ["deleted", `删除 (${diffResult.stats.deleted})`],
                  ["dim", `尺寸变化 (${diffResult.stats.dimensionChanged})`],
                ] as [ChangeFilter, string][]
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilterKind(k)}
                  className={`h-6 px-2 rounded-[6px] text-[11px] cursor-pointer transition-colors duration-120 ${
                    filterKind === k
                      ? "bg-vx-elevated text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.04]"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <span className="vx-mono text-[10.5px] text-vx-ink-muted">
              {diffResult.fromRev?.label ?? "∅"} → {diffResult.toRev.label} · 点击任意行进入 4 模式视觉 Diff
            </span>
          </div>
        )}

        {/* Diff Entries Table (virtualized for smooth scrolling on 1000+ file snapshots) */}
        <div ref={diffScrollRef} className="flex-1 overflow-y-auto p-3">
          {loading ? (
            <div className="h-full flex items-center justify-center gap-2 text-[12px] text-vx-ink-muted">
              <Loader2 className="w-4 h-4 animate-spin text-vx-studio" />
              <span>计算跨版本累积变更清单...</span>
            </div>
          ) : !isVersioned ? (
            <div className="h-full flex items-center justify-center text-[12px] text-vx-ink-muted">
              在左侧点击「一键启用本地快照版本管理」即可解锁跨版本对比与基线追踪
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="h-full flex items-center justify-center text-[12px] text-vx-ink-muted">
              {revisions.length === 0
                ? "暂无快照记录，点击左侧「打快照」创建首个基线 r001"
                : "所选版本区间内无符合条件的变更"}
            </div>
          ) : (
            <div
              style={{
                height: `${diffVirtualizer.getTotalSize()}px`,
                width: "100%",
                position: "relative",
              }}
            >
              {diffVirtualizer.getVirtualItems().map((vRow) => {
                const item = filteredItems[vRow.index];
                if (!item) return null;
                const target = item.newAsset ?? item.oldAsset;
                const dimChanged = isDimensionChanged(item);
                const isVisual = target?.kind === "image" || target?.kind === "psd";
                const isMetaOnly = Boolean(item.newAsset?.metadataOnly);
                return (
                  <div
                    key={`${item.change}:${item.relPath}`}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                      paddingBottom: "4px",
                    }}
                  >
                    <div
                      onClick={() => {
                        if (target) ctx.host.selection.setAsset(target);
                        ctx.host.selection.openCompare({
                          left: item.oldAsset ?? null,
                          right: item.newAsset ?? null,
                          leftLabel: `${diffResult?.fromRev?.label ?? "旧版"}`,
                          rightLabel: `${diffResult?.toRev.label ?? "新版"}`,
                          title: item.relPath,
                        });
                      }}
                      className="h-12 px-3 rounded-[6px] border border-vx-line bg-vx-surface/65 hover:border-vx-studio/50 hover:bg-vx-elevated/55 flex items-center justify-between gap-3 cursor-pointer transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="w-8 h-8 rounded-[4px] vx-checkerboard border border-vx-line flex items-center justify-center overflow-hidden shrink-0">
                          {target && isVisual && !target.metadataOnly ? (
                            <img
                              src={ctx.host.assetUrl("thumb", target.assetRef)}
                              alt={item.relPath}
                              loading="lazy"
                              decoding="async"
                              className="max-w-full max-h-full object-contain"
                            />
                          ) : (
                            <span className="vx-mono text-[9px] text-vx-ink-muted uppercase">
                              {target?.kind.slice(0, 3) ?? "BIN"}
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`vx-mono text-[10px] font-semibold uppercase shrink-0 ${
                                item.change === "added"
                                  ? "text-[#6ee7b7]"
                                  : item.change === "deleted"
                                    ? "text-[#fca5a5]"
                                    : item.change === "renamed"
                                      ? "text-[#8fd3ff]"
                                      : "text-[#fcd34d]"
                              }`}
                            >
                              {item.change === "renamed"
                                ? "⇄ REN"
                                : item.change === "added"
                                  ? "+ ADD"
                                  : item.change === "deleted"
                                    ? "- DEL"
                                    : "~ MOD"}
                            </span>
                            <span className="text-[12px] text-vx-ink truncate">{item.relPath}</span>
                            {dimChanged && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-vx-danger/18 text-[#fca5a5] vx-mono text-[9.5px] shrink-0">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                {item.oldAsset?.width}×{item.oldAsset?.height} →{" "}
                                {item.newAsset?.width}×{item.newAsset?.height}
                              </span>
                            )}
                          </div>
                          {item.prevRelPath && (
                            <div className="vx-mono text-[10px] text-vx-ink-muted truncate">
                              原路径: {item.prevRelPath}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5 shrink-0">
                        {isMetaOnly && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={hydratingPath === item.relPath}
                            icon={
                              hydratingPath === item.relPath ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3 text-vx-studio" />
                              )
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleHydrate(item);
                            }}
                          >
                            补拉实体
                          </Button>
                        )}
                        <span className="vx-mono text-[10.5px] text-vx-ink-muted w-24 text-right">
                          {target?.width && target?.height ? `${target.width}×${target.height}` : "—"}
                        </span>
                        <span className="vx-mono text-[10.5px] text-vx-ink-soft w-16 text-right">
                          {target ? formatBytes(target.sizeBytes) : "—"}
                        </span>
                        <GitCompareArrows className="w-3.5 h-3.5 text-vx-ink-muted" />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
