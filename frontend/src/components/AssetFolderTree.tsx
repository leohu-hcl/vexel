import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Layers,
  Minimize2,
  Maximize2,
  Rocket,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { api, formatBytes } from "../api/tauri";
import type { DirectoryAgentReviewRecord, Project, RevisionEntry } from "../types";
import { buildFullNasPath, openContextMenu } from "./ContextMenu";
import { getDirPath } from "./assetBrowserUtils";
import {
  doesRuleCoverDir,
  extractIgnoredDirRules,
  type IgnoredDirRule,
} from "./ignoreRulesUtils";

export interface FolderNode {
  path: string; // "" for root, "UI", "UI/和风", ...
  name: string;
  totalCount: number;
  directCount: number;
  totalBytes: number;
  lintCount: number;
  ignoredTotalCount: number;
  ignoredDirectCount: number;
  ignoredBytes: number;
  isIgnored: boolean;
  children: FolderNode[];
}

interface AssetFolderTreeProps {
  entries: RevisionEntry[];
  activeProject: Project | null;
  selectedDir: string; // "" means root (all)
  includeSubdirs: boolean;
  showIgnoredInTree: boolean;
  loadingIgnoredEntries?: boolean;
  directoryReviews: Record<string, DirectoryAgentReviewRecord>;
  onSelectDir: (dirPath: string) => void;
  onToggleIncludeSubdirs: (v: boolean) => void;
  onToggleShowIgnoredInTree: (v: boolean) => void;
  onIgnoreDir: (dirPath: string, mode: "exact" | "any_depth") => void;
  onRestoreDir: (dirPath: string) => void;
  onRestoreIgnoreRule: (rule: IgnoredDirRule) => void;
  onRestoreAllIgnoredDirs: () => void;
  onJumpToIgnoredRule: (rule: IgnoredDirRule) => void;
  onOpenIgnoreSettings: () => void;
  onExportDir: (dirPath: string, recursive: boolean, flat: boolean) => void;
  onSyncDir: (dirPath: string, recursive: boolean) => void;
  onReviewDir: (dirPath: string, includeSubdirs: boolean) => void;
  onViewDirReport: (dirPath: string) => void;
  showToast: (kind: "success" | "info" | "error", text: string) => void;
}

