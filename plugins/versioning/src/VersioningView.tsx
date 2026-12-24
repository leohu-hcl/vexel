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
import { Button, EmptyState, Input, ResizablePane, Select, StatusPill, ViewHeader } from "@vexel/ui-kit";
import type { ContextMenuEntry, DiffEntry, PluginContext, WorkspaceConfig } from "@vexel/sdk";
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

function isDimensionChanged(item: DiffEntry): boolean {
  const o = item.oldAsset;
  const n = item.newAsset;
  if (!o || !n) return false;
  return Boolean(o.width && n.width && (o.width !== n.width || o.height !== n.height));
}

export function VersioningView({ ctx }: { ctx: PluginContext }) {
  const { t, locale, formatDate, formatNumber } = ctx.i18n.useTranslation();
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
        ctx.host.toast("error", t("timeline.loadFailed", { error: String(err) }));
      } finally {
        setLoading(false);
      }
    },
    [ctx, fromSel, locale, t, toSel],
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
        initialNote: t("timeline.initialNote"),
      });
      await ctx.host.workspaces.refresh();
      ctx.host.workspaces.setActive(activeWs.id);
      ctx.host.toast("success", t("timeline.attachSuccess", { name: activeWs.name }));
      await reloadAll(activeWs.id, "empty", "latest");
    } catch (err) {
      ctx.host.toast("error", t("timeline.attachFailed", { error: String(err) }));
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
          t("timeline.scanChangesFound", {
            added: p.added,
            modified: p.modified,
            renamed: p.renamed,
            deleted: p.deleted,
          }),
        );
      } else {
        ctx.host.toast("success", t("timeline.scanNoChanges"));
      }
    } catch (err) {
      ctx.host.toast("error", t("timeline.scanFailed", { error: String(err) }));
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
        note: snapNote.trim() || t("timeline.manualSnapshotNote"),
        triggerKind: "manual",
      });
      if (!res.created) {
        ctx.host.toast("info", t("timeline.snapshotSkipped"));
      } else if (res.revision) {
        setSnapNote("");
        setPreview(null);
        ctx.host.toast(
          "success",
          t("timeline.snapshotCreated", {
            id: res.revision.id,
            newBlobs: res.newBlobs,
            dedupBlobs: res.dedupBlobs,
            ms: res.durationMs,
          }),
        );
        await reloadAll(activeWs.id, fromSel, "latest");
      }
    } catch (err) {
      ctx.host.toast("error", t("timeline.snapshotFailed", { error: String(err) }));
    } finally {
      setWorking(false);
    }
  };

  const handleSetBaseline = async (revId: string) => {
    if (!activeWs) return;
    try {
      await ctx.host.call("snapshot", "setBaseline", { workspaceId: activeWs.id, revId });
      ctx.host.toast("success", t("timeline.baselineSet", { revId }));
      await reloadAll(activeWs.id, fromSel, toSel);
    } catch (err) {
      ctx.host.toast("error", t("timeline.baselineFailed", { error: String(err) }));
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
      ctx.host.toast("success", t("timeline.hydrateSuccess", { path: item.relPath }));
      await reloadAll(activeWs.id, fromSel, toSel);
    } catch (err) {
      ctx.host.toast("error", t("timeline.hydrateFailed", { error: String(err) }));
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

  const filterTabs = useMemo<[ChangeFilter, string][]>(() => {
    if (!diffResult) return [];
    void locale;
    return [
      ["all", t("timeline.filterAll", { count: formatNumber(diffResult.stats.total) })],
      ["modified", t("timeline.filterModified", { count: formatNumber(diffResult.stats.modified) })],
      ["added", t("timeline.filterAdded", { count: formatNumber(diffResult.stats.added) })],
      ["renamed", t("timeline.filterRenamed", { count: formatNumber(diffResult.stats.renamed) })],
      ["deleted", t("timeline.filterDeleted", { count: formatNumber(diffResult.stats.deleted) })],
      ["dim", t("timeline.filterDimChanged", { count: formatNumber(diffResult.stats.dimensionChanged) })],
    ];
  }, [diffResult, formatNumber, locale, t]);

  if (!activeWs) {
    return (
      <EmptyState
        icon={<History className="w-5 h-5" />}
        title={t("timeline.emptyNoWsTitle")}
        description={t("timeline.emptyNoWsDesc")}
        action={
          canMountWorkspace ? (
            <Button
              variant="primary"
              size="md"
              onClick={() => void ctx.host.intents.invoke("workspace.mount")}
            >
              {t("timeline.mountWorkspaceBtn")}
            </Button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="flex-1 h-full flex min-h-0 bg-vx-ground overflow-hidden">
      {/* Left Sidebar: Snapshot Actions + Revision Timeline (resizable & collapsible) */}
      {sidebarOpen && (
      <ResizablePane
        side="right"
        defaultWidth={248}
        minWidth={190}
        maxWidth={460}
        storageKey="vexel.pane.versioningTimeline"
        className="bg-vx-rail border-r border-vx-line-strong"
      >
        <div className="h-10 px-3 border-b border-vx-line-strong flex items-center justify-between gap-2 shrink-0">
          <span className="vx-eyebrow truncate">
            {t("timeline.sidebarTitle")}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {stats && isVersioned && (
              <span className="vx-mono text-[10px] text-vx-ink-muted">
                {t("badge.cas")} {formatBytes(stats.casTotalBytes)}
              </span>
            )}
            <button
              type="button"
              title={t("timeline.collapseSidebar")}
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
                <span>{t("timeline.unversionedTitle")}</span>
              </div>
              <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                {t("timeline.unversionedDesc")}
              </p>
              <Button
                variant="primary"
                size="sm"
                disabled={working}
                icon={working ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />}
                onClick={handleAttachLocalSnapshot}
              >
                {working ? t("timeline.enablingBaselineBtn") : t("timeline.enableSnapshotBtn")}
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
                placeholder={t("timeline.notePlaceholder")}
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
                  {t("timeline.takeSnapshotBtn")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={working}
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  onClick={handleScanPreview}
                >
                  {t("timeline.scanChangesBtn")}
                </Button>
              </div>
            </div>

            {/* Revision Timeline */}
            <div className="px-3 pt-2.5 pb-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.06em] text-vx-ink-muted">
              <span>{t("timeline.listHeading", { count: revisions.length })}</span>
              <span className="vx-mono">{t("timeline.blobCount", { count: stats?.casBlobCount ?? 0 })}</span>
            </div>
            <div className="flex-1 overflow-y-auto px-2 pb-3 flex flex-col gap-1">
              {revisions.map((rev) => {
                const isSelectedTo = diffResult?.toRev.id === rev.id;
                const isSelectedFrom = diffResult?.fromRev?.id === rev.id;
                return (
                  <div
                    key={rev.id}
                    onClick={() => setToSel(rev.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const entries: ContextMenuEntry[] = [
                        { type: "header", label: rev.label },
                        {
                          label: t("timeline.revMenu.setAsTo", { label: rev.label }),
                          checked: isSelectedTo,
                          onClick: () => setToSel(rev.id),
                        },
                        {
                          label: t("timeline.revMenu.setAsFrom", { label: rev.label }),
                          checked: isSelectedFrom,
                          onClick: () => setFromSel(rev.id),
                        },
                        { type: "separator" },
                        {
                          label: t("timeline.revMenu.setAsBaseline"),
                          icon: <Pin className="w-3.5 h-3.5 text-vx-accent" />,
                          checked: rev.isBaseline,
                          disabled: rev.isBaseline,
                          onClick: () => void handleSetBaseline(rev.id),
                        },
                      ];
                      ctx.host.showScopedContextMenu(
                        "revision.item",
                        { workspace: activeWs, revision: rev },
                        e.clientX,
                        e.clientY,
                        entries,
                      );
                    }}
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
                            {t("timeline.baselineBadge")}
                          </span>
                        )}
                        {rev.triggerKind === "auto_ingest" && (
                          <span className="px-1 py-0.5 rounded-[3px] bg-white/[0.06] text-vx-ink-muted text-[9.5px]">
                            {t("timeline.autoBadge")}
                          </span>
                        )}
                      </div>
                      <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                        {formatDate(rev.createdMs, {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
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
                        <span className="text-vx-ink-muted">
                          · {t("timeline.itemCount", { count: rev.totalFiles })}
                        </span>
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
                          {t("timeline.setBaselineBtn")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </ResizablePane>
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
                  title={t("timeline.expandSidebar")}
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
                <option value="baseline">{t("timeline.optionBaseline")}</option>
                <option value="prev">{t("timeline.optionPrev")}</option>
                <option value="empty">{t("timeline.optionEmpty")}</option>
                {revisions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                    {r.isBaseline ? ` [${t("timeline.baselineBadge")}]` : ""}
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
                <option value="latest">{t("timeline.optionLatest")}</option>
                {revisions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                    {r.isBaseline ? ` [${t("timeline.baselineBadge")}]` : ""}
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
                {t("timeline.baselineToLatestBtn")}
              </Button>
            </>
          }
          right={
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-vx-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("timeline.filterPlaceholder")}
                className="h-7 pl-8 w-48 text-[11.5px]"
              />
            </div>
          }
        />

        {/* Uncommitted Source Changes Preview Banner */}
        {preview && preview.hasChanges && (
          <div className="px-4 py-2 bg-vx-studio/12 border-b border-vx-studio/30 flex items-center justify-between gap-3 text-[11.5px]">
            <div className="flex items-center gap-2 text-vx-ink">
              <StatusPill tone="synced">{t("timeline.pendingChangesPill")}</StatusPill>
              <span className="vx-mono text-[11px]">
                {t("timeline.pendingSummary", {
                  added: preview.added,
                  modified: preview.modified,
                  renamed: preview.renamed,
                  deleted: preview.deleted,
                })}
                {preview.skippedUnstable > 0
                  ? ` · ${t("timeline.pendingSkippedUnstable", { count: preview.skippedUnstable })}`
                  : ""}
              </span>
            </div>
            <Button size="sm" variant="studio" disabled={working} onClick={handleCreateSnapshot}>
              {t("timeline.commitSnapshotBtn")}
            </Button>
          </div>
        )}

        {/* Change Kind Filter Strip */}
        {diffResult && (
          <div className="h-9 px-4 border-b border-vx-line bg-vx-ground flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1">
              {filterTabs.map(([k, lbl]) => (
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
              {t("timeline.diffHint", {
                from: diffResult.fromRev?.label ?? "∅",
                to: diffResult.toRev.label,
              })}
            </span>
          </div>
        )}

        {/* Diff Entries Table (virtualized for smooth scrolling on 1000+ file snapshots) */}
        <div ref={diffScrollRef} className="flex-1 overflow-y-auto p-3">
          {loading ? (
            <div className="h-full flex items-center justify-center gap-2 text-[12px] text-vx-ink-muted">
              <Loader2 className="w-4 h-4 animate-spin text-vx-studio" />
              <span>{t("timeline.computingDiff")}</span>
            </div>
          ) : !isVersioned ? (
            <div className="h-full flex items-center justify-center text-[12px] text-vx-ink-muted">
              {t("timeline.unversionedHint")}
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="h-full flex items-center justify-center text-[12px] text-vx-ink-muted">
              {revisions.length === 0
                ? t("timeline.noRevisionsHint")
                : t("timeline.noMatchingChanges")}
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
                          leftLabel: diffResult?.fromRev?.label ?? t("timeline.fallbackOldLabel"),
                          rightLabel: diffResult?.toRev.label ?? t("timeline.fallbackNewLabel"),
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
                              {t("timeline.prevPath", { path: item.prevRelPath })}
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
                            {t("timeline.hydrateBtn")}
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
