import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Command,
  Cpu,
  FileBarChart2,
  FileImage,
  FolderPlus,
  FolderTree,
  GitCompareArrows,
  History,
  Keyboard,
  LayoutDashboard,
  Moon,
  Radar,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api, formatBytes } from "../api/tauri";
import { useVaultStore } from "../store/useVaultStore";

interface PaletteItem {
  id: string;
  group: "快捷操作" | "切换项目" | "当前差异 / 资产直达";
  label: string;
  subtitle?: string;
  keywords: string;
  icon: React.ReactNode;
  shortcut?: string;
  run: () => void | Promise<void>;
}

const SHORTCUT_GROUPS: {
  title: string;
  items: [string, string][];
}[] = [
  {
    title: "全局效率",
    items: [
      ["Ctrl + K", "打开全局命令与资产快速跳转面板"],
      ["?", "打开 / 关闭键盘快捷键速查表"],
      ["Ctrl + Z", "撤销最近一次单条或批量审核状态修改"],
      ["Esc", "关闭当前弹窗或全屏看图灯箱"],
    ],
  },
  {
    title: "变更核对审核流",
    items: [
      ["J / ↓", "跳转到下一条可见差异项"],
      ["K / ↑", "跳转到上一条可见差异项"],
      ["A", "将当前项标记为「放行给 Agent」"],
      ["R", "将当前项标记为「已打回返修」"],
      ["S", "将当前项标记为「已同步」"],
      ["I", "将当前项标记为「忽略」"],
    ],
  },
  {
    title: "视觉 Diff 切图画布",
    items: [
      ["1 / 2 / 3 / 4", "切换 并排 / 卷帘 / 叠图 / 像素差异 模式"],
      ["按住 Space", "叠图模式下闪看旧版原图对比"],
      ["按住 Alt", "临时开启像素吸管查看 RGBA（点击复制 HEX）"],
      ["滚轮 / 双击", "以鼠标位置为中心无级缩放 / 复位适应窗口"],
    ],
  },
  {
    title: "全量资产浏览器",
    items: [
      ["Space", "开启 / 关闭当前资产全屏看图灯箱"],
      ["← / →", "在网格或全屏灯箱中快速切换上/下一张图"],
      ["Ctrl + 滚轮", "无级调整缩略图卡片尺寸"],
    ],
  },
];

