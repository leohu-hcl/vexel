import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Bone,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Eye,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  GitCompareArrows,
  Grid2X2,
  History,
  List,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  Search,
  Server,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { Button, ConfirmDialog, Input, StatusPill } from "@vexel/ui-kit";
import type {
  AdhocDiffSummary,
  AssetEntry,
  AssetKind,
  LocalScanResult,
  PluginContext,
  WorkspaceConfig,
} from "@vexel/sdk";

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

interface FolderNode {
  path: string;
  name: string;
  depth: number;
  totalCount: number;
  directCount: number;
  children: FolderNode[];
}

function buildFolderTree(entries: AssetEntry[], directories: string[]): FolderNode[] {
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
    nodes.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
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
  onSelect: (entry: AssetEntry) => void;
  onInspect: (entry: AssetEntry) => void;
  onToggleCheck: (relPath: string) => void;
  onContextMenu: (e: React.MouseEvent, entry: AssetEntry) => void;
}) {
  const rel = entry.assetRef.relPath;
  const name = fileNameOf(rel);
  return (
    <div
      onClick={() => onSelect(entry)}
      onDoubleClick={() => onInspect(entry)}
      onContextMenu={(e) => onContextMenu(e, entry)}
      className={`group rounded-[7px] border overflow-hidden flex flex-col cursor-pointer transition-colors ${
        isSelected
          ? "border-vx-studio bg-vx-studio/10"
          : "border-vx-line bg-vx-surface hover:border-white/18"
      }`}
    >
      <div
        style={{ height: `${cardSize}px` }}
        className="relative vx-checkerboard flex items-center justify-center overflow-hidden"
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

        <label
          onClick={(e) => e.stopPropagation()}
          className={`absolute top-1.5 left-1.5 w-5 h-5 rounded-[4px] bg-vx-ground/80 border border-vx-line flex items-center justify-center cursor-pointer transition-opacity ${
            isChecked ? "opacity-100 border-vx-studio" : "opacity-0 group-hover:opacity-100"
          }`}
        >
          <input
            type="checkbox"
            checked={isChecked}
            onChange={() => onToggleCheck(rel)}
            className="accent-vx-studio cursor-pointer"
          />
        </label>

        <button
          type="button"
          title="全屏检视"
          onClick={(e) => {
            e.stopPropagation();
            onInspect(entry);
          }}
          className="absolute top-1.5 right-1.5 w-6 h-6 rounded-[5px] bg-vx-ground/80 border border-vx-line text-vx-ink-soft hover:text-vx-ink opacity-0 group-hover:opacity-100 inline-flex items-center justify-center cursor-pointer"
        >
          <Eye className="w-3.5 h-3.5" />
        </button>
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
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>(() => ctx.host.workspaces.list());
  const [activeWsId, setActiveWsId] = useState<string | null>(() => ctx.host.workspaces.activeId());
  const [scan, setScan] = useState<LocalScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [snapshotting, setSnapshotting] = useState(false);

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
  const [confirmRemoveWs, setConfirmRemoveWs] = useState<WorkspaceConfig | null>(null);
  const [removingWs, setRemovingWs] = useState(false);
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  const [renameWsDraft, setRenameWsDraft] = useState("");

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
    void ctx.host.workspaces.refresh().then(sync);
    return () => sub.dispose();
  }, [ctx]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWsId) ?? null,
    [workspaces, activeWsId],
  );

  const activeWorkspaceId = activeWorkspace?.id ?? null;
  const activeWorkspaceKind = activeWorkspace?.sourceKind ?? null;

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
        if (alive) ctx.host.toast("error", `扫描目录失败: ${String(err)}`);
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
    const picked = await ctx.host.pickFolder("选择要直连浏览的本地美术目录");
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
      ctx.host.toast("success", `已挂载本地目录：${res.workspace.name}（${res.scan.totalFiles} 项）`);
    } catch (err) {
      ctx.host.toast("error", `打开目录失败: ${String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const handleAdhocCompareFiles = async () => {
    const files = await ctx.host.pickFiles("选择 2 张图片进行 4 模式视觉对比", true);
    if (files.length < 2) {
      if (files.length === 1) ctx.host.toast("info", "请一次选择 2 个文件进行对比");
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
      ctx.host.toast("success", `已创建临时双图对比：${res.workspace.name}`);
    } catch (err) {
      ctx.host.toast("error", `创建对比失败: ${String(err)}`);
    }
  };

  const handleAdhocCompareFolders = async () => {
    const left = await ctx.host.pickFolder("选择旧版目录（Left / Base）");
    if (!left) return;
    const right = await ctx.host.pickFolder("选择新版目录（Right / Head）");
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
        ctx.host.focusView("image-diff");
      }
      ctx.host.toast("success", `目录对比完成：发现 ${res.diff.items.length} 项差异`);
    } catch (err) {
      ctx.host.toast("error", `目录对比失败: ${String(err)}`);
    }
  };

  const folderTree = useMemo(
    () => (scan ? buildFolderTree(scan.entries, scan.directories) : []),
    [scan],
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

  const handleInspectEntry = useCallback(
    (entry: AssetEntry) => {
      ctx.host.selection.openInspect(entry, filteredEntriesRef.current);
    },
    [ctx],
  );

  const copyToClipboard = useCallback(
    (text: string, label: string) => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(text)
          .then(() => ctx.host.toast("success", `已复制${label}：${text}`))
          .catch(() => ctx.host.toast("error", "写入剪贴板失败"));
      }
    },
    [ctx],
  );

  const handleEntryContextMenu = useCallback(
    (e: React.MouseEvent, entry: AssetEntry) => {
      e.preventDefault();
      e.stopPropagation();
      handleSelectEntry(entry);
      const rel = entry.assetRef.relPath;
      const curChecked = checkedPathsRef.current;
      const isChecked = curChecked.includes(rel);
      const otherChecked = curChecked.filter((p) => p !== rel);
      const otherEntry =
        otherChecked.length === 1
          ? (scan?.entries.find((it) => it.assetRef.relPath === otherChecked[0]) ?? null)
          : null;

      ctx.host.showContextMenu(e.clientX, e.clientY, [
        { type: "header", label: fileNameOf(rel) },
        {
          label: "在舞台检视",
          icon: <Eye className="w-3.5 h-3.5 text-vx-studio" />,
          onClick: () => handleInspectEntry(entry),
        },
        {
          label: isChecked ? "取消对比勾选" : "勾选用于对比",
          icon: <GitCompareArrows className="w-3.5 h-3.5 text-vx-accent" />,
          onClick: () => toggleCheck(rel),
        },
        ...(otherEntry
          ? [
              {
                label: `与 ${fileNameOf(otherEntry.assetRef.relPath)} 对比`,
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
        { type: "separator" },
        {
          label: "复制相对路径",
          icon: <Copy className="w-3.5 h-3.5 text-vx-ink-muted" />,
          onClick: () => copyToClipboard(rel, "相对路径"),
        },
        ...(entry.assetRef.locator.kind === "disk"
          ? [
              {
                label: "复制本机绝对路径",
                icon: <Copy className="w-3.5 h-3.5 text-vx-ink-muted" />,
                onClick: () => {
                  if (entry.assetRef.locator.kind === "disk") {
                    copyToClipboard(entry.assetRef.locator.absPath, "绝对路径");
                  }
                },
              },
            ]
          : []),
      ]);
    },
    [ctx, scan, handleSelectEntry, handleInspectEntry, toggleCheck, copyToClipboard],
  );

  const compareTwoChecked = () => {
    if (checkedPaths.length !== 2 || !scan) return;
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

  const handleEnableLocalSnapshots = async () => {
    if (!activeWorkspace) return;
    setSnapshotting(true);
    try {
      await ctx.host.call("snapshot", "attach", {
        workspaceId: activeWorkspace.id,
        createInitialSnapshot: true,
        initialNote: "启用本地 CAS 快照（初始基线）",
      });
      await ctx.host.workspaces.refresh();
      ctx.host.toast("success", `已为「${activeWorkspace.name}」启用本地快照并生成初始基线 r001`);
    } catch (err) {
      ctx.host.toast("error", `启用本地快照失败: ${String(err)}`);
    } finally {
      setSnapshotting(false);
    }
  };

  const handleQuickSnapshot = async () => {
    if (!activeWorkspace) return;
    setSnapshotting(true);
    try {
      const res = await ctx.host.call<{
        created: boolean;
        revision?: { id: string } | null;
      }>("snapshot", "create", {
        workspaceId: activeWorkspace.id,
        note: "画廊快捷快照",
        triggerKind: "manual",
      });
      if (!res.created) {
        ctx.host.toast("info", "当前目录与最新快照一致，无新增变更");
      } else {
        ctx.host.toast("success", `已拍摄新快照 ${res.revision?.id ?? ""}`);
      }
    } catch (err) {
      ctx.host.toast("error", `拍摄快照失败: ${String(err)}`);
    } finally {
      setSnapshotting(false);
    }
  };

  const handleSaveRenameWs = async (wsId: string) => {
    const trimmed = renameWsDraft.trim();
    if (!trimmed) {
      ctx.host.toast("error", "工作区名称不能为空");
      return;
    }
    try {
      await ctx.host.workspaces.rename(wsId, trimmed);
      setRenamingWsId(null);
      setRenameWsDraft("");
      ctx.host.toast("success", `工作区已重命名为「${trimmed}」`);
    } catch (err) {
      ctx.host.toast("error", `重命名工作区失败: ${String(err)}`);
    }
  };

  // Left Workspace + Folder Tree sidebar
  const renderSidebar = () => (
    <aside className="w-[232px] shrink-0 bg-vx-rail border-r border-vx-line-strong flex flex-col overflow-hidden">
      <div className="p-2.5 border-b border-vx-line flex flex-col gap-1.5">
        <div className="flex items-center justify-between px-1">
          <span className="text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-muted">
            Workspaces
          </span>
          <button
            type="button"
            onClick={handleOpenFolder}
            className="text-[11px] text-vx-studio hover:underline cursor-pointer"
          >
            + 打开目录
          </button>
        </div>

        {workspaces.length === 0 ? (
          <div className="px-2 py-2 text-[11px] text-vx-ink-muted">
            尚未挂载目录，直接打开即可浏览
          </div>
        ) : (
          <div className="flex flex-col gap-0.5 max-h-[168px] overflow-y-auto">
            {workspaces.map((ws) => {
              const active = ws.id === activeWsId;
              const isRenaming = renamingWsId === ws.id;
              return (
                <div
                  key={ws.id}
                  onClick={() => {
                    if (isRenaming) return;
                    ctx.host.workspaces.setActive(ws.id);
                    if (ws.sourceKind === "adhoc") ctx.host.focusView("image-diff");
                  }}
                  className={`group h-7 px-2 rounded-[6px] flex items-center justify-between gap-1.5 cursor-pointer text-[11.5px] ${
                    active
                      ? "bg-white/[0.08] text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
                  }`}
                >
                  {isRenaming ? (
                    <div
                      className="flex items-center gap-1 flex-1 min-w-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        autoFocus
                        value={renameWsDraft}
                        onChange={(e) => setRenameWsDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSaveRenameWs(ws.id);
                          } else if (e.key === "Escape") {
                            setRenamingWsId(null);
                            setRenameWsDraft("");
                          }
                        }}
                        className="flex-1 min-w-0 h-5 px-1.5 rounded bg-vx-surface border border-vx-studio/60 text-[11px] text-vx-ink outline-none"
                      />
                      <button
                        type="button"
                        title="保存名称"
                        onClick={() => void handleSaveRenameWs(ws.id)}
                        className="text-vx-studio hover:text-vx-ink cursor-pointer shrink-0"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        title="取消"
                        onClick={() => {
                          setRenamingWsId(null);
                          setRenameWsDraft("");
                        }}
                        className="text-vx-ink-muted hover:text-vx-ink cursor-pointer shrink-0"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                        {ws.sourceKind === "adhoc" ? (
                          <GitCompareArrows className="w-3.5 h-3.5 text-vx-accent shrink-0" />
                        ) : ws.sourceKind === "nas" ? (
                          <Server className="w-3.5 h-3.5 text-vx-ok shrink-0" />
                        ) : (
                          <FolderOpen className="w-3.5 h-3.5 text-vx-studio shrink-0" />
                        )}
                        <span className="truncate" title={ws.name}>
                          {ws.name}
                        </span>
                        {ws.versionProvider === "snapshot" && (
                          <span className="vx-mono text-[9px] px-1 rounded-[3px] bg-vx-accent/20 text-[#b5bdf8] shrink-0">
                            CAS
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100">
                        <button
                          type="button"
                          title="重命名工作区"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingWsId(ws.id);
                            setRenameWsDraft(ws.name);
                          }}
                          className="text-vx-ink-muted hover:text-vx-ink cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="移除工作区"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmRemoveWs(ws);
                          }}
                          className="text-vx-ink-muted hover:text-vx-danger cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="pt-1 mt-0.5 border-t border-vx-line/60 grid grid-cols-2 gap-1">
          <button
            type="button"
            onClick={handleAdhocCompareFiles}
            title="任选 2 张本地图片进入 4 模式视觉 Diff"
            className="h-6 px-1.5 rounded-[5px] border border-vx-line bg-vx-surface/70 hover:bg-white/[0.06] text-[10.5px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
          >
            <GitCompareArrows className="w-3 h-3 text-vx-accent shrink-0" />
            <span>双图对比</span>
          </button>
          <button
            type="button"
            onClick={handleAdhocCompareFolders}
            title="选择新旧 2 个本地文件夹自动配对差异"
            className="h-6 px-1.5 rounded-[5px] border border-vx-line bg-vx-surface/70 hover:bg-white/[0.06] text-[10.5px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
          >
            <Database className="w-3 h-3 text-vx-ok shrink-0" />
            <span>双目录对比</span>
          </button>
        </div>
      </div>

      {/* Collapsible Hierarchical Directory Tree for active workspace */}
      {scan && (
        <div className="flex-1 min-h-0 flex flex-col p-2 overflow-hidden">
          <div className="flex items-center justify-between gap-1 px-1.5 mb-1.5">
            <span className="text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-muted truncate">
              Folders ({scan.directories.length})
            </span>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                title="全部展开子目录"
                onClick={expandAllDirs}
                className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
              >
                <Maximize2 className="w-3 h-3" />
              </button>
              <button
                type="button"
                title="全部收起子目录"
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
                {includeSubdirs ? "含子目录" : "仅当前层"}
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => setSelectedDir("")}
              className={`h-6 px-2 rounded-[5px] flex items-center justify-between text-[11.5px] cursor-pointer shrink-0 ${
                selectedDir === ""
                  ? "bg-vx-studio/16 text-vx-ink font-medium"
                  : "text-vx-ink-soft hover:bg-white/[0.04]"
              }`}
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <FolderOpen className="w-3 h-3 text-vx-studio shrink-0" />
                <span>全部根目录</span>
              </span>
              <span className="vx-mono text-[10px] text-vx-ink-muted">{scan.totalFiles}</span>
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
                  onDoubleClick={() => {
                    if (hasChildren) toggleExpandDir(node.path);
                  }}
                  style={{ paddingLeft: `${6 + node.depth * 12}px` }}
                  className={`h-6 pr-2 rounded-[5px] flex items-center justify-between gap-1 text-[11.5px] cursor-pointer shrink-0 select-none ${
                    active
                      ? "bg-vx-studio/16 text-vx-ink font-medium"
                      : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
                  }`}
                >
                  <span className="inline-flex items-center gap-1 min-w-0 flex-1">
                    {hasChildren ? (
                      <button
                        type="button"
                        aria-label={isExpanded ? "收起目录" : "展开目录"}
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
                    {displayCount}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );

  const removeConfirmModal = (
    <ConfirmDialog
      open={Boolean(confirmRemoveWs)}
      title="确认移除工作区"
      description={
        confirmRemoveWs ? (
          <span>
            即将从 Vexel 移除工作区 <strong className="text-vx-ink">{confirmRemoveWs.name}</strong>
            。源目录中的原始文件不会被删除
            {confirmRemoveWs.versionProvider === "snapshot"
              ? "，但该工作区在 Vexel 内的 CAS 快照版本记录将被一并清理"
              : ""}
            。
          </span>
        ) : null
      }
      confirmText="确认移除"
      danger
      busy={removingWs}
      onCancel={() => setConfirmRemoveWs(null)}
      onConfirm={async () => {
        if (!confirmRemoveWs) return;
        setRemovingWs(true);
        try {
          await ctx.host.workspaces.remove(confirmRemoveWs.id);
          ctx.host.toast("info", `已移除工作区：${confirmRemoveWs.name}`);
          setConfirmRemoveWs(null);
        } catch (err) {
          ctx.host.toast("error", `移除工作区失败: ${String(err)}`);
        } finally {
          setRemovingWs(false);
        }
      }}
    />
  );

  // Zero-Config Launchpad when no local or NAS browsable workspace is active
  if (
    !activeWorkspace ||
    (activeWorkspace.sourceKind !== "local" && activeWorkspace.sourceKind !== "nas")
  ) {
    return (
      <div className="flex-1 h-full flex min-h-0">
        {renderSidebar()}
        {removeConfirmModal}
        <div className="flex-1 flex flex-col items-center justify-center p-10 bg-vx-ground/95">
          <div className="w-full max-w-[680px] flex flex-col gap-6">
            <div>
              <div className="inline-flex items-center gap-2 mb-3">
                <StatusPill tone="synced">Vexel · 零配置即开即用</StatusPill>
                <span className="vx-mono text-[11px] text-vx-ink-muted">
                  Local Source · 60fps Virtual Grid · 4-Mode Diff
                </span>
              </div>
              <h1 className="text-[28px] leading-[34px] font-semibold tracking-[-0.025em] text-vx-ink">
                打开任意美术目录，或直接拉起双图视觉对比
              </h1>
              <p className="text-[13px] text-vx-ink-soft mt-2 leading-relaxed">
                不拷贝文件、不占用额外硬盘、无需配置 NAS：本地目录秒开万级资产缩略图画廊，选中任意 2 项或直接挑 2 个文件/目录即可进入 4 模式像素级 Diff。
              </p>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <button
                type="button"
                onClick={handleOpenFolder}
                className="text-left rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-vx-studio/60 hover:bg-vx-elevated/60 transition-colors cursor-pointer"
              >
                <FolderOpen className="w-4 h-4 text-vx-studio" />
                <div className="text-[12.5px] font-medium text-vx-ink">打开本地美术目录</div>
                <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                  Rayon 并发极速索引 PNG / PSD / SVG / TGA / EXR / Spine / 字体。
                </p>
              </button>

              <button
                type="button"
                onClick={handleAdhocCompareFiles}
                className="text-left rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-vx-accent/60 hover:bg-vx-elevated/60 transition-colors cursor-pointer"
              >
                <GitCompareArrows className="w-4 h-4 text-vx-accent" />
                <div className="text-[12.5px] font-medium text-vx-ink">对比 2 张本地图片</div>
                <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                  无需建库，秒开并排 / 卷帘 / 洋葱皮 / RGBA 像素差高亮。
                </p>
              </button>

              <button
                type="button"
                onClick={handleAdhocCompareFolders}
                className="text-left rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2 hover:border-vx-ok/60 hover:bg-vx-elevated/60 transition-colors cursor-pointer"
              >
                <Database className="w-4 h-4 text-vx-ok" />
                <div className="text-[12.5px] font-medium text-vx-ink">对比 2 个本地文件夹</div>
                <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                  自动配对新旧交付目录变更，逐图键盘巡检核对。
                </p>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 h-full flex min-h-0 bg-vx-ground">
      {renderSidebar()}
      {removeConfirmModal}

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Filter & Toolbar */}
        <div className="h-10 px-3 border-b border-vx-line bg-vx-rail flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-vx-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索文件名或路径..."
                className="pl-8 w-52 h-7"
              />
            </div>

            <div className="flex items-center gap-1">
              {(
                [
                  ["all", "全部"],
                  ["image", "图片"],
                  ["psd", "PSD"],
                  ["spine", "Spine"],
                  ["font", "字体"],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKindFilter(k)}
                  className={`h-6 px-2 rounded-[5px] text-[11px] cursor-pointer transition-colors ${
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
            {activeWorkspace.versionProvider === "snapshot" ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={snapshotting}
                  icon={<Camera className="w-3.5 h-3.5 text-vx-studio" />}
                  onClick={handleQuickSnapshot}
                >
                  打快照
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<History className="w-3.5 h-3.5" />}
                  onClick={() => ctx.host.focusView("versioning")}
                >
                  时间轴
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={snapshotting}
                icon={<History className="w-3.5 h-3.5 text-vx-accent" />}
                onClick={handleEnableLocalSnapshots}
              >
                {snapshotting ? "初始化快照..." : "启用本地快照"}
              </Button>
            )}

            {checkedPaths.length > 0 && (
              <div className="flex items-center gap-1">
                {checkedPaths.length === 2 ? (
                  <Button
                    variant="studio"
                    size="sm"
                    icon={<GitCompareArrows className="w-3.5 h-3.5" />}
                    onClick={compareTwoChecked}
                  >
                    对比选中 2 项
                  </Button>
                ) : (
                  <span className="h-6 px-2 rounded-[5px] border border-vx-studio/35 bg-vx-studio/10 text-[11px] vx-mono text-vx-ink-soft inline-flex items-center whitespace-nowrap">
                    已选 {checkedPaths.length} 项{checkedPaths.length > 2 ? "（限 2 项对比）" : ""}
                  </span>
                )}
                <button
                  type="button"
                  title="清空已勾选条目"
                  onClick={() => setCheckedPaths([])}
                  className="w-6 h-6 rounded-[5px] border border-vx-line bg-vx-surface hover:bg-white/[0.06] text-vx-ink-muted hover:text-vx-ink inline-flex items-center justify-center cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              title="资产排序方式"
              className="h-6 px-2 rounded-[5px] border border-vx-line bg-vx-surface text-[11px] text-vx-ink-soft outline-none"
            >
              <option value="name">按路径</option>
              <option value="size">按体积</option>
              <option value="resolution">按分辨率</option>
              <option value="mtime">按修改时间</option>
            </select>

            <div className="inline-flex rounded-[5px] border border-vx-line bg-vx-surface p-0.5">
              <button
                type="button"
                title="缩略图网格视图"
                onClick={() => setViewMode("grid")}
                className={`w-6 h-5 rounded-[4px] inline-flex items-center justify-center cursor-pointer ${
                  viewMode === "grid" ? "bg-vx-elevated text-vx-ink" : "text-vx-ink-muted"
                }`}
              >
                <Grid2X2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="紧凑列表视图"
                onClick={() => setViewMode("list")}
                className={`w-6 h-5 rounded-[4px] inline-flex items-center justify-center cursor-pointer ${
                  viewMode === "list" ? "bg-vx-elevated text-vx-ink" : "text-vx-ink-muted"
                }`}
              >
                <List className="w-3.5 h-3.5" />
              </button>
            </div>

            <Button
              variant="ghost"
              size="sm"
              title="重新扫描当前工作区目录"
              icon={<RefreshCw className={`w-3.5 h-3.5 ${scanning ? "animate-spin" : ""}`} />}
              onClick={async () => {
                setScanning(true);
                try {
                  const res = await ctx.host.call<LocalScanResult>("local", "scan", {
                    workspaceId: activeWorkspace.id,
                  });
                  setScan(res);
                } finally {
                  setScanning(false);
                }
              }}
            />
          </div>
        </div>

        {/* Status Bar Strip */}
        <div className="h-7 px-3 border-b border-vx-line bg-vx-ground flex items-center justify-between text-[11px] text-vx-ink-muted vx-mono shrink-0">
          <span className="truncate">
            {activeWorkspace.name} / {selectedDir || "(根目录)"} · 显示 {filteredEntries.length} /{" "}
            {scan?.totalFiles ?? 0} 项 · {formatBytes(scan?.totalBytes ?? 0)}
          </span>
          <span>Ctrl + 滚轮缩放卡片 ({cardSize}px) · 勾选任意 2 项即可 Diff</span>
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
              {scanning ? "正在并发索引本地目录..." : "当前筛选条件下没有资产"}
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
                      onDoubleClick={() => handleInspectEntry(entry)}
                      onContextMenu={(e) => handleEntryContextMenu(e, entry)}
                      className={`px-2.5 flex items-center justify-between gap-3 rounded-[5px] cursor-pointer text-[12px] ${
                        isSel ? "bg-vx-studio/18 text-vx-ink" : "text-vx-ink-soft hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <input
                          type="checkbox"
                          checked={isChk}
                          onChange={() => toggleCheck(entry.assetRef.relPath)}
                          onClick={(e) => e.stopPropagation()}
                          className="accent-vx-studio cursor-pointer"
                        />
                        <span className="truncate text-vx-ink">{entry.assetRef.relPath}</span>
                      </div>
                      <div className="flex items-center gap-4 vx-mono text-[11px] text-vx-ink-muted shrink-0">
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
    </div>
  );
}
