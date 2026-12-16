import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Layers,
  Minimize2,
  Maximize2,
  Rocket,
  ShieldAlert,
} from "lucide-react";
import { api, formatBytes } from "../api/tauri";
import type { DirectoryAgentReviewRecord, Project, RevisionEntry } from "../types";
import { buildFullNasPath, openContextMenu } from "./ContextMenu";
import { getDirPath } from "./assetBrowserUtils";

export interface FolderNode {
  path: string; // "" for root, "UI", "UI/和风", ...
  name: string;
  totalCount: number;
  directCount: number;
  totalBytes: number;
  lintCount: number;
  children: FolderNode[];
}

interface AssetFolderTreeProps {
  entries: RevisionEntry[];
  activeProject: Project | null;
  selectedDir: string; // "" means root (all)
  includeSubdirs: boolean;
  directoryReviews: Record<string, DirectoryAgentReviewRecord>;
  onSelectDir: (dirPath: string) => void;
  onToggleIncludeSubdirs: (v: boolean) => void;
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
    children: [],
  };
  const map = new Map<string, FolderNode>();
  map.set("", root);

  for (const e of entries) {
    const dir = getDirPath(e.rel_path);
    const hasLint = e.lint_warnings.length > 0 ? 1 : 0;

    root.totalCount += 1;
    root.totalBytes += e.size;
    root.lintCount += hasLint;

    if (!dir) {
      root.directCount += 1;
      continue;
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
          children: [],
        };
        map.set(acc, node);
        parent.children.push(node);
      }
      node.totalCount += 1;
      node.totalBytes += e.size;
      node.lintCount += hasLint;
      if (i === parts.length - 1) {
        node.directCount += 1;
      }
      parent = node;
    }
  }

  const sortRec = (node: FolderNode) => {
    node.children.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
    for (const c of node.children) sortRec(c);
  };
  sortRec(root);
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
  directoryReviews,
  onSelectDir,
  onToggleIncludeSubdirs,
  onExportDir,
  onSyncDir,
  onReviewDir,
  onViewDirReport,
  showToast,
}) => {
  const tree = useMemo(() => buildFolderTree(entries), [entries]);
  const selectedRowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    selectedRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedDir]);

  // Expand root and top-level directories by default
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>([""]);
    for (const child of tree.children) {
      if (child.children.length > 0) init.add(child.path);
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
              label: "复制完整 NAS 目录路径",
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
    const displayCount = includeSubdirs || node.path === "" ? node.totalCount : node.directCount;

    return (
      <div key={node.path || "__root__"}>
        <div
          ref={isSelected ? selectedRowRef : undefined}
          onClick={() => onSelectDir(node.path)}
          onContextMenu={(e) => handleFolderContextMenu(e, node)}
          style={{ paddingLeft: `${8 + depth * 13}px` }}
          title={`${node.path || "全部资产"} · ${node.totalCount} 项 · ${formatBytes(node.totalBytes)}`}
          className={`group flex items-center gap-1 pr-2 py-1.5 rounded-lg text-[11.5px] cursor-pointer transition select-none ${
            isSelected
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

          {isSelected || (hasChildren && isOpen && node.path !== "") ? (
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

          <span className="truncate flex-1">{node.name}</span>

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

          {directoryReviews[node.path] && (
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

          {node.lintCount > 0 && (
            <span
              title={`${node.lintCount} 项存在切图体检告警`}
              className="text-amber-400/80 shrink-0"
            >
              <ShieldAlert className="w-2.5 h-2.5" />
            </span>
          )}

          <span
            className={`text-[10px] font-mono shrink-0 px-1 rounded ${
              isSelected ? "text-indigo-300 bg-indigo-500/20" : "text-text-muted"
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
    </aside>
  );
};
