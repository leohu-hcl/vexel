import { Component, type ErrorInfo, memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Bone,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  Eye,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  GitCompareArrows,
  Grid2X2,
  HardDriveDownload,
  List,
  Loader2,
  Maximize2,
  Minimize2,
  PanelLeft,
  RefreshCw,
  Search,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { Button, Checkbox, Input, Kbd, ResizablePane, Select, Slider, StatusPill } from "@vexel/ui-kit";
import type {
  AssetEntry,
  AssetKind,
  ContextMenuEntry,
  LocaleCode,
  PluginContext,
  PluginTranslationHookResult,
  WorkspaceConfig,
} from "@vexel/sdk";
import type {
  AdhocDiffSummary,
  LargeCacheEvictReport,
  LargeCacheProgressEvent,
  LargeCacheState,
  LargeFileCacheResult,
  LocalScanResult,
} from "@vexel/contracts/workspace";

class ToolbarSlotErrorBoundary extends Component<
  { slotId: string; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[Vexel Gallery Toolbar Slot] ${this.props.slotId} error:`, error, info.componentStack);
  }

  render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fileNameOf(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] || relPath;
}

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : "";
}

function getLargeCacheState(entry: AssetEntry): LargeCacheState | null {
  const v = entry.extra?.largeCacheState;
  if (v === "cached" || v === "stale" || v === "uncached") return v;
  return null;
}

function getLargeThresholdMb(entry: AssetEntry): number {
  const v = entry.extra?.largeCacheThresholdMb;
  return typeof v === "number" && v > 0 ? v : 50;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

interface FolderNode {
  path: string;
  name: string;
  depth: number;
  totalCount: number;
  directCount: number;
  children: FolderNode[];
}

function buildFolderTree(
  entries: AssetEntry[],
  directories: string[],
  compareText: (a: string, b: string) => number,
): FolderNode[] {
  const rootChildren: FolderNode[] = [];
  const map = new Map<string, FolderNode>();

  const ensureNode = (dirPath: string): FolderNode => {
    const existing = map.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    let acc = "";
    let parentList = rootChildren;
    let node!: FolderNode;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      acc = acc ? `${acc}/${seg}` : seg;
      let cur = map.get(acc);
      if (!cur) {
        cur = {
          path: acc,
          name: seg,
          depth: i,
          totalCount: 0,
          directCount: 0,
          children: [],
        };
        map.set(acc, cur);
        parentList.push(cur);
      }
      parentList = cur.children;
      node = cur;
    }
    return node;
  };

  for (const dir of directories) {
    if (dir) ensureNode(dir);
  }

  for (const e of entries) {
    const dir = parentDirOf(e.assetRef.relPath);
    if (!dir) continue;
    const parts = dir.split("/");
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      const node = ensureNode(acc);
      node.totalCount += 1;
      if (i === parts.length - 1) {
        node.directCount += 1;
      }
    }
  }

  const sortRec = (nodes: FolderNode[]) => {
    nodes.sort((a, b) => compareText(a.name, b.name));
    for (const n of nodes) sortRec(n.children);
  };
  sortRec(rootChildren);
  return rootChildren;
}

function collectExpandablePaths(nodes: FolderNode[], out: Set<string>) {
  for (const n of nodes) {
    if (n.children.length > 0) {
      out.add(n.path);
      collectExpandablePaths(n.children, out);
    }
  }
}

function AssetFallbackGlyph({ kind }: { kind: AssetKind }) {
  switch (kind) {
    case "spine":
      return <Bone className="w-7 h-7 text-vx-accent" />;
    case "font":
      return <Type className="w-7 h-7 text-vx-ink-soft" />;
    case "text":
      return <FileCode2 className="w-7 h-7 text-vx-ink-muted" />;
    case "psd":
      return <span className="vx-mono text-[12px] font-bold text-vx-studio">PSD</span>;
    case "image":
      return <FileImage className="w-7 h-7 text-vx-ink-muted" />;
    default:
      return <FileText className="w-7 h-7 text-vx-ink-muted" />;
  }
}

const AssetGridCard = memo(function AssetGridCard({
  entry,
  thumbUrl,
  cardSize,
  isSelected,
  isChecked,
  canStage,
  locale,
  t,
  onSelect,
  onInspect,
  onToggleCheck,
  onContextMenu,
}: {
  entry: AssetEntry;
  thumbUrl: string | null;
  cardSize: number;
  isSelected: boolean;
  isChecked: boolean;
  canStage: boolean;
  locale: LocaleCode;
  t: PluginTranslationHookResult["t"];
  onSelect: (entry: AssetEntry) => void;
  onInspect: (entry: AssetEntry) => void;
  onToggleCheck: (relPath: string) => void;
  onContextMenu: (e: React.MouseEvent, entry: AssetEntry) => void;
}) {
  void locale;
  const rel = entry.assetRef.relPath;
  const name = fileNameOf(rel);
  const cacheState = getLargeCacheState(entry);
  return (
    <div
      onClick={() => onSelect(entry)}
      onDoubleClick={() => {
        if (canStage) onInspect(entry);
      }}
      onContextMenu={(e) => onContextMenu(e, entry)}
      className={`group rounded-[6px] border overflow-hidden flex flex-col cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] ${
        isSelected
          ? "border-vx-studio bg-vx-surface ring-1 ring-vx-studio/50"
          : "border-vx-line bg-vx-surface hover:border-white/[0.16]"
      }`}
    >
      <div
        style={{ height: `${cardSize}px` }}
        className="relative vx-checkerboard flex items-center justify-center overflow-hidden rounded-none"
      >
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt={name}
            loading="lazy"
            decoding="async"
            className="max-w-full max-h-full object-contain pointer-events-none"
          />
        ) : (
          <AssetFallbackGlyph kind={entry.kind} />
        )}

        {canStage && (
          <div
            onClick={(e) => e.stopPropagation()}
            className={`absolute top-1.5 left-1.5 p-0.5 rounded-[4px] bg-vx-ground/85 border border-vx-line flex items-center justify-center transition-opacity duration-120 ${
              isChecked ? "opacity-100 border-vx-studio" : "opacity-0 group-hover:opacity-100"
            }`}
          >
            <Checkbox checked={isChecked} onChange={() => onToggleCheck(rel)} />
          </div>
        )}

        {canStage && (
          <button
            type="button"
            title={t("gallery.card.inspectTooltip")}
            onClick={(e) => {
              e.stopPropagation();
              onInspect(entry);
            }}
            className="absolute top-1.5 right-1.5 w-6 h-6 rounded-[4px] bg-vx-ground/85 border border-vx-line text-vx-ink-soft hover:text-vx-ink opacity-0 group-hover:opacity-100 inline-flex items-center justify-center cursor-pointer transition-opacity duration-120"
          >
            <Eye className="w-3.5 h-3.5" />
          </button>
        )}

        {cacheState && (
          <span
            title={
              cacheState === "cached"
                ? t("gallery.largeCache.tooltipCached")
                : cacheState === "stale"
                  ? t("gallery.largeCache.tooltipStale")
                  : t("gallery.largeCache.tooltipUncached", {
                      thresholdMb: getLargeThresholdMb(entry),
                    })
            }
            className={`absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-[4px] text-[9.5px] vx-mono font-medium border pointer-events-none leading-none ${
              cacheState === "cached"
                ? "bg-vx-ok/20 border-vx-ok/40 text-[#6ee7b7]"
                : cacheState === "stale"
                  ? "bg-vx-warn/25 border-vx-warn/50 text-[#fde68a]"
                  : "bg-vx-ground/85 border-white/15 text-vx-ink-soft"
            }`}
          >
            {cacheState === "cached"
              ? t("gallery.largeCache.badgeCached")
              : cacheState === "stale"
                ? t("gallery.largeCache.badgeStale")
                : t("gallery.largeCache.badgeUncached")}
          </span>
        )}
      </div>

      <div className="px-2 py-1.5 flex flex-col gap-0.5 bg-vx-rail border-t border-vx-line">
        <div className="text-[11.5px] text-vx-ink truncate">{name}</div>
        <div className="flex items-center justify-between vx-mono text-[10px] text-vx-ink-muted">
          <span>
            {entry.width && entry.height
              ? `${entry.width}×${entry.height}`
              : entry.kind.toUpperCase()}
          </span>
          <span>{formatBytes(entry.sizeBytes)}</span>
        </div>
      </div>
    </div>
  );
});

export function LocalWorkspaceView({ ctx }: { ctx: PluginContext }) {
  const { t, locale, formatNumber, compareText } = ctx.i18n.useTranslation();
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>(() => ctx.host.workspaces.list());
  const [activeWsId, setActiveWsId] = useState<string | null>(() => ctx.host.workspaces.activeId());
  const [scan, setScan] = useState<LocalScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [contribTick, setContribTick] = useState(0);

  // Filters & view state
  const [selectedDir, setSelectedDir] = useState<string>("");
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [includeSubdirs, setIncludeSubdirs] = useState(true);
  const [kindFilter, setKindFilter] = useState<"all" | AssetKind>("all");
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<"name" | "size" | "resolution" | "mtime">("name");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [cardSize, setCardSize] = useState(168);
  const [checkedPaths, setCheckedPaths] = useState<string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [largePsdPrompt, setLargePsdPrompt] = useState<AssetEntry | null>(null);
  const [cacheTransfer, setCacheTransfer] = useState<{
    transferId: string;
    relPath: string;
    copiedBytes: number;
    totalBytes: number;
    percent: number;
    bytesPerSec: number;
    phase: string;
    inModal: boolean;
  } | null>(null);
  const activeTransferIdRef = useRef<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const filteredEntriesRef = useRef<AssetEntry[]>([]);
  const checkedPathsRef = useRef<string[]>([]);
  const [containerWidth, setContainerWidth] = useState(860);

  useEffect(() => {
    const sync = () => {
      setWorkspaces(ctx.host.workspaces.list());
      setActiveWsId(ctx.host.workspaces.activeId());
    };
    const sub = ctx.host.workspaces.subscribe(sync);
    const subContrib = ctx.host.contributions.subscribe(() => {
      setContribTick((t) => t + 1);
    });
    void ctx.host.workspaces.refresh().then(sync);
    return () => {
      sub.dispose();
      subContrib.dispose();
    };
  }, [ctx]);

  // Sync updated large-cache entries made in Stage / PSD Inspector back into gallery scan list
  useEffect(() => {
    const sub = ctx.host.selection.subscribe(() => {
      const sel = ctx.host.selection.getAsset();
      if (!sel || !sel.extra?.largeCacheState) return;
      setScan((prev) => {
        if (!prev || prev.workspaceId !== sel.assetRef.workspaceId) return prev;
        let changed = false;
        const nextEntries = prev.entries.map((it) => {
          if (it.assetRef.relPath !== sel.assetRef.relPath) return it;
          if (
            it.extra?.largeCacheState === sel.extra?.largeCacheState &&
            it.assetRef.locator.kind === sel.assetRef.locator.kind &&
            it.assetRef.contentHash === sel.assetRef.contentHash
          ) {
            return it;
          }
          changed = true;
          return sel;
        });
        return changed ? { ...prev, entries: nextEntries } : prev;
      });
    });
    return () => sub.dispose();
  }, [ctx]);

  // Listen to backend streaming download progress for single-slot large-file cache
  useEffect(() => {
    const sub = ctx.host.onEvent<LargeCacheProgressEvent>("vexel://large-cache-progress", (ev) => {
      if (!activeTransferIdRef.current || ev.transferId !== activeTransferIdRef.current) return;
      setCacheTransfer((prev) =>
        prev
          ? {
              ...prev,
              copiedBytes: ev.copiedBytes,
              totalBytes: ev.totalBytes,
              percent: ev.percent,
              bytesPerSec: ev.bytesPerSec,
              phase: ev.phase,
            }
          : null,
      );
    });
    return () => sub.dispose();
  }, [ctx]);

  // Esc closes large PSD confirmation dialog when not actively downloading
  useEffect(() => {
    if (!largePsdPrompt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !cacheTransfer) {
        e.preventDefault();
        e.stopPropagation();
        setLargePsdPrompt(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [largePsdPrompt, cacheTransfer]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWsId) ?? null,
    [workspaces, activeWsId],
  );

  const activeWorkspaceId = activeWorkspace?.id ?? null;
  const activeWorkspaceKind = activeWorkspace?.sourceKind ?? null;

  const hasDiffView = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("asset.openStage");
  }, [contribTick, ctx]);

  const galleryToolbarActions = useMemo(() => {
    void contribTick;
    if (!activeWorkspace) return [];
    return ctx.host.contributions
      .listToolbarActions("gallery")
      .filter(({ action }) => (!action.when ? true : action.when(activeWorkspace)));
  }, [activeWorkspace, contribTick, ctx]);

  const refreshActiveWorkspace = useCallback(async () => {
    if (!activeWorkspaceId) return;
    setScanning(true);
    try {
      const res = await ctx.host.call<LocalScanResult>("local", "scan", {
        workspaceId: activeWorkspaceId,
      });
      setScan(res);
    } catch (err) {
      ctx.host.toast("error", t("gallery.toast.rescanFailed", { error: String(err) }));
    } finally {
      setScanning(false);
    }
  }, [activeWorkspaceId, ctx, t]);

  // Scan local or NAS workspace only when workspace ID or sourceKind actually changes
  useEffect(() => {
    if (
      !activeWorkspaceId ||
      (activeWorkspaceKind !== "local" && activeWorkspaceKind !== "nas")
    ) {
      setScan(null);
      return;
    }
    let alive = true;
    setScanning(true);
    setSelectedDir("");
    setExpandedDirs(new Set());
    setCheckedPaths([]);
    ctx.host
      .call<LocalScanResult>("local", "scan", { workspaceId: activeWorkspaceId })
      .then((res) => {
        if (alive) setScan(res);
      })
      .catch((err) => {
        if (alive) ctx.host.toast("error", ctx.i18n.t("gallery.toast.scanFailed", { error: String(err) }));
      })
      .finally(() => {
        if (alive) setScanning(false);
      });
    return () => {
      alive = false;
    };
  }, [activeWorkspaceId, activeWorkspaceKind, ctx]);

  // Measure scroll viewport width for accurate virtualized multi-column rows
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 120) setContainerWidth(w);
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [scan]);

  const handleOpenFolder = async () => {
    const picked = await ctx.host.pickFolder(t("gallery.dialogs.pickDirectArtFolder"));
    if (!picked) return;
    setScanning(true);
    try {
      const res = await ctx.host.call<{ workspace: WorkspaceConfig; scan: LocalScanResult }>(
        "local",
        "openFolder",
        { rootPath: picked },
      );
      await ctx.host.workspaces.refresh();
      ctx.host.workspaces.setActive(res.workspace.id);
      setScan(res.scan);
      setSelectedDir("");
      setCheckedPaths([]);
      ctx.host.toast(
        "success",
        t("toast.mountedFolder", { name: res.workspace.name, count: res.scan.totalFiles }),
      );
    } catch (err) {
      ctx.host.toast("error", t("toast.openFolderFailed", { error: String(err) }));
    } finally {
      setScanning(false);
    }
  };

  const handleAdhocCompareFiles = async () => {
    const files = await ctx.host.pickFiles(t("dialog.pickTwoImages"), true);
    if (files.length < 2) {
      if (files.length === 1) ctx.host.toast("info", t("toast.pickTwoFilesHint"));
      return;
    }
    try {
      const res = await ctx.host.call<{ workspace: WorkspaceConfig; diff: AdhocDiffSummary }>(
        "local",
        "createAdhocDiff",
        { leftPath: files[0], rightPath: files[1] },
      );
      await ctx.host.workspaces.refresh();
      ctx.host.workspaces.setActive(res.workspace.id);
      const first = res.diff.items[0];
      if (first) {
        ctx.host.selection.openCompare({
          left: first.oldAsset ?? null,
          right: first.newAsset ?? null,
          leftLabel: res.diff.leftLabel,
          rightLabel: res.diff.rightLabel,
          title: res.workspace.name,
        });
      }
      ctx.host.toast("success", t("toast.adhocPairCreated", { name: res.workspace.name }));
    } catch (err) {
      ctx.host.toast("error", t("toast.adhocFailed", { error: String(err) }));
    }
  };

  const handleAdhocCompareFolders = async () => {
    const left = await ctx.host.pickFolder(t("dialog.pickLeftFolder"));
    if (!left) return;
    const right = await ctx.host.pickFolder(t("dialog.pickRightFolder"));
    if (!right) return;
    try {
      const res = await ctx.host.call<{ workspace: WorkspaceConfig; diff: AdhocDiffSummary }>(
        "local",
        "createAdhocDiff",
        { leftPath: left, rightPath: right },
      );
      await ctx.host.workspaces.refresh();
      ctx.host.workspaces.setActive(res.workspace.id);
      const first = res.diff.items[0];
      if (first) {
        ctx.host.selection.openCompare({
          left: first.oldAsset ?? null,
          right: first.newAsset ?? null,
          leftLabel: res.diff.leftLabel,
          rightLabel: res.diff.rightLabel,
          title: res.workspace.name,
        });
      } else {
        void ctx.host.intents.invoke("asset.openStage");
      }
      ctx.host.toast("success", t("toast.folderDiffDone", { count: res.diff.items.length }));
    } catch (err) {
      ctx.host.toast("error", t("toast.folderDiffFailed", { error: String(err) }));
    }
  };

  const folderTree = useMemo(
    () => (scan ? buildFolderTree(scan.entries, scan.directories, compareText) : []),
    [scan, compareText, locale],
  );

  const visibleFolders = useMemo(() => {
    const flat: FolderNode[] = [];
    const walk = (nodes: FolderNode[]) => {
      for (const n of nodes) {
        flat.push(n);
        if (n.children.length > 0 && expandedDirs.has(n.path)) {
          walk(n.children);
        }
      }
    };
    walk(folderTree);
    return flat;
  }, [folderTree, expandedDirs]);

  const toggleExpandDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const expandAllDirs = useCallback(() => {
    const all = new Set<string>();
    collectExpandablePaths(folderTree, all);
    setExpandedDirs(all);
  }, [folderTree]);

  const collapseAllDirs = useCallback(() => {
    setExpandedDirs(new Set());
  }, []);

  const filteredEntries = useMemo(() => {
    const raw = scan?.entries ?? [];
    const q = query.trim().toLowerCase();
    const list = raw.filter((e) => {
      const dir = parentDirOf(e.assetRef.relPath);
      if (selectedDir) {
        if (includeSubdirs) {
          if (dir !== selectedDir && !dir.startsWith(`${selectedDir}/`)) return false;
        } else if (dir !== selectedDir) {
          return false;
        }
      } else if (!includeSubdirs && dir !== "") {
        return false;
      }
      if (kindFilter !== "all" && e.kind !== kindFilter) return false;
      if (q && !e.assetRef.relPath.toLowerCase().includes(q)) return false;
      return true;
    });

    // Rust backend already returns `entries` sorted ascending by `relPath`
    if (sortBy === "name") {
      return list;
    }

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === "size") return b.sizeBytes - a.sizeBytes;
      if (sortBy === "mtime") return b.modifiedMs - a.modifiedMs;
      const ra = (a.width ?? 0) * (a.height ?? 0);
      const rb = (b.width ?? 0) * (b.height ?? 0);
      return rb - ra;
    });
    return sorted;
  }, [scan, selectedDir, includeSubdirs, kindFilter, query, sortBy]);

  const checkedSet = useMemo(() => new Set(checkedPaths), [checkedPaths]);
  filteredEntriesRef.current = filteredEntries;
  checkedPathsRef.current = checkedPaths;

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [selectedDir, includeSubdirs, kindFilter, query, sortBy]);

  const cols = viewMode === "grid" ? Math.max(1, Math.floor((containerWidth - 24) / (cardSize + 10))) : 1;
  const rowCount = viewMode === "grid" ? Math.ceil(filteredEntries.length / cols) : filteredEntries.length;

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (viewMode === "grid" ? cardSize + 50 : 34),
    overscan: 2,
  });

  const toggleCheck = useCallback((relPath: string) => {
    setCheckedPaths((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath],
    );
  }, []);

  const handleSelectEntry = useCallback(
    (entry: AssetEntry) => {
      setSelectedPath(entry.assetRef.relPath);
      ctx.host.selection.setAsset(entry);
    },
    [ctx],
  );

  const replaceScanEntry = useCallback((updated: AssetEntry) => {
    setScan((prev) => {
      if (!prev || prev.workspaceId !== updated.assetRef.workspaceId) return prev;
      return {
        ...prev,
        entries: prev.entries.map((it) =>
          it.assetRef.relPath === updated.assetRef.relPath ? updated : it,
        ),
      };
    });
  }, []);

  const handleCacheLargeEntry = useCallback(
    async (entry: AssetEntry, opts?: { openAfter?: boolean; inModal?: boolean; force?: boolean }) => {
      if (activeTransferIdRef.current) {
        ctx.host.toast("info", t("gallery.toast.cacheTransferBusy"));
        return;
      }
      const transferId = `gal_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      activeTransferIdRef.current = transferId;
      setCacheTransfer({
        transferId,
        relPath: entry.assetRef.relPath,
        copiedBytes: 0,
        totalBytes: entry.sizeBytes,
        percent: 0,
        bytesPerSec: 0,
        phase: "copying",
        inModal: Boolean(opts?.inModal),
      });
      try {
        const res = await ctx.host.call<LargeFileCacheResult>("asset", "cacheLargeFile", {
          workspaceId: entry.assetRef.workspaceId,
          relPath: entry.assetRef.relPath,
          transferId,
          force: Boolean(opts?.force),
        });
        replaceScanEntry(res.entry);
        const nextList = filteredEntriesRef.current.map((it) =>
          it.assetRef.relPath === res.entry.assetRef.relPath ? res.entry : it,
        );
        if (res.status === "up_to_date") {
          ctx.host.toast(
            "info",
            t("gallery.toast.cacheUpToDate", { name: fileNameOf(res.entry.assetRef.relPath) }),
          );
        } else if (res.status === "updated") {
          ctx.host.toast(
            "success",
            res.oldShaRemoved
              ? t("gallery.toast.cacheUpdatedFreed", {
                  size: formatBytes(res.entry.sizeBytes),
                  freed: formatBytes(res.freedBytes),
                })
              : t("gallery.toast.cacheUpdated", { size: formatBytes(res.entry.sizeBytes) }),
          );
        } else {
          ctx.host.toast(
            "success",
            t("gallery.toast.cacheDownloaded", { size: formatBytes(res.entry.sizeBytes) }),
          );
        }
        if (opts?.openAfter) {
          setLargePsdPrompt(null);
          ctx.host.selection.openInspect(res.entry, nextList);
        }
      } catch (err) {
        ctx.host.toast("error", t("gallery.toast.cacheDownloadFailed", { error: String(err) }));
      } finally {
        activeTransferIdRef.current = null;
        setCacheTransfer(null);
      }
    },
    [ctx, replaceScanEntry, t],
  );

  const handleEvictLargeEntry = useCallback(
    async (entry: AssetEntry) => {
      try {
        const rep = await ctx.host.call<LargeCacheEvictReport>("asset", "evictLargeCache", {
          workspaceId: entry.assetRef.workspaceId,
          relPath: entry.assetRef.relPath,
        });
        const thresholdMb = getLargeThresholdMb(entry);
        const reverted: AssetEntry = {
          ...entry,
          assetRef: {
            ...entry.assetRef,
            contentHash: null,
            locator: { kind: "disk", absPath: entry.assetRef.relPath },
          },
          extra: {
            ...(entry.extra ?? {}),
            largeCacheState: "uncached",
            largeCacheSha256: undefined,
            largeCacheThresholdMb: thresholdMb,
          },
        };
        replaceScanEntry(reverted);
        ctx.host.toast(
          "success",
          rep.reclaimedBytes > 0
            ? t("gallery.toast.cacheEvictedFreed", { freed: formatBytes(rep.reclaimedBytes) })
            : t("gallery.toast.cacheEvicted"),
        );
      } catch (err) {
        ctx.host.toast("error", t("gallery.toast.cacheEvictFailed", { error: String(err) }));
      }
    },
    [ctx, replaceScanEntry, t],
  );

  const handleInspectEntry = useCallback(
    (entry: AssetEntry) => {
      const cacheState = getLargeCacheState(entry);
      if (entry.kind === "psd" && (cacheState === "uncached" || cacheState === "stale")) {
        setLargePsdPrompt(entry);
        return;
      }
      ctx.host.selection.openInspect(entry, filteredEntriesRef.current);
    },
    [ctx],
  );

  const copyToClipboard = useCallback(
    (text: string, label: string) => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(text)
          .then(() => ctx.host.toast("success", t("gallery.toast.copied", { label, value: text })))
          .catch(() => ctx.host.toast("error", t("gallery.toast.clipboardFailed")));
      }
    },
    [ctx, t],
  );

  const handleDownloadEntry = useCallback(
    async (entry: AssetEntry) => {
      const defaultName = fileNameOf(entry.assetRef.relPath);
      const destPath = await ctx.host.saveFile(t("gallery.dialogs.saveCopyTitle"), defaultName);
      if (!destPath) return;
      try {
        const res = await ctx.host.call<{ destPath: string; sizeBytes: number }>(
          "asset",
          "exportFile",
          {
            workspaceId: entry.assetRef.workspaceId,
            relPath: entry.assetRef.relPath,
            sha256:
              entry.assetRef.locator.kind === "cas" ? entry.assetRef.locator.sha256 : undefined,
            destPath,
          },
        );
        ctx.host.toast(
          "success",
          t("gallery.toast.savedCopy", {
            size: formatBytes(res.sizeBytes),
            path: res.destPath,
          }),
        );
      } catch (err) {
        ctx.host.toast("error", t("gallery.toast.saveCopyFailed", { error: String(err) }));
      }
    },
    [ctx, t],
  );

  const handleEntryContextMenu = useCallback(
    (e: React.MouseEvent, entry: AssetEntry) => {
      e.preventDefault();
      e.stopPropagation();
      handleSelectEntry(entry);
      const rel = entry.assetRef.relPath;
      const cacheState = getLargeCacheState(entry);
      const curChecked = checkedPathsRef.current;
      const isChecked = curChecked.includes(rel);
      const otherChecked = curChecked.filter((p) => p !== rel);
      const otherEntry =
        otherChecked.length === 1
          ? (scan?.entries.find((it) => it.assetRef.relPath === otherChecked[0]) ?? null)
          : null;

      const pluginAssetEntries: ContextMenuEntry[] = ctx.host.contributions
        .listAssetActions()
        .filter(({ action }) => (!action.when ? true : action.when(entry, activeWorkspace)))
        .map(({ action }) => {
          const actionCtx = {
            workspace: activeWorkspace,
            asset: entry,
            updateAsset: replaceScanEntry,
          };
          return {
            label: typeof action.label === "function" ? action.label(actionCtx) : action.label,
            icon: action.icon,
            danger: action.danger,
            onClick: () => void action.run(actionCtx),
          };
        });

      ctx.host.showScopedContextMenu(
        "asset.item",
        {
          workspace: activeWorkspace,
          asset: entry,
          updateAsset: replaceScanEntry,
        },
        e.clientX,
        e.clientY,
        [
          { type: "header", label: fileNameOf(rel) },
        ...(hasDiffView
          ? [
              {
                label: t("gallery.contextMenu.inspectInStage"),
                icon: <Eye className="w-3.5 h-3.5 text-vx-studio" />,
                onClick: () => handleInspectEntry(entry),
              },
            ]
          : []),
        ...(cacheState
          ? [
              {
                label:
                  cacheState === "uncached"
                    ? t("gallery.contextMenu.cacheDownload")
                    : cacheState === "stale"
                      ? t("gallery.contextMenu.cacheUpdate")
                      : t("gallery.contextMenu.cacheCheckUpdate"),
                icon:
                  cacheState === "cached" ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#6ee7b7]" />
                  ) : (
                    <HardDriveDownload className="w-3.5 h-3.5 text-vx-studio" />
                  ),
                onClick: () => void handleCacheLargeEntry(entry),
              },
              ...(cacheState === "cached" || cacheState === "stale"
                ? [
                    {
                      label: t("gallery.contextMenu.cacheEvict"),
                      icon: <Trash2 className="w-3.5 h-3.5 text-vx-ink-muted" />,
                      onClick: () => void handleEvictLargeEntry(entry),
                    },
                  ]
                : []),
            ]
          : []),
        ...pluginAssetEntries,
        {
          label: t("gallery.contextMenu.saveCopy"),
          icon: <Download className="w-3.5 h-3.5 text-vx-ink-soft" />,
          onClick: () => void handleDownloadEntry(entry),
        },
        ...(hasDiffView
          ? [
              {
                label: isChecked
                  ? t("gallery.contextMenu.uncheckForCompare")
                  : t("gallery.contextMenu.checkForCompare"),
                icon: <GitCompareArrows className="w-3.5 h-3.5 text-vx-accent" />,
                onClick: () => toggleCheck(rel),
              },
              ...(otherEntry
                ? [
                    {
                      label: t("gallery.contextMenu.compareWith", {
                        name: fileNameOf(otherEntry.assetRef.relPath),
                      }),
                      icon: <GitCompareArrows className="w-3.5 h-3.5 text-vx-studio" />,
                      onClick: () =>
                        ctx.host.selection.openCompare({
                          left: otherEntry,
                          right: entry,
                          leftLabel: fileNameOf(otherEntry.assetRef.relPath),
                          rightLabel: fileNameOf(rel),
                          title: `${fileNameOf(otherEntry.assetRef.relPath)} ⇄ ${fileNameOf(rel)}`,
                        }),
                    },
                  ]
                : []),
            ]
          : []),
        { type: "separator" },
        {
          label: t("gallery.contextMenu.copyRelativePath"),
          icon: <Copy className="w-3.5 h-3.5 text-vx-ink-muted" />,
          onClick: () => copyToClipboard(rel, t("gallery.contextMenu.relativePathLabel")),
        },
        ...(entry.assetRef.locator.kind === "disk"
          ? [
              {
                label: t("gallery.contextMenu.copyAbsolutePath"),
                icon: <Copy className="w-3.5 h-3.5 text-vx-ink-muted" />,
                onClick: () => {
                  if (entry.assetRef.locator.kind === "disk") {
                    copyToClipboard(
                      entry.assetRef.locator.absPath,
                      t("gallery.contextMenu.absolutePathLabel"),
                    );
                  }
                },
              },
            ]
          : []),
        ],
      );
    },
    [
      ctx,
      scan,
      activeWorkspace,
      hasDiffView,
      replaceScanEntry,
      handleSelectEntry,
      handleInspectEntry,
      handleCacheLargeEntry,
      handleEvictLargeEntry,
      handleDownloadEntry,
      toggleCheck,
      copyToClipboard,
      t,
    ],
  );

  const compareTwoChecked = () => {
    if (!hasDiffView || checkedPaths.length !== 2 || !scan) return;
    const left = scan.entries.find((e) => e.assetRef.relPath === checkedPaths[0]) ?? null;
    const right = scan.entries.find((e) => e.assetRef.relPath === checkedPaths[1]) ?? null;
    if (!left || !right) return;
    ctx.host.selection.openCompare({
      left,
      right,
      leftLabel: fileNameOf(left.assetRef.relPath),
      rightLabel: fileNameOf(right.assetRef.relPath),
      title: `${fileNameOf(left.assetRef.relPath)} ⇄ ${fileNameOf(right.assetRef.relPath)}`,
    });
  };

  const handleFolderContextMenu = (e: React.MouseEvent, node: FolderNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    const folderPath = node?.path ?? "";
    const folderName = node?.name ?? t("gallery.tree.allRoot");
    const entries: ContextMenuEntry[] = [
      { type: "header", label: folderName },
      {
        label: t("gallery.treeMenu.selectFolder"),
        icon: <FolderOpen className="w-3.5 h-3.5 text-vx-studio" />,
        checked: selectedDir === folderPath,
        onClick: () => setSelectedDir(folderPath),
      },
      {
        label: t("gallery.treeMenu.includeSubdirs"),
        checked: includeSubdirs,
        onClick: () => setIncludeSubdirs((v) => !v),
      },
      { type: "separator" },
      {
        label: t("gallery.treeMenu.expandAll"),
        icon: <Maximize2 className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: expandAllDirs,
      },
      {
        label: t("gallery.treeMenu.collapseAll"),
        icon: <Minimize2 className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: collapseAllDirs,
      },
      ...(folderPath
        ? [
            { type: "separator" as const },
            {
              label: t("gallery.treeMenu.copyFolderPath"),
              icon: <Copy className="w-3.5 h-3.5 text-vx-ink-muted" />,
              onClick: () => copyToClipboard(folderPath, t("gallery.treeMenu.folderPathLabel")),
            },
          ]
        : []),
    ];
    ctx.host.showScopedContextMenu(
      "folder.node",
      { workspace: activeWorkspace, folderPath, folderName },
      e.clientX,
      e.clientY,
      entries,
    );
  };

  // Dedicated Folder Tree sidebar (resizable & collapsible)
  const renderSidebar = () =>
    !sidebarOpen || !scan ? null : (
      <ResizablePane
        side="right"
        defaultWidth={216}
        minWidth={168}
        maxWidth={440}
        storageKey="vexel.pane.galleryFolderTree"
        className="bg-vx-rail border-r border-vx-line-strong"
      >
        <div className="h-10 px-2.5 border-b border-vx-line-strong flex items-center justify-between gap-1 shrink-0">
          <span className="vx-eyebrow truncate">
            {t("gallery.tree.heading", { count: formatNumber(scan.directories.length) })}
          </span>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              title={t("gallery.tree.expandAll")}
              onClick={expandAllDirs}
              className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
            <button
              type="button"
              title={t("gallery.tree.collapseAll")}
              onClick={collapseAllDirs}
              className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
            >
              <Minimize2 className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => setIncludeSubdirs((v) => !v)}
              className={`text-[10px] px-1.5 py-0.5 rounded-[4px] border whitespace-nowrap cursor-pointer ${
                includeSubdirs
                  ? "border-vx-studio/40 bg-vx-studio/12 text-[#67c2ff]"
                  : "border-vx-line bg-vx-surface text-vx-ink-muted"
              }`}
            >
              {includeSubdirs ? t("gallery.tree.includeSubdirs") : t("gallery.tree.currentDirOnly")}
            </button>
            <button
              type="button"
              title={t("gallery.tree.collapseSidebar")}
              onClick={() => setSidebarOpen(false)}
              className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120"
            >
              <PanelLeft className="w-3 h-3" />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 flex flex-col p-2 overflow-hidden">
          <div className="flex-1 overflow-y-auto flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => setSelectedDir("")}
              onContextMenu={(e) => handleFolderContextMenu(e, null)}
              className={`h-6 px-2 rounded-[6px] flex items-center justify-between text-[11.5px] cursor-pointer shrink-0 transition-colors duration-120 ${
                selectedDir === ""
                  ? "bg-white/[0.075] text-vx-ink font-medium"
                  : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
              }`}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <FolderOpen className="w-3 h-3 text-vx-studio shrink-0" />
                <span>{t("gallery.tree.allRoot")}</span>
              </span>
              <span className="vx-mono text-[10px] text-vx-ink-muted">
                {formatNumber(scan.totalFiles)}
              </span>
            </button>

            {visibleFolders.map((node) => {
              const hasChildren = node.children.length > 0;
              const isExpanded = hasChildren && expandedDirs.has(node.path);
              const active = selectedDir === node.path;
              const displayCount = includeSubdirs ? node.totalCount : node.directCount;
              return (
                <div
                  key={node.path}
                  onClick={() => setSelectedDir(node.path)}
                  onContextMenu={(e) => handleFolderContextMenu(e, node)}
                  onDoubleClick={() => {
                    if (hasChildren) toggleExpandDir(node.path);
                  }}
                  style={{ paddingLeft: `${6 + node.depth * 12}px` }}
                  className={`h-6 pr-2 rounded-[6px] flex items-center justify-between gap-1 text-[11.5px] cursor-pointer shrink-0 select-none transition-colors duration-120 ${
                    active
                      ? "bg-white/[0.075] text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
                  }`}
                >
                  <span className="inline-flex items-center gap-1 min-w-0 flex-1">
                    {hasChildren ? (
                      <button
                        type="button"
                        aria-label={
                          isExpanded
                            ? t("gallery.tree.collapseFolder")
                            : t("gallery.tree.expandFolder")
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleExpandDir(node.path);
                        }}
                        className="w-4 h-4 rounded-[3px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.08] shrink-0 cursor-pointer"
                      >
                        {isExpanded ? (
                          <ChevronDown className="w-3 h-3" />
                        ) : (
                          <ChevronRight className="w-3 h-3" />
                        )}
                      </button>
                    ) : (
                      <span className="w-4 h-4 inline-flex items-center justify-center shrink-0">
                        <Folder
                          className={`w-3 h-3 ${active ? "text-vx-studio" : "text-vx-ink-muted/75"}`}
                        />
                      </span>
                    )}
                    <span className="truncate" title={node.path}>
                      {node.name}
                    </span>
                  </span>
                  <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                    {formatNumber(displayCount)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </ResizablePane>
    );

  // Zero-Config Launchpad when no local or NAS browsable workspace is active
  if (
    !activeWorkspace ||
    (activeWorkspace.sourceKind !== "local" && activeWorkspace.sourceKind !== "nas")
  ) {
    return (
      <div className="flex-1 h-full flex min-h-0 bg-vx-ground relative">
        <div className="flex-1 flex flex-col items-center justify-center p-10 bg-vx-ground">
          <div className="w-full max-w-[700px] flex flex-col gap-6">
            <div>
              <div className="inline-flex items-center gap-2.5 mb-3">
                <StatusPill tone="synced">{t("gallery.empty.badge")}</StatusPill>
                <span className="vx-mono text-[11px] text-vx-ink-muted">
                  {hasDiffView
                    ? t("gallery.empty.taglineWithDiff")
                    : t("gallery.empty.tagline")}
                </span>
              </div>
              <h1 className="vx-display text-[30px] leading-[36px] font-semibold tracking-[-0.025em] text-vx-ink">
                {hasDiffView ? t("gallery.empty.titleWithDiff") : t("gallery.empty.title")}
              </h1>
              <p className="text-[13px] leading-[20px] text-vx-ink-soft mt-2.5">
                {hasDiffView
                  ? t("gallery.empty.subtitleWithDiff")
                  : t("gallery.empty.subtitle")}
              </p>
            </div>

            <div
              className={
                hasDiffView
                  ? "grid grid-cols-1 md:grid-cols-3 gap-3"
                  : "grid grid-cols-1 max-w-[360px] gap-3"
              }
            >
              <button
                type="button"
                onClick={handleOpenFolder}
                className="group text-left rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2.5 hover:border-white/[0.16] hover:bg-vx-elevated/45 transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] cursor-pointer"
              >
                <div className="flex items-center justify-between">
                  <FolderOpen className="w-4 h-4 text-vx-studio" />
                  <Kbd>Ctrl O</Kbd>
                </div>
                <div className="text-[13px] font-medium text-vx-ink">
                  {t("gallery.empty.cardOpenFolderTitle")}
                </div>
                <p className="text-[11.5px] leading-[17px] text-vx-ink-soft">
                  {t("gallery.empty.cardOpenFolderDesc")}
                </p>
              </button>

              {hasDiffView && (
                <>
                  <button
                    type="button"
                    onClick={handleAdhocCompareFiles}
                    className="group text-left rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2.5 hover:border-white/[0.16] hover:bg-vx-elevated/45 transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] cursor-pointer"
                  >
                    <GitCompareArrows className="w-4 h-4 text-vx-accent" />
                    <div className="text-[13px] font-medium text-vx-ink">
                      {t("gallery.empty.cardCompareFilesTitle")}
                    </div>
                    <p className="text-[11.5px] leading-[17px] text-vx-ink-soft">
                      {t("gallery.empty.cardCompareFilesDesc")}
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={handleAdhocCompareFolders}
                    className="group text-left rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2.5 hover:border-white/[0.16] hover:bg-vx-elevated/45 transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] cursor-pointer"
                  >
                    <Database className="w-4 h-4 text-vx-ok" />
                    <div className="text-[13px] font-medium text-vx-ink">
                      {t("gallery.empty.cardCompareFoldersTitle")}
                    </div>
                    <p className="text-[11.5px] leading-[17px] text-vx-ink-soft">
                      {t("gallery.empty.cardCompareFoldersDesc")}
                    </p>
                  </button>
                </>
              )}
            </div>

            <div className="pt-3 border-t border-vx-line flex items-center justify-between gap-4 flex-wrap vx-mono text-[10.5px] text-vx-ink-muted">
              <span>{t("gallery.empty.footerFormats")}</span>
              <span>{t("gallery.empty.footerShortcuts")}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 h-full flex min-h-0 bg-vx-ground">
      {renderSidebar()}

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Filter & Toolbar (40px, structural split) */}
        <div className="h-10 px-3 border-b border-vx-line-strong bg-vx-rail flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {!sidebarOpen && (
              <button
                type="button"
                title={t("gallery.toolbar.expandSidebar")}
                onClick={() => setSidebarOpen(true)}
                className="w-6 h-6 rounded-[6px] inline-flex items-center justify-center text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120 shrink-0"
              >
                <PanelLeft className="w-3.5 h-3.5" />
              </button>
            )}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-vx-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("gallery.toolbar.searchPlaceholder")}
                className="pl-8 w-52 h-7"
              />
            </div>

            <div className="flex items-center gap-0.5 rounded-[6px] border border-vx-line bg-vx-surface p-0.5">
              {(
                [
                  ["all", t("gallery.filter.all")],
                  ["image", t("gallery.filter.image")],
                  ["psd", t("gallery.filter.psd")],
                  ["spine", t("gallery.filter.spine")],
                  ["font", t("gallery.filter.font")],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKindFilter(k)}
                  className={`h-[22px] px-2 rounded-[4px] text-[11px] cursor-pointer transition-colors duration-120 ${
                    kindFilter === k
                      ? "bg-vx-elevated text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.04]"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {galleryToolbarActions.map(({ pluginId, action }) => {
              const ActionComponent = action.Component;
              const slotKey = `${pluginId}:${action.id}`;
              return (
                <ToolbarSlotErrorBoundary key={slotKey} slotId={slotKey}>
                  <ActionComponent
                    workspace={activeWorkspace}
                    refreshWorkspace={refreshActiveWorkspace}
                  />
                </ToolbarSlotErrorBoundary>
              );
            })}

            {hasDiffView && checkedPaths.length > 0 && (
              <div className="flex items-center gap-1">
                {checkedPaths.length === 2 ? (
                  <Button
                    variant="studio"
                    size="sm"
                    icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                    onClick={compareTwoChecked}
                  >
                    {t("gallery.toolbar.compareSelectedTwo")}
                  </Button>
                ) : (
                  <span className="h-6 px-2 rounded-[6px] border border-vx-studio/35 bg-vx-studio/10 text-[11px] vx-mono text-vx-ink-soft inline-flex items-center whitespace-nowrap">
                    {checkedPaths.length > 2
                      ? t("gallery.toolbar.selectedTooMany", { count: checkedPaths.length })
                      : t("gallery.toolbar.selectedCount", { count: checkedPaths.length })}
                  </span>
                )}
                <button
                  type="button"
                  title={t("gallery.toolbar.clearSelection")}
                  onClick={() => setCheckedPaths([])}
                  className="w-6 h-6 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-vx-ink-muted hover:text-vx-ink inline-flex items-center justify-center cursor-pointer transition-colors duration-120"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}

            <Select
              size="sm"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              title={t("gallery.sort.label")}
              wrapperClassName="w-[104px]"
            >
              <option value="name">{t("gallery.sort.byPath")}</option>
              <option value="size">{t("gallery.sort.bySize")}</option>
              <option value="resolution">{t("gallery.sort.byResolution")}</option>
              <option value="mtime">{t("gallery.sort.byMtime")}</option>
            </Select>

            <div className="inline-flex rounded-[6px] border border-vx-line bg-vx-surface p-0.5">
              <button
                type="button"
                title={t("gallery.toolbar.viewGrid")}
                onClick={() => setViewMode("grid")}
                className={`w-6 h-5 rounded-[4px] inline-flex items-center justify-center cursor-pointer transition-colors duration-120 ${
                  viewMode === "grid" ? "bg-vx-elevated text-vx-ink" : "text-vx-ink-muted hover:text-vx-ink"
                }`}
              >
                <Grid2X2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title={t("gallery.toolbar.viewList")}
                onClick={() => setViewMode("list")}
                className={`w-6 h-5 rounded-[4px] inline-flex items-center justify-center cursor-pointer transition-colors duration-120 ${
                  viewMode === "list" ? "bg-vx-elevated text-vx-ink" : "text-vx-ink-muted hover:text-vx-ink"
                }`}
              >
                <List className="w-3.5 h-3.5" />
              </button>
            </div>

            <Button
              variant="ghost"
              size="sm"
              title={t("gallery.toolbar.rescan")}
              icon={<RefreshCw className={`w-3.5 h-3.5 ${scanning ? "animate-spin" : ""}`} />}
              onClick={() => void refreshActiveWorkspace()}
            />
          </div>
        </div>

        {/* Status Bar Strip */}
        <div className="h-7 px-3 border-b border-vx-line bg-vx-ground flex items-center justify-between gap-3 text-[11px] text-vx-ink-muted vx-mono shrink-0">
          <span className="truncate">
            {t("gallery.status.summary", {
              workspace: activeWorkspace.name,
              dir: selectedDir || t("gallery.status.rootDir"),
              shown: formatNumber(filteredEntries.length),
              total: formatNumber(scan?.totalFiles ?? 0),
              count: scan?.totalFiles ?? 0,
              size: formatBytes(scan?.totalBytes ?? 0),
            })}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {viewMode === "grid" && (
              <div className="inline-flex items-center gap-1.5">
                <Slider
                  min={108}
                  max={268}
                  step={8}
                  value={cardSize}
                  onChange={(e) => setCardSize(Number(e.target.value))}
                  aria-label={t("gallery.status.cardSizeAria")}
                  className="w-20"
                />
                <span className="w-10 text-right">{cardSize}px</span>
              </div>
            )}
            {hasDiffView && <span className="hidden xl:inline">{t("gallery.status.diffHint")}</span>}
          </div>
        </div>

        {/* 60fps Virtualized Grid / List */}
        <div
          ref={scrollRef}
          onWheel={(e) => {
            if (e.ctrlKey && viewMode === "grid") {
              e.preventDefault();
              setCardSize((s) => Math.max(108, Math.min(268, s + (e.deltaY < 0 ? 14 : -14))));
            }
          }}
          className="flex-1 overflow-y-auto px-3 py-3"
        >
          {filteredEntries.length === 0 ? (
            <div className="h-full flex items-center justify-center text-[12.5px] text-vx-ink-muted">
              {scanning ? t("gallery.list.scanning") : t("gallery.list.noResults")}
            </div>
          ) : (
            <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
              {virtualizer.getVirtualItems().map((vRow) => {
                if (viewMode === "list") {
                  const entry = filteredEntries[vRow.index];
                  const isSel = selectedPath === entry.assetRef.relPath;
                  const isChk = checkedSet.has(entry.assetRef.relPath);
                  return (
                    <div
                      key={vRow.key}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      onClick={() => handleSelectEntry(entry)}
                      onDoubleClick={() => {
                        if (hasDiffView) handleInspectEntry(entry);
                      }}
                      onContextMenu={(e) => handleEntryContextMenu(e, entry)}
                      className={`px-2.5 flex items-center justify-between gap-3 rounded-[6px] cursor-pointer text-[12px] transition-colors duration-120 ${
                        isSel
                          ? "bg-white/[0.075] text-vx-ink shadow-[inset_2px_0_0_var(--vx-studio)]"
                          : "text-vx-ink-soft hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        {hasDiffView && (
                          <Checkbox
                            checked={isChk}
                            onChange={() => toggleCheck(entry.assetRef.relPath)}
                            onClick={(e) => e.stopPropagation()}
                          />
                        )}
                        <span className="truncate text-vx-ink">{entry.assetRef.relPath}</span>
                      </div>
                      <div className="flex items-center gap-4 vx-mono text-[11px] text-vx-ink-muted shrink-0">
                        {(() => {
                          const cs = getLargeCacheState(entry);
                          if (!cs) return null;
                          return (
                            <span
                              className={`px-1.5 py-0.5 rounded-[4px] text-[10px] border leading-none ${
                                cs === "cached"
                                  ? "bg-vx-ok/15 border-vx-ok/35 text-[#6ee7b7]"
                                  : cs === "stale"
                                    ? "bg-vx-warn/20 border-vx-warn/45 text-[#fde68a]"
                                    : "bg-white/[0.04] border-vx-line text-vx-ink-muted"
                              }`}
                            >
                              {cs === "cached"
                                ? t("gallery.largeCache.badgeCached")
                                : cs === "stale"
                                  ? t("gallery.largeCache.badgeStale")
                                  : t("gallery.largeCache.badgeUncached")}
                            </span>
                          );
                        })()}
                        <span>{entry.width && entry.height ? `${entry.width}×${entry.height}` : "—"}</span>
                        <span className="w-16 text-right">{formatBytes(entry.sizeBytes)}</span>
                      </div>
                    </div>
                  );
                }

                const startIdx = vRow.index * cols;
                const rowItems = filteredEntries.slice(startIdx, startIdx + cols);
                return (
                  <div
                    key={vRow.key}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vRow.start}px)`,
                      display: "grid",
                      gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                      gap: "10px",
                    }}
                  >
                    {rowItems.map((entry) => {
                      const rel = entry.assetRef.relPath;
                      const showThumb = entry.kind === "image" || entry.kind === "psd";
                      return (
                        <AssetGridCard
                          key={rel}
                          entry={entry}
                          thumbUrl={showThumb ? ctx.host.assetUrl("thumb", entry.assetRef) : null}
                          cardSize={cardSize}
                          isSelected={selectedPath === rel}
                          isChecked={checkedSet.has(rel)}
                          canStage={hasDiffView}
                          locale={locale}
                          t={t}
                          onSelect={handleSelectEntry}
                          onInspect={handleInspectEntry}
                          onToggleCheck={toggleCheck}
                          onContextMenu={handleEntryContextMenu}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Double-click Large PSD Download Confirmation & Progress Modal */}
      {largePsdPrompt && (() => {
        const promptState = getLargeCacheState(largePsdPrompt);
        const isStale = promptState === "stale";
        const thresholdMb = getLargeThresholdMb(largePsdPrompt);
        const downloading = Boolean(cacheTransfer && cacheTransfer.inModal);
        const pct = Math.max(0, Math.min(100, cacheTransfer?.percent ?? 0));
        return (
          <div
            className="fixed inset-0 z-[92] bg-black/65 flex items-center justify-center p-4"
            onPointerDown={() => {
              if (!downloading) setLargePsdPrompt(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              onPointerDown={(e) => e.stopPropagation()}
              className="w-full max-w-[468px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_60px_rgba(0,0,0,0.62)] overflow-hidden"
            >
              <div className="px-5 py-3.5 border-b border-vx-line flex items-center gap-2.5">
                <HardDriveDownload className="w-4 h-4 text-vx-studio shrink-0" />
                <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                  {isStale
                    ? t("gallery.largeCache.modalTitleStale")
                    : t("gallery.largeCache.modalTitleUncached")}
                </h2>
              </div>

              <div className="px-5 py-4 flex flex-col gap-3 text-[12px] text-vx-ink-soft leading-[19px]">
                <div className="rounded-[6px] border border-vx-line bg-vx-surface px-3 py-2 flex items-center justify-between gap-3">
                  <span className="vx-mono text-[11.5px] text-vx-ink truncate">
                    {fileNameOf(largePsdPrompt.assetRef.relPath)}
                  </span>
                  <span className="vx-mono text-[11px] text-[#8fd3ff] shrink-0">
                    {formatBytes(largePsdPrompt.sizeBytes)}
                  </span>
                </div>

                <p>
                  {isStale
                    ? t("gallery.largeCache.modalDescStale")
                    : t("gallery.largeCache.modalDescUncached", { thresholdMb })}
                </p>

                {downloading && cacheTransfer && (
                  <div className="rounded-[6px] border border-vx-studio/35 bg-vx-ground px-3 py-2.5 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[11px] vx-mono">
                      <span className="text-vx-ink flex items-center gap-1.5">
                        <Loader2 className="w-3 h-3 animate-spin text-vx-studio" />
                        {cacheTransfer.phase === "finalizing"
                          ? t("gallery.largeCache.phaseFinalizing")
                          : t("gallery.largeCache.phaseCopying")}
                      </span>
                      <span className="text-[#8fd3ff]">{pct.toFixed(1)}%</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                      <div
                        className="h-full bg-vx-studio transition-[width] duration-100 ease-out"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10.5px] vx-mono text-vx-ink-muted">
                      <span>
                        {formatBytes(cacheTransfer.copiedBytes)} / {formatBytes(cacheTransfer.totalBytes)}
                      </span>
                      <span>{formatSpeed(cacheTransfer.bytesPerSec)}</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="px-5 py-3 border-t border-vx-line bg-vx-ground flex items-center justify-between gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={downloading}
                  onClick={() => {
                    const target = largePsdPrompt;
                    setLargePsdPrompt(null);
                    ctx.host.selection.openInspect(target, filteredEntriesRef.current);
                  }}
                >
                  {t("gallery.largeCache.btnSkipPreview")}
                </Button>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={downloading}
                    onClick={() => setLargePsdPrompt(null)}
                  >
                    {t("gallery.largeCache.btnCancel")}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={downloading}
                    icon={
                      downloading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <HardDriveDownload className="w-3.5 h-3.5" />
                      )
                    }
                    onClick={() =>
                      void handleCacheLargeEntry(largePsdPrompt, { openAfter: true, inModal: true })
                    }
                  >
                    {downloading
                      ? t("gallery.largeCache.btnDownloading")
                      : isStale
                        ? t("gallery.largeCache.btnUpdateAndOpen")
                        : t("gallery.largeCache.btnDownloadAndOpen")}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Floating Transfer Progress Toast for Context-Menu Cache Downloads */}
      {cacheTransfer && !cacheTransfer.inModal && (
        <div className="fixed bottom-4 right-4 z-[85] w-[320px] rounded-[10px] border border-vx-studio/45 bg-vx-rail/96 shadow-[0_18px_48px_rgba(0,0,0,0.58)] p-3 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium text-vx-ink truncate flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-vx-studio shrink-0" />
              <span className="truncate">{fileNameOf(cacheTransfer.relPath)}</span>
            </span>
            <span className="vx-mono text-[11px] text-[#8fd3ff] shrink-0">
              {cacheTransfer.percent.toFixed(1)}%
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
            <div
              className="h-full bg-vx-studio transition-[width] duration-100 ease-out"
              style={{ width: `${Math.max(0, Math.min(100, cacheTransfer.percent))}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[10.5px] vx-mono text-vx-ink-muted">
            <span>
              {formatBytes(cacheTransfer.copiedBytes)} / {formatBytes(cacheTransfer.totalBytes)}
            </span>
            <span>{formatSpeed(cacheTransfer.bytesPerSec)}</span>
          </div>
        </div>
      )}
    </div>
  );
}