function buildFolderTree(entries: RevisionEntry[]): FolderNode {
  const root: FolderNode = {
    path: "",
    name: "全部资产",
    totalCount: 0,
    directCount: 0,
    totalBytes: 0,
    lintCount: 0,
    ignoredTotalCount: 0,
    ignoredDirectCount: 0,
    ignoredBytes: 0,
    isIgnored: false,
    children: [],
  };
  const map = new Map<string, FolderNode>();
  map.set("", root);

  for (const e of entries) {
    const dir = getDirPath(e.rel_path);
    const isIgnored = Boolean(e.ignored_by_rule);
    const hasLint = !isIgnored && e.lint_warnings.length > 0 ? 1 : 0;

    if (isIgnored) {
      root.ignoredTotalCount += 1;
      root.ignoredBytes += e.size;
      if (!dir) {
        root.ignoredDirectCount += 1;
        continue;
      }
    } else {
      root.totalCount += 1;
      root.totalBytes += e.size;
      root.lintCount += hasLint;
      if (!dir) {
        root.directCount += 1;
        continue;
      }
    }

    const parts = dir.split("/");
    let acc = "";
    let parent = root;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      acc = acc ? `${acc}/${seg}` : seg;
      let node = map.get(acc);
      if (!node) {
        node = {
          path: acc,
          name: seg,
          totalCount: 0,
          directCount: 0,
          totalBytes: 0,
          lintCount: 0,
          ignoredTotalCount: 0,
          ignoredDirectCount: 0,
          ignoredBytes: 0,
          isIgnored: false,
          children: [],
        };
        map.set(acc, node);
        parent.children.push(node);
      }
      if (isIgnored) {
        node.ignoredTotalCount += 1;
        node.ignoredBytes += e.size;
        if (i === parts.length - 1) {
          node.ignoredDirectCount += 1;
        }
      } else {
        node.totalCount += 1;
        node.totalBytes += e.size;
        node.lintCount += hasLint;
        if (i === parts.length - 1) {
          node.directCount += 1;
        }
      }
      parent = node;
    }
  }

  const finalizeRec = (node: FolderNode) => {
    node.isIgnored = node.path !== "" && node.totalCount === 0 && node.ignoredTotalCount > 0;
    for (const c of node.children) finalizeRec(c);
    node.children.sort((a, b) => {
      if (a.isIgnored !== b.isIgnored) return a.isIgnored ? 1 : -1;
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
  };
  finalizeRec(root);
  return root;
}

function collectAllFolderPaths(node: FolderNode, out: Set<string>) {
  if (node.children.length > 0) {
    out.add(node.path);
    for (const c of node.children) collectAllFolderPaths(c, out);
  }
}

export const AssetFolderTree: React.FC<AssetFolderTreeProps> = ({
  entries,
  activeProject,
  selectedDir,
  includeSubdirs,
  showIgnoredInTree,
  loadingIgnoredEntries = false,
  directoryReviews,
  onSelectDir,
  onToggleIncludeSubdirs,
  onToggleShowIgnoredInTree,
  onIgnoreDir,
  onRestoreDir,
  onRestoreIgnoreRule,
  onRestoreAllIgnoredDirs,
  onJumpToIgnoredRule,
  onOpenIgnoreSettings,
  onExportDir,
  onSyncDir,
  onReviewDir,
  onViewDirReport,
  showToast,
}) => {
  const tree = useMemo(() => buildFolderTree(entries), [entries]);
  const selectedRowRef = useRef<HTMLDivElement | null>(null);
  const [ignoredDrawerOpen, setIgnoredDrawerOpen] = useState(false);

  const ignoredRules = useMemo(
    () => extractIgnoredDirRules(activeProject?.config.ignore_globs),
    [activeProject?.config.ignore_globs],
  );

  // Per-rule archived file count when temporary preview entries are loaded
  const ruleEntryCounts = useMemo(() => {
    if (!showIgnoredInTree || ignoredRules.length === 0) return null;
    const map = new Map<string, number>();
    for (const r of ignoredRules) map.set(r.pattern, 0);
    for (const e of entries) {
      if (!e.ignored_by_rule) continue;
      const dir = getDirPath(e.rel_path);
      if (!dir) continue;
      for (const r of ignoredRules) {
        if (doesRuleCoverDir(r, dir)) {
          map.set(r.pattern, (map.get(r.pattern) ?? 0) + 1);
        }
      }
    }
    return map;
  }, [entries, ignoredRules, showIgnoredInTree]);

  useEffect(() => {
    if (ignoredRules.length === 0 && ignoredDrawerOpen) {
      setIgnoredDrawerOpen(false);
    }
  }, [ignoredRules.length, ignoredDrawerOpen]);

  useEffect(() => {
    selectedRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedDir]);

  // Expand root and top-level directories by default
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>([""]);
    for (const child of tree.children) {
      if (child.children.length > 0 && !child.isIgnored) init.add(child.path);
    }
    return init;
  });

  // Ensure ancestors of selectedDir are expanded when selected externally (e.g., via breadcrumb)
  const effectiveExpanded = useMemo(() => {
    if (!selectedDir) return expanded;
    const next = new Set(expanded);
    next.add("");
    const parts = selectedDir.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      next.add(acc);
    }
    return next;
  }, [expanded, selectedDir]);

  const toggleExpand = (path: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const expandAll = () => {
    const all = new Set<string>();
    collectAllFolderPaths(tree, all);
    setExpanded(all);
  };

  const collapseAll = () => {
    setExpanded(new Set([""]));
  };

  const handleFolderContextMenu = (e: React.MouseEvent, node: FolderNode) => {
    onSelectDir(node.path);
    const fullNasDir = activeProject
      ? node.path
        ? buildFullNasPath(activeProject.source_path, node.path)
        : activeProject.source_path
      : null;

    if (node.isIgnored) {
      openContextMenu(e, [
        {
          type: "header",
          label: `${node.path}（已忽略 · ${node.ignoredTotalCount} 项 · ${formatBytes(node.ignoredBytes)}）`,
        },
        {
          label: "取消忽略并恢复追踪此目录",
          icon: <RotateCcw className="w-3.5 h-3.5 text-emerald-400" />,
          onClick: () => onRestoreDir(node.path),
        },
        { type: "separator" },
        {
          label: "复制相对目录路径",
          icon: <Copy className="w-3.5 h-3.5" />,
          onClick: () => {
            navigator.clipboard.writeText(node.path);
            showToast("info", `已复制 ${node.path}`);
          },
        },
        ...(fullNasDir
          ? [
              {
                label: "复制完整 NAS 路径",
                icon: <Copy className="w-3.5 h-3.5" />,
                onClick: () => {
                  navigator.clipboard.writeText(fullNasDir);
                  showToast("info", "已复制完整 NAS 目录路径");
                },
              },
              {
                label: "在资源管理器中打开 NAS 目录",
                icon: <FolderOpen className="w-3.5 h-3.5" />,
                onClick: () =>
                  api.revealInExplorer(fullNasDir, false).catch((err) => showToast("error", String(err))),
              },
            ]
          : []),
        ...(node.children.length > 0
          ? [
              { type: "separator" as const },
              {
                label: "展开此目录所有子目录",
                icon: <Maximize2 className="w-3.5 h-3.5" />,
                onClick: () => {
                  setExpanded((prev) => {
                    const next = new Set(prev);
                    collectAllFolderPaths(node, next);
                    return next;
                  });
                },
              },
            ]
          : []),
      ]);
      return;
    }

    const existingReview = directoryReviews[node.path];

    openContextMenu(e, [
      {
        type: "header",
        label: `${node.path || "全部目录"} (${node.totalCount} 项 · ${formatBytes(node.totalBytes)})`,
      },
      {
        label: "Agent 审核此目录...",
        icon: <Bot className="w-3.5 h-3.5 text-violet-400" />,
        onClick: () => onReviewDir(node.path, includeSubdirs),
      },
      ...(existingReview
        ? [
            {
              label: "查看上次目录 AI 审核报告",
              icon: <FileText className="w-3.5 h-3.5 text-indigo-400" />,
              onClick: () => onViewDirReport(node.path),
            },
          ]
        : []),
      { type: "separator" },
      {
        label: `同步此目录到引擎 (${node.totalCount})...`,
        icon: <Rocket className="w-3.5 h-3.5 text-emerald-400" />,
        onClick: () => onSyncDir(node.path, true),
      },
      ...(node.directCount > 0 && node.directCount !== node.totalCount
        ? [
            {
              label: `仅同步当前层到引擎 (${node.directCount})...`,
              icon: <Rocket className="w-3.5 h-3.5 text-emerald-400/80" />,
              onClick: () => onSyncDir(node.path, false),
            },
          ]
        : []),
      { type: "separator" },
      {
        label: `导出此目录全部文件 (${node.totalCount})...`,
        icon: <Download className="w-3.5 h-3.5 text-indigo-400" />,
        onClick: () => onExportDir(node.path, true, false),
      },
      {
        label: "平铺导出此目录文件...",
        icon: <Layers className="w-3.5 h-3.5" />,
        onClick: () => onExportDir(node.path, true, true),
      },
      ...(node.directCount > 0 && node.directCount !== node.totalCount
        ? [
            {
              label: `仅导出当前层文件 (${node.directCount})...`,
              icon: <Download className="w-3.5 h-3.5" />,
              onClick: () => onExportDir(node.path, false, false),
            },
          ]
        : []),
      ...(node.path
        ? [
            { type: "separator" as const },
            {
              label: `忽略此目录 (${node.path})`,
              icon: <EyeOff className="w-3.5 h-3.5 text-amber-400" />,
              onClick: () => onIgnoreDir(node.path, "exact"),
            },
            {
              label: `忽略所有同名目录 (**/${node.name}/**)`,
              icon: <EyeOff className="w-3.5 h-3.5 text-text-muted" />,
              onClick: () => onIgnoreDir(node.path, "any_depth"),
            },
          ]
        : []),
      { type: "separator" },
      ...(node.path
        ? [
            {
              label: "复制相对目录路径",
              icon: <Copy className="w-3.5 h-3.5" />,
              onClick: () => {
                navigator.clipboard.writeText(node.path);
                showToast("info", `已复制 ${node.path}`);
              },
            },
          ]
        : []),
      ...(fullNasDir
        ? [
            {
              label: "复制完整 NAS 路径",
              icon: <Copy className="w-3.5 h-3.5" />,
              onClick: () => {
                navigator.clipboard.writeText(fullNasDir);
                showToast("info", "已复制完整 NAS 目录路径");
              },
            },
            {
              label: "在资源管理器中打开 NAS 目录",
              icon: <FolderOpen className="w-3.5 h-3.5" />,
              onClick: () =>
                api.revealInExplorer(fullNasDir, false).catch((err) => showToast("error", String(err))),
            },
          ]
        : []),
      ...(node.children.length > 0
        ? [
            { type: "separator" as const },
            {
              label: "展开此目录所有子目录",
              icon: <Maximize2 className="w-3.5 h-3.5" />,
              onClick: () => {
                setExpanded((prev) => {
                  const next = new Set(prev);
                  collectAllFolderPaths(node, next);
                  return next;
                });
              },
            },
          ]
        : []),
    ]);
  };

  const renderNode = (node: FolderNode, depth: number): React.ReactNode => {
    const isSelected = selectedDir === node.path;
    const hasChildren = node.children.length > 0;
    const isOpen = effectiveExpanded.has(node.path);
    const displayCount = node.isIgnored
      ? includeSubdirs
        ? node.ignoredTotalCount
        : node.ignoredDirectCount
      : includeSubdirs || node.path === ""
        ? node.totalCount
        : node.directCount;

    const rowTitle = node.isIgnored
      ? `${node.path}（已忽略 · ${node.ignoredTotalCount} 项 · ${formatBytes(node.ignoredBytes)} · 右键可恢复）`
      : `${node.path || "全部资产"} · ${node.totalCount} 项 · ${formatBytes(node.totalBytes)}`;

    return (
      <div key={node.path || "__root__"}>
        <div
          ref={isSelected ? selectedRowRef : undefined}
          onClick={() => onSelectDir(node.path)}
          onContextMenu={(e) => handleFolderContextMenu(e, node)}
          style={{ paddingLeft: `${8 + depth * 13}px` }}
          title={rowTitle}
          className={`group flex items-center gap-1 pr-2 py-1.5 rounded-lg text-[11.5px] cursor-pointer transition select-none ${
            node.isIgnored
              ? isSelected
                ? "bg-amber-500/15 text-amber-200 font-medium border border-amber-500/30"
                : "text-text-muted/70 hover:bg-bg-hover/60 hover:text-text-secondary"
              : isSelected
                ? "bg-indigo-600/20 text-indigo-200 font-medium"
                : "text-text-secondary hover:bg-bg-hover/80 hover:text-text-primary"
          }`}
        >
          {hasChildren ? (
            <button
              onClick={(e) => toggleExpand(node.path, e)}
              className="w-4 h-4 shrink-0 flex items-center justify-center rounded hover:bg-bg-elevated text-text-muted cursor-pointer"
            >
              {isOpen ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
            </button>
          ) : (
            <span className="w-4 h-4 shrink-0" />
          )}

          {node.isIgnored ? (
            <EyeOff className="w-3.5 h-3.5 shrink-0 text-amber-400/70" />
          ) : isSelected || (hasChildren && isOpen && node.path !== "") ? (
            <FolderOpen
              className={`w-3.5 h-3.5 shrink-0 ${
                isSelected ? "text-indigo-400" : "text-amber-400/80"
              }`}
            />
          ) : (
            <Folder
              className={`w-3.5 h-3.5 shrink-0 ${
                node.path === "" ? "text-indigo-400" : "text-text-muted group-hover:text-amber-400/80"
              }`}
            />
          )}

          <span className={`truncate flex-1 ${node.isIgnored ? "line-through decoration-text-muted/50" : ""}`}>
            {node.name}
          </span>

          {!node.isIgnored && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onSyncDir(node.path, node.path === "" ? true : includeSubdirs);
              }}
              title={`同步「${node.path || "全部目录"}」到目标引擎工程`}
              className="hidden group-hover:flex shrink-0 p-0.5 rounded hover:bg-emerald-500/20 text-emerald-400 cursor-pointer"
            >
              <Rocket className="w-3 h-3" />
            </button>
          )}

          {node.path !== "" && !node.isIgnored && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onIgnoreDir(node.path, "exact");
              }}
              title={`忽略此目录「${node.path}」（项目级立即生效，可在下方「已忽略」随时恢复）`}
              className="hidden group-hover:flex shrink-0 p-0.5 rounded hover:bg-amber-500/20 text-text-muted hover:text-amber-300 cursor-pointer"
            >
              <EyeOff className="w-3 h-3" />
            </button>
          )}

          {node.isIgnored && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onRestoreDir(node.path);
              }}
              title={`取消忽略并恢复目录「${node.path}」`}
              className="hidden group-hover:flex shrink-0 p-0.5 rounded hover:bg-emerald-500/20 text-emerald-400 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          )}

          {!node.isIgnored && directoryReviews[node.path] && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onViewDirReport(node.path);
              }}
              title={`已做目录 AI 审核：${directoryReviews[node.path].summary}（点击查看完整报告）`}
              className={`shrink-0 p-0.5 rounded hover:bg-bg-elevated cursor-pointer ${
                directoryReviews[node.path].overall_verdict === "approve"
                  ? "text-emerald-400"
                  : directoryReviews[node.path].overall_verdict === "ignore"
                    ? "text-slate-400"
                    : "text-amber-400"
              }`}
            >
              <Bot className="w-3 h-3" />
            </button>
          )}

          {!node.isIgnored && node.lintCount > 0 && (
            <span
              title={`${node.lintCount} 项存在切图体检告警`}
              className="text-amber-400/80 shrink-0"
            >
              <ShieldAlert className="w-2.5 h-2.5" />
            </span>
          )}

          <span
            className={`text-[10px] font-mono shrink-0 px-1 rounded ${
              node.isIgnored
                ? isSelected
                  ? "text-amber-300 bg-amber-500/20"
                  : "text-text-muted/65"
                : isSelected
                  ? "text-indigo-300 bg-indigo-500/20"
                  : "text-text-muted"
            }`}
          >
            {displayCount}
          </span>
        </div>

        {hasChildren && isOpen && (
          <div>{node.children.map((child) => renderNode(child, depth + 1))}</div>
        )}
      </div>
    );
  };

  return (
    <aside className="w-[228px] shrink-0 bg-bg-surface/65 border-r border-border-subtle flex flex-col min-h-0">
      <div className="px-2.5 py-2 border-b border-border-subtle flex items-center justify-between gap-1">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
          <FolderTree className="w-3.5 h-3.5 text-indigo-400" />
          <span>目录导航</span>
        </div>
        <div className="flex items-center gap-0.5">
          {ignoredRules.length > 0 && (
            <button
              onClick={() => setIgnoredDrawerOpen((v) => !v)}
              title={`已忽略 ${ignoredRules.length} 条目录规则（点击管理或恢复）`}
              className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono cursor-pointer transition ${
                ignoredDrawerOpen || showIgnoredInTree
                  ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
                  : "text-amber-400/80 hover:bg-bg-hover hover:text-amber-300"
              }`}
            >
              <EyeOff className="w-2.5 h-2.5" />
              <span>{ignoredRules.length}</span>
            </button>
          )}
          <button
            onClick={expandAll}
            title="展开全部目录"
            className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
          <button
            onClick={collapseAll}
            title="全部折叠"
            className="p-1 rounded hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <Minimize2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      {/* Recursive vs direct toggle */}
      <div className="px-2.5 py-1.5 border-b border-border-subtle/70 flex items-center justify-between text-[10.5px]">
        <span className="text-text-muted">浏览范围</span>
        <div className="inline-flex rounded-md bg-bg-base border border-border-subtle p-0.5">
          <button
            onClick={() => onToggleIncludeSubdirs(true)}
            className={`px-1.5 py-0.5 rounded text-[10px] cursor-pointer transition ${
              includeSubdirs
                ? "bg-indigo-600 text-white font-medium"
                : "text-text-muted hover:text-text-primary"
            }`}
          >
            含子目录
          </button>
          <button
            onClick={() => onToggleIncludeSubdirs(false)}
            className={`px-1.5 py-0.5 rounded text-[10px] cursor-pointer transition ${
              !includeSubdirs
                ? "bg-indigo-600 text-white font-medium"
                : "text-text-muted hover:text-text-primary"
            }`}
          >
            仅当前层
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">{renderNode(tree, 0)}</div>

      {/* Collapsible Ignored Directories Panel */}
      {ignoredRules.length > 0 && (
        <div className="shrink-0 border-t border-border-subtle bg-bg-base/60">
          <div className="px-2 py-1.5 flex items-center justify-between gap-1">
            <button
              onClick={() => setIgnoredDrawerOpen((v) => !v)}
              className="flex items-center gap-1 min-w-0 flex-1 text-left text-[11px] text-text-secondary hover:text-text-primary cursor-pointer"
              title="展开/收起已忽略目录列表，可一键恢复"
            >
              {ignoredDrawerOpen ? (
                <ChevronDown className="w-3 h-3 text-text-muted shrink-0" />
              ) : (
                <ChevronRight className="w-3 h-3 text-text-muted shrink-0" />
              )}
              <EyeOff className="w-3 h-3 text-amber-400/85 shrink-0" />
              <span className="truncate font-medium">已忽略</span>
              <span className="px-1 rounded bg-amber-500/15 text-amber-300 font-mono text-[10px] shrink-0">
                {ignoredRules.length}
              </span>
            </button>

            <button
              onClick={() => onToggleShowIgnoredInTree(!showIgnoredInTree)}
              disabled={loadingIgnoredEntries}
              title={
                showIgnoredInTree
                  ? "当前已在目录树灰显已忽略目录，点击隐藏"
                  : "临时在目录树中灰显查看已忽略目录（不计入父目录数量与告警）"
              }
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border cursor-pointer transition shrink-0 ${
                showIgnoredInTree
                  ? "bg-amber-500/20 border-amber-500/45 text-amber-300 font-medium"
                  : "bg-bg-surface border-border-subtle text-text-muted hover:text-text-primary"
              }`}
            >
              {showIgnoredInTree ? (
                <Eye className="w-2.5 h-2.5" />
              ) : (
                <EyeOff className="w-2.5 h-2.5" />
              )}
              <span>{showIgnoredInTree ? "查看中" : "临时查看"}</span>
            </button>
          </div>

          {ignoredDrawerOpen && (
            <div className="px-2 pb-2 pt-1 border-t border-border-subtle/60 space-y-1">
              <div className="max-h-[168px] overflow-y-auto space-y-1 pr-0.5">
                {ignoredRules.map((rule) => {
                  const archivedCount = ruleEntryCounts?.get(rule.pattern);
                  return (
                    <div
                      key={rule.pattern}
                      className="group flex items-center gap-1 px-1.5 py-1 rounded-md bg-bg-surface/80 hover:bg-bg-hover/80 border border-border-subtle/60 text-[10.5px]"
                    >
                      <button
                        onClick={() => onJumpToIgnoredRule(rule)}
                        title={
                          rule.kind === "any_depth"
                            ? `规则 ${rule.pattern}（忽略所有同名「${rule.dirPath}」目录；点击临时查看）`
                            : `规则 ${rule.pattern}（点击在目录树中临时查看）`
                        }
                        className="flex items-center gap-1 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <span className="truncate text-text-secondary group-hover:text-text-primary">
                          {rule.label}
                        </span>
                        {rule.kind === "any_depth" && (
                          <span className="shrink-0 px-1 py-0 rounded bg-indigo-500/15 text-indigo-300 text-[9px]">
                            同名
                          </span>
                        )}
                        {rule.kind === "glob" && (
                          <span className="shrink-0 px-1 py-0 rounded bg-bg-elevated text-text-muted text-[9px]">
                            通配
                          </span>
                        )}
                        {archivedCount !== undefined && (
                          <span className="shrink-0 font-mono text-[9.5px] text-text-muted ml-auto">
                            {archivedCount > 0 ? archivedCount : "未入库"}
                          </span>
                        )}
                      </button>

                      <button
                        onClick={() => onRestoreIgnoreRule(rule)}
                        title={`取消忽略并恢复「${rule.label}」`}
                        className="shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/12 hover:bg-emerald-500/25 text-emerald-300 text-[10px] cursor-pointer transition"
                      >
                        <RotateCcw className="w-2.5 h-2.5" />
                        <span>恢复</span>
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="pt-1 flex items-center justify-between gap-1 text-[10px] text-text-muted">
                <button
                  onClick={onOpenIgnoreSettings}
                  className="inline-flex items-center gap-1 hover:text-text-primary cursor-pointer"
                  title="打开项目配置 → 过滤与防爆盘编辑全部忽略规则"
                >
                  <SlidersHorizontal className="w-2.5 h-2.5" />
                  <span>规则设置</span>
                </button>
                {ignoredRules.length > 1 && (
                  <button
                    onClick={onRestoreAllIgnoredDirs}
                    className="inline-flex items-center gap-0.5 text-emerald-400/90 hover:text-emerald-300 cursor-pointer"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    <span>全部恢复</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
};