export const CommandPalette: React.FC = () => {
  const {
    commandPaletteOpen,
    shortcutsModalOpen,
    setCommandPaletteOpen,
    setShortcutsModalOpen,
    projects,
    activeProjectId,
    globalConfig,
    diffResult,
    revisionEntries,
    selectProject,
    setActiveTab,
    setSelectedDiffPath,
    locateInAssetBrowser,
    setScanModalOpen,
    setProjectModalMode,
    setSettingsModalOpen,
    setReportModalOpen,
    applyTheme,
    refreshStorageAndCli,
    showToast,
  } = useVaultStore();

  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery("");
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [commandPaletteOpen]);

  useEffect(() => {
    if (!shortcutsModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "?") {
        e.preventDefault();
        setShortcutsModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcutsModalOpen, setShortcutsModalOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];
    const currentTheme = globalConfig?.theme === "light" ? "light" : "dark";
    const nextTheme = currentTheme === "light" ? "dark" : "light";

    if (projects.length > 0) {
      list.push({
        id: "act-tab-dashboard",
        group: "快捷操作",
        label: "打开「多项目工作台总览」",
        subtitle: "查看所有项目的待审/返修/待同步汇总并一键巡检",
        keywords: "dashboard overview home projects 总览 首页 多项目 巡检",
        icon: <LayoutDashboard className="w-3.5 h-3.5 text-indigo-400" />,
        run: () => setActiveTab("dashboard"),
      });
    }

    if (activeProjectId) {
      list.push({
        id: "act-scan",
        group: "快捷操作",
        label: "扫描 NAS 变更并预检",
        subtitle: "检查源目录增删改并预览入库清单",
        keywords: "scan nas sync 扫描 同步 入库",
        icon: <Radar className="w-3.5 h-3.5 text-indigo-400" />,
        run: () => setScanModalOpen(true),
      });
      list.push({
        id: "act-tab-diff",
        group: "快捷操作",
        label: "切换到「变更核对」",
        keywords: "diff tab 变更 核对 对比",
        icon: <GitCompareArrows className="w-3.5 h-3.5 text-sky-400" />,
        run: () => setActiveTab("diff"),
      });
      list.push({
        id: "act-tab-browser",
        group: "快捷操作",
        label: "切换到「全量资产」",
        keywords: "browser assets 全量 资产 目录 浏览",
        icon: <FolderTree className="w-3.5 h-3.5 text-emerald-400" />,
        run: () => setActiveTab("browser"),
      });
      list.push({
        id: "act-tab-lint",
        group: "快捷操作",
        label: "切换到「规范体检」",
        keywords: "lint warnings 体检 规范 告警",
        icon: <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />,
        run: () => setActiveTab("lint"),
      });
      list.push({
        id: "act-tab-governance",
        group: "快捷操作",
        label: "切换到「资产治理」（重复/相似雷达与显存预算）",
        keywords: "governance duplicate similar vram astc dhash 治理 重复 相似 显存 预算",
        icon: <Cpu className="w-3.5 h-3.5 text-indigo-400" />,
        run: () => setActiveTab("governance"),
      });
      list.push({
        id: "act-tab-audit",
        group: "快捷操作",
        label: "切换到「同步日志」",
        keywords: "audit history log 审计 同步 日志",
        icon: <History className="w-3.5 h-3.5 text-violet-400" />,
        run: () => setActiveTab("audit"),
      });
      list.push({
        id: "act-report",
        group: "快捷操作",
        label: "导出变更报告 (HTML / Markdown)",
        keywords: "export report 报告 导出",
        icon: <FileBarChart2 className="w-3.5 h-3.5 text-text-secondary" />,
        run: () => setReportModalOpen(true),
      });
      list.push({
        id: "act-project-cfg",
        group: "快捷操作",
        label: "编辑当前项目配置",
        subtitle: "NAS 源目录 / 过滤规则 / 体检阈值 / 项目级 AI 规范",
        keywords: "project config settings 项目 配置 规则 ai",
        icon: <SlidersHorizontal className="w-3.5 h-3.5 text-text-secondary" />,
        run: () => setProjectModalMode("edit"),
      });
    }

    list.push({
      id: "act-create-project",
      group: "快捷操作",
      label: "新建 NAS 监听项目...",
      keywords: "new create project 新建 项目",
      icon: <FolderPlus className="w-3.5 h-3.5 text-indigo-400" />,
      run: () => setProjectModalMode("create"),
    });

    list.push({
      id: "act-theme",
      group: "快捷操作",
      label: currentTheme === "light" ? "切换到深色主题 (Dark)" : "切换到浅色主题 (Light)",
      keywords: "theme dark light 主题 浅色 深色 外观",
      icon:
        currentTheme === "light" ? (
          <Moon className="w-3.5 h-3.5 text-indigo-400" />
        ) : (
          <Sun className="w-3.5 h-3.5 text-amber-400" />
        ),
      run: async () => {
        applyTheme(nextTheme);
        if (globalConfig) {
          try {
            const saved = await api.saveGlobalSettings({ ...globalConfig, theme: nextTheme });
            useVaultStore.setState({ globalConfig: saved });
          } catch {
            // theme already applied visually
          }
        }
        showToast("info", `已切换为${nextTheme === "light" ? "浅色" : "深色"}主题`);
      },
    });

    list.push({
      id: "act-settings",
      group: "快捷操作",
      label: "打开全局设置（存储 / Agent / CLI）",
      keywords: "settings global agent cli 设置 全局",
      icon: <Settings className="w-3.5 h-3.5 text-text-secondary" />,
      run: () => setSettingsModalOpen(true, "general"),
    });

    list.push({
      id: "act-gc",
      group: "快捷操作",
      label: "清理孤立缓存与未引用对象 (GC)",
      subtitle: "回收已删快照留下的 CAS 实体、缩略图与临时文件",
      keywords: "gc clean garbage 清理 回收 磁盘 缓存",
      icon: <Trash2 className="w-3.5 h-3.5 text-rose-400" />,
      run: async () => {
        try {
          const rep = await api.runGc(false);
          await refreshStorageAndCli();
          showToast(
            "success",
            `GC 完成：释放 ${formatBytes(rep.freed_bytes)}（对象 ${rep.removed_object_files} / 缩略图 ${rep.removed_thumb_files} / 预览 ${rep.removed_preview_files}）`,
          );
        } catch (e) {
          showToast("error", `GC 失败: ${String(e)}`);
        }
      },
    });

    list.push({
      id: "act-verify",
      group: "快捷操作",
      label: "执行本地仓库完整性巡检 (Verify)",
      keywords: "verify check integrity 巡检 校验 完整性",
      icon: <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />,
      run: async () => {
        try {
          const rep = await api.verifyVault(false);
          if (rep.ok) {
            showToast("success", `仓库健康：已校验 ${rep.checked_blobs} 个实体对象，无缺失损坏`);
          } else {
            showToast(
              "error",
              `发现异常：缺失 ${rep.missing_files.length} · 体积异常 ${rep.size_mismatches.length}`,
            );
          }
        } catch (e) {
          showToast("error", `巡检失败: ${String(e)}`);
        }
      },
    });

    list.push({
      id: "act-shortcuts",
      group: "快捷操作",
      label: "查看键盘快捷键总览",
      keywords: "shortcuts keys help 快捷键 帮助",
      icon: <Keyboard className="w-3.5 h-3.5 text-indigo-400" />,
      shortcut: "?",
      run: () => setShortcutsModalOpen(true),
    });

    // Projects
    for (const p of projects) {
      if (p.id === activeProjectId) continue;
      list.push({
        id: `proj-${p.id}`,
        group: "切换项目",
        label: p.name,
        subtitle: p.source_path,
        keywords: `project ${p.name} ${p.source_path}`,
        icon: <FolderTree className="w-3.5 h-3.5 text-sky-400" />,
        run: () => selectProject(p.id),
      });
    }

    return list;
  }, [
    activeProjectId,
    globalConfig,
    projects,
    applyTheme,
    refreshStorageAndCli,
    selectProject,
    setActiveTab,
    setProjectModalMode,
    setReportModalOpen,
    setScanModalOpen,
    setSettingsModalOpen,
    setShortcutsModalOpen,
    showToast,
  ]);

  const filtered = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const matchesTokens = (text: string) => {
      if (tokens.length === 0) return true;
      const lower = text.toLowerCase();
      return tokens.every((t) => lower.includes(t));
    };

    const matchedBase = items.filter((it) =>
      matchesTokens(`${it.label} ${it.subtitle ?? ""} ${it.keywords}`),
    );

    // Search diff items & revision entries when query is non-empty (or show top 6 diff items)
    const assetMatches: PaletteItem[] = [];
    const seenPaths = new Set<string>();

    if (diffResult) {
      for (const d of diffResult.items) {
        if (assetMatches.length >= (q ? 16 : 5)) break;
        if (!matchesTokens(`${d.rel_path} ${d.human_note} ${d.consumer_note}`)) continue;
        seenPaths.add(d.rel_path);
        assetMatches.push({
          id: `diff-${d.rel_path}`,
          group: "当前差异 / 资产直达",
          label: d.rel_path.split("/").pop() || d.rel_path,
          subtitle: `变更核对 · ${d.rel_path}`,
          keywords: d.rel_path,
          icon: <GitCompareArrows className="w-3.5 h-3.5 text-amber-400" />,
          run: () => {
            setActiveTab("diff");
            setSelectedDiffPath(d.rel_path);
          },
        });
      }
    }

    if (q) {
      for (const e of revisionEntries) {
        if (assetMatches.length >= 24) break;
        if (seenPaths.has(e.rel_path)) continue;
        if (!matchesTokens(`${e.rel_path} ${e.human_note ?? ""} ${e.consumer_note ?? ""}`)) {
          continue;
        }
        seenPaths.add(e.rel_path);
        assetMatches.push({
          id: `asset-${e.rel_path}`,
          group: "当前差异 / 资产直达",
          label: e.rel_path.split("/").pop() || e.rel_path,
          subtitle: `全量资产 · ${e.rel_path}`,
          keywords: e.rel_path,
          icon: <FileImage className="w-3.5 h-3.5 text-emerald-400" />,
          run: () => locateInAssetBrowser(e.rel_path),
        });
      }
    }

    return [...matchedBase, ...assetMatches];
  }, [
    items,
    query,
    diffResult,
    revisionEntries,
    setActiveTab,
    setSelectedDiffPath,
    locateInAssetBrowser,
  ]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  const executeItem = (it: PaletteItem | undefined) => {
    if (!it) return;
    setCommandPaletteOpen(false);
    it.run();
  };

  if (shortcutsModalOpen) {
    return (
      <div
        onClick={() => setShortcutsModalOpen(false)}
        className="fixed inset-0 z-[85] bg-black/65 backdrop-blur-xs flex items-center justify-center p-4"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-2xl bg-bg-surface border border-border-strong rounded-2xl shadow-2xl overflow-hidden"
        >
          <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
              <Keyboard className="w-4 h-4 text-indigo-400" />
              键盘快捷键速查表
            </div>
            <button
              onClick={() => setShortcutsModalOpen(false)}
              className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4 max-h-[75vh] overflow-y-auto">
            {SHORTCUT_GROUPS.map((g) => (
              <div
                key={g.title}
                className="rounded-xl border border-border-subtle bg-bg-base/60 p-3.5 space-y-2.5"
              >
                <div className="text-xs font-semibold text-indigo-400">{g.title}</div>
                <div className="space-y-2">
                  {g.items.map(([key, desc]) => (
                    <div
                      key={key}
                      className="flex items-center justify-between gap-3 text-[11.5px]"
                    >
                      <span className="text-text-secondary">{desc}</span>
                      <kbd className="shrink-0 px-1.5 py-0.5 rounded bg-bg-elevated border border-border-strong font-mono text-[10.5px] text-text-primary">
                        {key}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className="px-5 py-2.5 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-between text-[11px] text-text-muted">
            <span>在输入框内打字时单键审核快捷键会自动暂停，避免误触发</span>
            <span>按 Esc 或 ? 关闭</span>
          </div>
        </div>
      </div>
    );
  }

  if (!commandPaletteOpen) return null;

  let lastGroup: string | null = null;

  return (
    <div
      onClick={() => setCommandPaletteOpen(false)}
      className="fixed inset-0 z-[85] bg-black/60 backdrop-blur-xs flex items-start justify-center pt-[12vh] p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl bg-bg-surface border border-border-strong rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[70vh]"
      >
        <div className="px-4 py-3 border-b border-border-subtle flex items-center gap-2.5">
          <Search className="w-4 h-4 text-indigo-400 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setCommandPaletteOpen(false);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                executeItem(filtered[activeIdx]);
              }
            }}
            placeholder="输入命令、项目名，或任意美术文件名直达..."
            className="flex-1 bg-transparent text-sm text-text-primary placeholder:text-text-muted focus:outline-none"
          />
          <kbd className="px-1.5 py-0.5 rounded bg-bg-elevated border border-border-subtle font-mono text-[10px] text-text-muted">
            ESC
          </kbd>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-text-muted">
              没有匹配的命令或资产文件
            </div>
          ) : (
            filtered.map((it, idx) => {
              const showHeader = it.group !== lastGroup;
              lastGroup = it.group;
              const selected = idx === activeIdx;
              return (
                <React.Fragment key={it.id}>
                  {showHeader && (
                    <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                      {it.group}
                    </div>
                  )}
                  <button
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => executeItem(it)}
                    className={`w-full px-3 py-2 rounded-xl flex items-center gap-2.5 text-left transition cursor-pointer ${
                      selected
                        ? "bg-indigo-600/18 text-text-primary border border-indigo-500/35"
                        : "text-text-secondary hover:bg-bg-hover border border-transparent"
                    }`}
                  >
                    <span className="shrink-0">{it.icon}</span>
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium text-text-primary truncate">
                        {it.label}
                      </div>
                      {it.subtitle && (
                        <div className="text-[10.5px] font-mono text-text-muted truncate">
                          {it.subtitle}
                        </div>
                      )}
                    </div>
                    {it.shortcut && (
                      <kbd className="px-1.5 py-0.5 rounded bg-bg-elevated border border-border-subtle font-mono text-[10px] text-text-muted shrink-0">
                        {it.shortcut}
                      </kbd>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-between text-[10.5px] text-text-muted">
          <span className="inline-flex items-center gap-1.5">
            <Command className="w-3 h-3" />
            支持空格多词模糊搜索路径与操作
          </span>
          <span>↑↓ 选择 · Enter 执行</span>
        </div>
      </div>
    </div>
  );
};
