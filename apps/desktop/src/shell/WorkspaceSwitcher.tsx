import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Database,
  FolderOpen,
  FolderPlus,
  GitCompareArrows,
  Pencil,
  Server,
  Trash2,
  X,
} from "lucide-react";
import { ConfirmDialog } from "@vexel/ui-kit";
import type { AdhocDiffSummary, LocalScanResult, WorkspaceConfig } from "@vexel/sdk";
import { hostApi } from "../runtime/hostApi";
import { useWorkspaceStore } from "../runtime/workspaceStore";
import { useToastStore } from "./toastStore";

export function WorkspaceSwitcher() {
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const refreshWorkspaces = useWorkspaceStore((s) => s.refreshWorkspaces);
  const renameWorkspace = useWorkspaceStore((s) => s.renameWorkspace);
  const removeWorkspace = useWorkspaceStore((s) => s.removeWorkspace);
  const focusView = useWorkspaceStore((s) => s.focusView);
  const openCompare = useWorkspaceStore((s) => s.openCompare);
  const pushToast = useToastStore((s) => s.push);

  const [open, setOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmRemoveWs, setConfirmRemoveWs] = useState<WorkspaceConfig | null>(null);
  const [removingWs, setRemovingWs] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? null;

  useEffect(() => {
    if (!open) {
      setRenamingId(null);
      setRenameDraft("");
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (renamingId) {
          setRenamingId(null);
          setRenameDraft("");
        } else {
          setOpen(false);
        }
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, renamingId]);

  const handleSaveRename = async (wsId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    try {
      await renameWorkspace(wsId, trimmed);
      pushToast("success", `已重命名工作区为「${trimmed}」`);
    } catch (err) {
      pushToast("error", `重命名失败: ${String(err)}`);
    } finally {
      setRenamingId(null);
      setRenameDraft("");
    }
  };

  const handleOpenFolder = async () => {
    setOpen(false);
    const picked = await hostApi.pickFolder("选择要直连浏览的本地美术目录");
    if (!picked) return;
    try {
      const res = await hostApi.dispatch<{ workspace: WorkspaceConfig; scan: LocalScanResult }>(
        "vexel.workspace.local",
        "local",
        "openFolder",
        { rootPath: picked },
      );
      await refreshWorkspaces();
      setActiveWorkspace(res.workspace.id);
      focusView("launchpad");
      pushToast("success", `已挂载本地目录：${res.workspace.name}（${res.scan.totalFiles} 项）`);
    } catch (err) {
      pushToast("error", `打开目录失败: ${String(err)}`);
    }
  };

  const handleBindNas = () => {
    setOpen(false);
    focusView("nas-sync");
  };

  const handleCompareFiles = async () => {
    setOpen(false);
    const files = await hostApi.pickFiles("选择 2 张图片进行 4 模式视觉对比", true);
    if (files.length < 2) {
      if (files.length === 1) pushToast("info", "请一次选择 2 个文件进行对比");
      return;
    }
    try {
      const res = await hostApi.dispatch<{ workspace: WorkspaceConfig; diff: AdhocDiffSummary }>(
        "vexel.workspace.local",
        "local",
        "createAdhocDiff",
        { leftPath: files[0], rightPath: files[1] },
      );
      await refreshWorkspaces();
      setActiveWorkspace(res.workspace.id);
      const first = res.diff.items[0];
      if (first) {
        openCompare({
          left: first.oldAsset ?? null,
          right: first.newAsset ?? null,
          leftLabel: res.diff.leftLabel,
          rightLabel: res.diff.rightLabel,
          title: res.workspace.name,
        });
      }
      pushToast("success", `已创建双图对比：${res.workspace.name}`);
    } catch (err) {
      pushToast("error", `创建对比失败: ${String(err)}`);
    }
  };

  const handleCompareFolders = async () => {
    setOpen(false);
    const left = await hostApi.pickFolder("选择旧版目录（Left / Base）");
    if (!left) return;
    const right = await hostApi.pickFolder("选择新版目录（Right / Head）");
    if (!right) return;
    try {
      const res = await hostApi.dispatch<{ workspace: WorkspaceConfig; diff: AdhocDiffSummary }>(
        "vexel.workspace.local",
        "local",
        "createAdhocDiff",
        { leftPath: left, rightPath: right },
      );
      await refreshWorkspaces();
      setActiveWorkspace(res.workspace.id);
      const first = res.diff.items[0];
      if (first) {
        openCompare({
          left: first.oldAsset ?? null,
          right: first.newAsset ?? null,
          leftLabel: res.diff.leftLabel,
          rightLabel: res.diff.rightLabel,
          title: res.workspace.name,
        });
      } else {
        focusView("image-diff");
      }
      pushToast("success", `目录对比完成：发现 ${res.diff.items.length} 项差异`);
    } catch (err) {
      pushToast("error", `目录对比失败: ${String(err)}`);
    }
  };

  const renderSourceIcon = (ws: WorkspaceConfig, cls = "w-3.5 h-3.5 shrink-0") => {
    if (ws.sourceKind === "adhoc") return <GitCompareArrows className={`${cls} text-vx-accent`} />;
    if (ws.sourceKind === "nas") return <Server className={`${cls} text-vx-ok`} />;
    return <FolderOpen className={`${cls} text-vx-studio`} />;
  };

  return (
    <>
      <div ref={containerRef} className="relative flex items-center">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          title="切换或管理工作区"
          className={`h-[26px] px-2.5 rounded-[6px] border text-[12px] inline-flex items-center gap-2 max-w-[260px] cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] ${
            open
              ? "border-vx-studio/60 bg-vx-elevated text-vx-ink"
              : "border-vx-line bg-vx-surface hover:bg-vx-elevated hover:border-white/[0.14] text-vx-ink"
          }`}
        >
          {activeWorkspace ? (
            <>
              {renderSourceIcon(activeWorkspace)}
              <span className="font-medium truncate">{activeWorkspace.name}</span>
              {activeWorkspace.versionProvider === "snapshot" && (
                <span className="vx-mono text-[9.5px] px-1 py-0.5 rounded-[3px] bg-vx-accent/20 text-[#b5bdf8] leading-none shrink-0">
                  CAS
                </span>
              )}
            </>
          ) : (
            <>
              <FolderOpen className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
              <span className="text-vx-ink-soft">打开工作区…</span>
            </>
          )}
          <ChevronDown
            className={`w-3.5 h-3.5 text-vx-ink-muted shrink-0 transition-transform duration-120 ${
              open ? "rotate-180" : ""
            }`}
          />
        </button>

        {open && (
          <div className="absolute left-0 top-[calc(100%+6px)] z-50 w-[308px] rounded-[10px] border border-white/[0.12] bg-vx-rail shadow-[0_18px_48px_rgba(0,0,0,0.62)] overflow-hidden flex flex-col">
            <div className="px-3 py-2 border-b border-vx-line flex items-center justify-between">
              <span className="vx-eyebrow">工作区 ({workspaces.length})</span>
              <button
                type="button"
                onClick={handleOpenFolder}
                className="text-[11px] font-medium text-[#67c2ff] hover:text-vx-ink cursor-pointer transition-colors"
              >
                + 打开本地目录
              </button>
            </div>

            <div className="max-h-[260px] overflow-y-auto p-1.5 flex flex-col gap-0.5">
              {workspaces.length === 0 ? (
                <div className="px-2.5 py-5 text-center text-[11.5px] text-vx-ink-muted">
                  尚未挂载目录，点击下方按钮即可开始
                </div>
              ) : (
                workspaces.map((ws) => {
                  const active = ws.id === activeWorkspaceId;
                  const isRenaming = renamingId === ws.id;
                  return (
                    <div
                      key={ws.id}
                      onClick={() => {
                        if (isRenaming) return;
                        setActiveWorkspace(ws.id);
                        setOpen(false);
                        if (ws.sourceKind === "adhoc") focusView("image-diff");
                      }}
                      className={`group h-8 px-2 rounded-[6px] flex items-center justify-between gap-2 cursor-pointer text-[12px] transition-colors ${
                        active
                          ? "bg-white/[0.08] text-vx-ink font-medium shadow-[inset_2px_0_0_var(--vx-studio)]"
                          : "text-vx-ink-soft hover:bg-white/[0.045] hover:text-vx-ink"
                      }`}
                    >
                      {isRenaming ? (
                        <div
                          className="flex items-center gap-1 flex-1 min-w-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleSaveRename(ws.id);
                              } else if (e.key === "Escape") {
                                e.stopPropagation();
                                setRenamingId(null);
                                setRenameDraft("");
                              }
                            }}
                            className="flex-1 min-w-0 h-6 px-1.5 rounded bg-vx-surface border border-vx-studio/60 text-[11.5px] text-vx-ink outline-none"
                          />
                          <button
                            type="button"
                            title="保存名称"
                            onClick={() => void handleSaveRename(ws.id)}
                            className="w-5 h-5 inline-flex items-center justify-center rounded hover:bg-white/[0.08] text-vx-studio cursor-pointer shrink-0"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="取消"
                            onClick={() => {
                              setRenamingId(null);
                              setRenameDraft("");
                            }}
                            className="w-5 h-5 inline-flex items-center justify-center rounded hover:bg-white/[0.08] text-vx-ink-muted hover:text-vx-ink cursor-pointer shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <span className="inline-flex items-center gap-2 min-w-0 flex-1">
                            {renderSourceIcon(ws)}
                            <span className="truncate" title={ws.name}>
                              {ws.name}
                            </span>
                            {ws.versionProvider === "snapshot" && (
                              <span className="vx-mono text-[9.5px] px-1 py-0.5 rounded-[3px] bg-vx-accent/20 text-[#b5bdf8] leading-none shrink-0">
                                CAS
                              </span>
                            )}
                          </span>
                          <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              title="重命名工作区"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRenamingId(ws.id);
                                setRenameDraft(ws.name);
                              }}
                              className="w-5 h-5 rounded inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.08] cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              title="移除工作区"
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpen(false);
                                setConfirmRemoveWs(ws);
                              }}
                              className="w-5 h-5 rounded inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-danger hover:bg-white/[0.08] cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-1.5 border-t border-vx-line bg-vx-ground/60 grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={handleOpenFolder}
                className="h-7 px-2 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-[11px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
              >
                <FolderPlus className="w-3.5 h-3.5 text-vx-studio shrink-0" />
                <span>打开本地目录</span>
              </button>
              <button
                type="button"
                onClick={handleBindNas}
                className="h-7 px-2 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-[11px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
              >
                <Server className="w-3.5 h-3.5 text-vx-ok shrink-0" />
                <span>绑定 NAS 源</span>
              </button>
              <button
                type="button"
                onClick={handleCompareFiles}
                className="h-7 px-2 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-[11px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
              >
                <GitCompareArrows className="w-3.5 h-3.5 text-vx-accent shrink-0" />
                <span>双图对比</span>
              </button>
              <button
                type="button"
                onClick={handleCompareFolders}
                className="h-7 px-2 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-[11px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
              >
                <Database className="w-3.5 h-3.5 text-vx-ink-soft shrink-0" />
                <span>双目录对比</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmRemoveWs)}
        title="确认移除工作区"
        description={
          confirmRemoveWs ? (
            <span>
              即将从 Vexel 移除工作区{" "}
              <strong className="text-vx-ink">{confirmRemoveWs.name}</strong>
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
            await removeWorkspace(confirmRemoveWs.id);
            pushToast("info", `已移除工作区：${confirmRemoveWs.name}`);
            setConfirmRemoveWs(null);
          } catch (err) {
            pushToast("error", `移除工作区失败: ${String(err)}`);
          } finally {
            setRemovingWs(false);
          }
        }}
      />
    </>
  );
}
