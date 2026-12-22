import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, FolderOpen, Pencil, Trash2, X } from "lucide-react";
import { ConfirmDialog } from "@vexel/ui-kit";
import type { WorkspaceBadgeRegistration, WorkspaceConfig } from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";
import { useHostI18n } from "../runtime/i18nStore";
import { useWorkspaceStore } from "../runtime/workspaceStore";
import { useToastStore } from "./toastStore";

const BADGE_TONE_CLASS: Record<NonNullable<WorkspaceBadgeRegistration["tone"]>, string> = {
  accent: "bg-vx-accent/20 text-[#b5bdf8]",
  ok: "bg-vx-ok/20 text-[#6ee7b7]",
  studio: "bg-vx-studio/20 text-[#8fd3ff]",
  muted: "bg-white/[0.08] text-vx-ink-soft",
};

export function WorkspaceSwitcher() {
  const { t, formatError, resolveText } = useHostI18n();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const renameWorkspace = useWorkspaceStore((s) => s.renameWorkspace);
  const removeWorkspace = useWorkspaceStore((s) => s.removeWorkspace);
  const pushToast = useToastStore((s) => s.push);

  const activityRail = useContributionRegistry((s) => s.activityRail);
  const workspaceActions = useContributionRegistry((s) => s.workspaceActions);
  const workspaceSources = useContributionRegistry((s) => s.workspaceSources);
  const workspaceBadges = useContributionRegistry((s) => s.workspaceBadges);

  const [open, setOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmRemoveWs, setConfirmRemoveWs] = useState<WorkspaceConfig | null>(null);
  const [removingWs, setRemovingWs] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? null;

  const sourceMetaByKind = useMemo(() => {
    const map = new Map<string, (typeof workspaceSources)[number]["item"]>();
    for (const entry of workspaceSources) {
      map.set(entry.item.kind, entry.item);
    }
    return map;
  }, [workspaceSources]);

  const visibleActions = useMemo(
    () => workspaceActions.filter((entry) => (entry.item.when ? entry.item.when() : true)),
    [workspaceActions, activityRail],
  );

  const primaryAction = useMemo(
    () => visibleActions.find((entry) => entry.item.primary) ?? visibleActions[0] ?? null,
    [visibleActions],
  );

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
      pushToast("success", t("workspace.renamedToast", { name: trimmed }));
    } catch (err) {
      pushToast("error", t("workspace.renameFailed", { error: formatError(err) }));
    } finally {
      setRenamingId(null);
      setRenameDraft("");
    }
  };

  const renderSourceIcon = (ws: WorkspaceConfig) => {
    const meta = sourceMetaByKind.get(ws.sourceKind);
    if (meta?.icon) return meta.icon;
    return <FolderOpen className="w-3.5 h-3.5 shrink-0 text-vx-studio" />;
  };

  const renderBadges = (ws: WorkspaceConfig) =>
    workspaceBadges
      .filter((entry) => entry.item.when(ws))
      .map((entry) => (
        <span
          key={`${entry.pluginId}:${entry.item.id}`}
          className={`vx-mono text-[9.5px] px-1 py-0.5 rounded-[3px] leading-none shrink-0 ${
            BADGE_TONE_CLASS[entry.item.tone ?? "accent"]
          }`}
        >
          {resolveText(entry.item.label)}
        </span>
      ));

  return (
    <>
      <div ref={containerRef} className="relative flex items-center">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          title={t("workspace.switcherTitle")}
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
              {renderBadges(activeWorkspace)}
            </>
          ) : (
            <>
              <FolderOpen className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
              <span className="text-vx-ink-soft">{t("workspace.openPlaceholder")}</span>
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
              <span className="vx-eyebrow">{t("workspace.header", { count: workspaces.length })}</span>
              {primaryAction && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    void primaryAction.item.run();
                  }}
                  className="text-[11px] font-medium text-[#67c2ff] hover:text-vx-ink cursor-pointer transition-colors"
                >
                  + {resolveText(primaryAction.item.title)}
                </button>
              )}
            </div>

            <div className="max-h-[260px] overflow-y-auto p-1.5 flex flex-col gap-0.5">
              {workspaces.length === 0 ? (
                <div className="px-2.5 py-5 text-center text-[11.5px] text-vx-ink-muted">
                  {visibleActions.length > 0
                    ? t("workspace.emptyWithActions")
                    : t("workspace.emptyNoPlugins")}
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
                        sourceMetaByKind.get(ws.sourceKind)?.onSelect?.(ws);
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
                            title={t("workspace.saveName")}
                            onClick={() => void handleSaveRename(ws.id)}
                            className="w-5 h-5 inline-flex items-center justify-center rounded hover:bg-white/[0.08] text-vx-studio cursor-pointer shrink-0"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("common.cancel")}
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
                            {renderBadges(ws)}
                          </span>
                          <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              title={t("workspace.rename")}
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
                              title={t("workspace.remove")}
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

            {visibleActions.length > 0 && (
              <div
                className={`p-1.5 border-t border-vx-line bg-vx-ground/60 grid gap-1 ${
                  visibleActions.length === 1 ? "grid-cols-1" : "grid-cols-2"
                }`}
              >
                {visibleActions.map((entry) => (
                  <button
                    key={`${entry.pluginId}:${entry.item.id}`}
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      void entry.item.run();
                    }}
                    className="h-7 px-2 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-[11px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    {entry.item.icon}
                    <span className="truncate">{resolveText(entry.item.title)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmRemoveWs)}
        title={t("workspace.confirmRemoveTitle")}
        description={
          confirmRemoveWs ? (
            <span>
              {t("workspace.confirmRemoveBefore")}
              <strong className="text-vx-ink">{confirmRemoveWs.name}</strong>
              {t("workspace.confirmRemoveAfter")}
            </span>
          ) : null
        }
        confirmText={t("workspace.confirmRemoveBtn")}
        danger
        busy={removingWs}
        onCancel={() => setConfirmRemoveWs(null)}
        onConfirm={async () => {
          if (!confirmRemoveWs) return;
          setRemovingWs(true);
          try {
            await removeWorkspace(confirmRemoveWs.id);
            pushToast("info", t("workspace.removedToast", { name: confirmRemoveWs.name }));
            setConfirmRemoveWs(null);
          } catch (err) {
            pushToast("error", t("workspace.removeFailed", { error: formatError(err) }));
          } finally {
            setRemovingWs(false);
          }
        }}
      />
    </>
  );
}
