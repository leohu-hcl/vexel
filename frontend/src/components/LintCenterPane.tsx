import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  ClipboardList,
  Copy,
  EyeOff,
  FolderOpen,
  FolderTree,
  Search,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { api, formatBytes, formatRevSeq, thumbUrl } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";
import type { RevisionEntry } from "../types";
import { buildFullNasPath, openContextMenu } from "./ContextMenu";
import { appendIgnoreGlob } from "./ignoreRulesUtils";

export const LintCenterPane: React.FC = () => {
  const {
    projects,
    activeProjectId,
    revisions,
    browserRevSelector,
    revisionEntries,
    diffResult,
    setActiveTab,
    setSelectedDiffPath,
    setFilters,
    selectBrowserRevision,
    setProjectModalMode,
    updateProjectIgnoreGlobs,
    locateInAssetBrowser,
    refreshActiveProject,
    showToast,
  } = useVaultStore();
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeRev =
    browserRevSelector === "latest"
      ? revisions[0] ?? null
      : revisions.find((r) => r.id === browserRevSelector) ?? revisions[0] ?? null;
  const activeRevLabel = activeRev
    ? `${activeRev.id === revisions[0]?.id ? "最新 " : ""}${formatRevSeq(activeRev.seq_no)}`
    : "当前快照";
  const [ruleFilter, setRuleFilter] = useState<string>("all");
  const [dirFilter, setDirFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");

  const handleJumpToEntry = (entry: RevisionEntry) => {
    if (diffResult?.items.some((i) => i.rel_path === entry.rel_path)) {
      setActiveTab("diff");
      setSelectedDiffPath(entry.rel_path);
    } else {
      locateInAssetBrowser(entry.rel_path);
    }
  };

  const handleAddSkipGlob = async (globPattern: string) => {
    if (!activeProject) return;
    const existing = activeProject.config.lint_rules.skip_lint_globs ?? [];
    if (existing.includes(globPattern)) {
      showToast("info", `路径已在跳过规则中：${globPattern}`);
      return;
    }
    const nextConfig = {
      ...activeProject.config,
      lint_rules: {
        ...activeProject.config.lint_rules,
        skip_lint_globs: [...existing, globPattern],
      },
    };
    try {
      await api.updateProject(
        activeProject.id,
        activeProject.name,
        activeProject.source_path,
        nextConfig,
      );
      showToast("success", `已加入体检白名单并重算：${globPattern}`);
      await refreshActiveProject();
    } catch (e) {
      showToast("error", `更新体检跳过规则失败: ${String(e)}`);
    }
  };

  const handleCardContextMenu = (e: React.MouseEvent, entry: RevisionEntry) => {
    if (!activeProject) return;
    const fullNas = buildFullNasPath(activeProject.source_path, entry.rel_path);
    const dimText = entry.meta.image
      ? `${entry.meta.image.width}×${entry.meta.image.height}, `
      : "";
    const feedbackMsg = `${entry.rel_path} (${dimText}${formatBytes(entry.size)})：${entry.lint_warnings
      .map((w) => w.message)
      .join("；")}`;

    openContextMenu(e, [
      { type: "header", label: entry.rel_path.split("/").pop() || entry.rel_path },
      {
        label: "复制整改话术（发给美术）",
        icon: <Copy className="w-3.5 h-3.5 text-amber-400" />,
        onClick: () => {
          navigator.clipboard.writeText(feedbackMsg);
          showToast("success", "已复制告警整改说明，可直接粘贴发给美术");
        },
      },
      {
        label: "复制相对路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => {
          navigator.clipboard.writeText(entry.rel_path);
          showToast("info", "已复制相对路径");
        },
      },
      {
        label: "复制完整 NAS 路径",
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => {
          navigator.clipboard.writeText(fullNas);
          showToast("info", "已复制完整 NAS 路径");
        },
      },
      { type: "separator" },
      {
        label: "在「变更核对」中查看此文件",
        icon: <Search className="w-3.5 h-3.5" />,
        onClick: () => {
          setActiveTab("diff");
          if (diffResult?.items.some((i) => i.rel_path === entry.rel_path)) {
            setSelectedDiffPath(entry.rel_path);
          } else {
            setFilters({ searchQuery: entry.rel_path.split("/").pop() || entry.rel_path });
          }
        },
      },
      {
        label: "在「全量资产」所属目录中查看",
        icon: <FolderTree className="w-3.5 h-3.5 text-indigo-400" />,
        onClick: () => locateInAssetBrowser(entry.rel_path),
      },
      {
        label: "在资源管理器中定位 NAS 源文件",
        icon: <FolderOpen className="w-3.5 h-3.5" />,
        onClick: () =>
          api.revealInExplorer(fullNas, true).catch((err) => showToast("error", String(err))),
      },
      { type: "separator" },
      {
        label: "跳过此文件的切图体检",
        icon: <EyeOff className="w-3.5 h-3.5 text-amber-400" />,
        onClick: () => handleAddSkipGlob(entry.rel_path),
      },
      ...(() => {
        const idx = entry.rel_path.lastIndexOf("/");
        if (idx <= 0) return [];
        const dirPath = entry.rel_path.slice(0, idx);
        const dirGlob = `${dirPath}/**`;
        return [
          {
            label: `跳过同目录体检 (${dirGlob})`,
            icon: <EyeOff className="w-3.5 h-3.5" />,
            onClick: () => handleAddSkipGlob(dirGlob),
          },
          {
            label: `项目级彻底忽略此目录 (${dirPath})`,
            icon: <EyeOff className="w-3.5 h-3.5 text-rose-400" />,
            onClick: () =>
              updateProjectIgnoreGlobs((current) => {
                const { next, added } = appendIgnoreGlob(current, dirGlob);
                return {
                  next,
                  changed: added,
                  toastMessage: added
                    ? `已彻底忽略目录「${dirPath}」（立即生效且后续跳过扫描）`
                    : `目录「${dirPath}」已在忽略规则中`,
                };
              }),
          },
        ];
      })(),
      {
        label: "调整切图体检规则...",
        icon: <SlidersHorizontal className="w-3.5 h-3.5" />,
        onClick: () => setProjectModalMode("edit"),
      },
    ]);
  };

  const warnedEntries = useMemo(
    () => revisionEntries.filter((e) => e.lint_warnings.length > 0),
    [revisionEntries],
  );

  const ruleCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of warnedEntries) {
      for (const w of e.lint_warnings) {
        map.set(w.code, (map.get(w.code) ?? 0) + 1);
      }
    }
    return Array.from(map.entries());
  }, [warnedEntries]);

  const dirOptions = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of warnedEntries) {
      const idx = e.rel_path.lastIndexOf("/");
      const dir = idx > 0 ? e.rel_path.slice(0, idx) : "(根目录)";
      map.set(dir, (map.get(dir) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-Hans-CN"));
  }, [warnedEntries]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return warnedEntries.filter((e) => {
      if (ruleFilter !== "all" && !e.lint_warnings.some((w) => w.code === ruleFilter)) {
        return false;
      }
      if (dirFilter !== "all") {
        const idx = e.rel_path.lastIndexOf("/");
        const dir = idx > 0 ? e.rel_path.slice(0, idx) : "(根目录)";
        if (dir !== dirFilter) return false;
      }
      if (q) {
        const hitPath = e.rel_path.toLowerCase().includes(q);
        const hitWarn = e.lint_warnings.some(
          (w) => w.code.toLowerCase().includes(q) || w.message.toLowerCase().includes(q),
        );
        if (!hitPath && !hitWarn) return false;
      }
      return true;
    });
  }, [warnedEntries, ruleFilter, dirFilter, searchQuery]);

  const handleCopyAllChecklist = () => {
    if (filtered.length === 0) return;
    const grouped = new Map<string, RevisionEntry[]>();
    for (const e of filtered) {
      const idx = e.rel_path.lastIndexOf("/");
      const dir = idx > 0 ? e.rel_path.slice(0, idx) : "(根目录)";
      const list = grouped.get(dir) ?? [];
      list.push(e);
      grouped.set(dir, list);
    }
    const lines: string[] = [
      `【切图规范整改清单】${activeProject?.name ?? ""} · ${activeRevLabel}（共 ${filtered.length} 项）`,
      "",
    ];
    for (const [dir, entries] of grouped.entries()) {
      lines.push(`■ ${dir} (${entries.length})`);
      for (const e of entries) {
        const dim = e.meta.image ? `${e.meta.image.width}×${e.meta.image.height}, ` : "";
        const msgs = e.lint_warnings.map((w) => `[${w.code}] ${w.message}`).join("；");
        lines.push(`  - ${e.rel_path} (${dim}${formatBytes(e.size)}): ${msgs}`);
      }
      lines.push("");
    }
    navigator.clipboard.writeText(lines.join("\n"));
    showToast("success", `已复制 ${filtered.length} 项整改清单（按目录分组），可直接发给美术`);
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-bg-base/40">
      <div className="p-4 border-b border-border-subtle bg-bg-surface flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-400" />
            切图规范体检中心（{activeRevLabel} 共 {warnedEntries.length} 个告警资源）
          </h2>
          <p className="text-xs text-text-muted mt-0.5">
            规则修改后会即时对全部快照重新评估，无需重新拉取 NAS。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索路径或告警..."
              className="w-44 bg-bg-base border border-border-subtle rounded-lg pl-8 pr-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-indigo-500"
            />
          </div>
          {dirOptions.length > 1 && (
            <select
              value={dirFilter}
              onChange={(e) => setDirFilter(e.target.value)}
              title="按目录筛选告警"
              className="max-w-[190px] bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs text-text-primary cursor-pointer"
            >
              <option value="all">全部目录 ({dirOptions.length})</option>
              {dirOptions.map(([dir, cnt]) => (
                <option key={dir} value={dir}>
                  {dir} ({cnt})
                </option>
              ))}
            </select>
          )}
          {revisions.length > 0 && (
            <select
              value={browserRevSelector}
              onChange={(e) => selectBrowserRevision(e.target.value)}
              title="切换体检的目标快照版本"
              className="bg-bg-base border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs text-text-primary cursor-pointer"
            >
              <option value="latest">最新 ({formatRevSeq(revisions[0].seq_no)})</option>
              {revisions.map((r) => (
                <option key={r.id} value={r.id}>
                  {formatRevSeq(r.seq_no)}
                  {r.is_baseline ? " 📌" : ""}
                  {r.note ? ` · ${r.note.slice(0, 12)}` : ""}
                </option>
              ))}
            </select>
          )}
          {filtered.length > 0 && (
            <button
              onClick={handleCopyAllChecklist}
              title="按目录分组导出当前告警为可直接粘贴发给美术的整改清单"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-xs font-medium text-amber-300 cursor-pointer"
            >
              <ClipboardList className="w-3.5 h-3.5" />
              复制整改单 ({filtered.length})
            </button>
          )}
          <button
            onClick={() => setProjectModalMode("edit")}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-primary cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            调整规则
          </button>
        </div>
      </div>

      {/* Rule Filter Pills */}
      {ruleCounts.length > 0 && (
        <div className="px-4 py-2.5 border-b border-border-subtle flex flex-wrap gap-1.5 text-xs">
          <button
            onClick={() => setRuleFilter("all")}
            className={`px-2.5 py-1 rounded-full border cursor-pointer ${
              ruleFilter === "all"
                ? "bg-amber-500/20 border-amber-500/50 text-amber-300"
                : "bg-bg-surface border-border-subtle text-text-secondary"
            }`}
          >
            全部规则 ({warnedEntries.length})
          </button>
          {ruleCounts.map(([code, cnt]) => (
            <button
              key={code}
              onClick={() => setRuleFilter(code)}
              className={`px-2.5 py-1 rounded-full border font-mono text-[11px] cursor-pointer ${
                ruleFilter === code
                  ? "bg-amber-500/20 border-amber-500/50 text-amber-300"
                  : "bg-bg-surface border-border-subtle text-text-secondary"
              }`}
            >
              {code} ({cnt})
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4">
        {filtered.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center text-text-muted">
            <CheckCircle2 className="w-10 h-10 text-emerald-400 mb-3" />
            <p className="text-sm font-medium text-text-primary">当前快照全部切图规范体检通过！</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {filtered.map((entry) => (
              <div
                key={entry.rel_path}
                onClick={() => handleJumpToEntry(entry)}
                onContextMenu={(e) => handleCardContextMenu(e, entry)}
                style={{ contentVisibility: "auto", containIntrinsicSize: "96px" }}
                title="点击直达查看该资源，右键复制整改话术或跳过体检"
                className="group bg-bg-surface border border-border-subtle hover:border-indigo-500/45 rounded-xl p-3 flex gap-3 transition cursor-pointer"
              >
                <div className="w-16 h-16 rounded-lg checkerboard-bg border border-border-subtle shrink-0 flex items-center justify-center overflow-hidden">
                  {entry.thumb_key && (
                    <img
                      src={thumbUrl(entry.thumb_key)}
                      alt={entry.rel_path}
                      loading="lazy"
                      decoding="async"
                      className="max-w-full max-h-full object-contain"
                    />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-mono font-semibold text-text-primary truncate" title={entry.rel_path}>
                      {entry.rel_path}
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAddSkipGlob(entry.rel_path);
                      }}
                      title="将该文件加入体检跳过白名单"
                      className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-[10px] text-text-muted hover:text-text-primary shrink-0 transition cursor-pointer"
                    >
                      <EyeOff className="w-2.5 h-2.5" />
                      跳过
                    </button>
                  </div>
                  <div className="text-[11px] text-text-muted font-mono mt-0.5">
                    {entry.meta.image
                      ? `${entry.meta.image.width}×${entry.meta.image.height}`
                      : "-"}{" "}
                    · {formatBytes(entry.size)}
                  </div>
                  <ul className="mt-2 space-y-1">
                    {entry.lint_warnings.map((w, i) => (
                      <li key={i} className="text-[11px] text-amber-300 flex items-start gap-1.5">
                        <span className="px-1 rounded bg-amber-500/20 font-mono text-[10px] shrink-0">
                          {w.code}
                        </span>
                        <span>{w.message}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
