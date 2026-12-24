import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDownToLine,
  Blocks,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FolderOpen,
  Globe,
  HardDrive,
  Info,
  Keyboard,
  LayoutGrid,
  Lock,
  LogOut,
  Maximize2,
  PackagePlus,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  SlidersHorizontal,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { Button, Input, Kbd } from "@vexel/ui-kit";
import type { TopMenuSlot } from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";
import { hostApi, isTauriEnv } from "../runtime/hostApi";
import { useHostI18n, useLocaleStore } from "../runtime/i18nStore";
import { usePluginManager } from "../runtime/pluginLoader";
import { useUpdateStore } from "../runtime/updateStore";
import { useWorkspaceStore } from "../runtime/workspaceStore";
import { useContextMenuStore } from "./contextMenuStore";
import { useDockLayoutStore, type BuiltinPresetId } from "./dock/dockLayoutStore";
import { collectDockModules } from "./dock/dockRegistry";
import { useToastStore } from "./toastStore";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

type BarDropdownId = TopMenuSlot | "__layout_quick__";

interface BarMenuItem {
  type?: "item";
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  badge?: string;
  onClick?: () => void;
  onDelete?: () => void;
  deleteTitle?: string;
  submenu?: BarMenuEntry[];
}

type BarMenuEntry =
  | { type: "header"; label: string }
  | { type: "separator" }
  | BarMenuItem;

function cleanBarEntries(entries: BarMenuEntry[]): BarMenuEntry[] {
  const out: BarMenuEntry[] = [];
  for (const e of entries) {
    if (e.type === "separator") {
      if (out.length === 0 || out[out.length - 1].type === "separator") continue;
      out.push(e);
      continue;
    }
    if (e.type === "header") {
      out.push(e);
      continue;
    }
    if (e.submenu) {
      const sub = cleanBarEntries(e.submenu);
      out.push({ ...e, submenu: sub, disabled: e.disabled || sub.length === 0 });
      continue;
    }
    out.push(e);
  }
  while (out.length > 0 && out[out.length - 1].type === "separator") {
    out.pop();
  }
  return out;
}

function MenuDropdownList({
  entries,
  alignRight = false,
  onClose,
}: {
  entries: BarMenuEntry[];
  alignRight?: boolean;
  onClose: () => void;
}) {
  const [openSubIdx, setOpenSubIdx] = useState<number | null>(null);
  const [openSubRect, setOpenSubRect] = useState<DOMRect | null>(null);
  const cleaned = useMemo(() => cleanBarEntries(entries), [entries]);
  const hasChecks = cleaned.some(
    (e) => e.type !== "separator" && e.type !== "header" && e.checked !== undefined,
  );

  const openSubEntry = openSubIdx !== null ? cleaned[openSubIdx] : null;
  const openSubItems =
    openSubEntry &&
    openSubEntry.type !== "separator" &&
    openSubEntry.type !== "header" &&
    openSubEntry.submenu
      ? openSubEntry.submenu
      : null;

  const subPos = useMemo(() => {
    if (!openSubRect) return null;
    const subWidth = 224;
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = alignRight ? openSubRect.left - subWidth - 2 : openSubRect.right + 2;
    if (left + subWidth > vw - margin) {
      left = Math.max(margin, openSubRect.left - subWidth - 2);
    }
    if (left < margin) {
      left = Math.min(vw - subWidth - margin, openSubRect.right + 2);
    }
    const top = Math.max(42, Math.min(openSubRect.top - 4, vh - 220));
    return { left, top };
  }, [openSubRect, alignRight]);

  return (
    <>
      <div
        role="menu"
        data-top-menu-dropdown="true"
        className={`absolute top-[calc(100%+4px)] ${
          alignRight ? "right-0" : "left-0"
        } z-[92] min-w-[228px] max-w-[310px] max-h-[calc(100vh-56px)] overflow-y-auto p-1 rounded-[8px] border border-white/[0.12] bg-vx-hud shadow-[0_18px_46px_rgba(0,0,0,0.66)]`}
      >
        {cleaned.map((entry, idx) => {
          if (entry.type === "separator") {
            return <div key={`sep-${idx}`} className="my-1 mx-1.5 h-px bg-vx-line" />;
          }
          if (entry.type === "header") {
            return (
              <div
                key={`hdr-${idx}`}
                className="px-2.5 py-1 text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-muted truncate select-none"
              >
                {entry.label}
              </div>
            );
          }

          const hasSub = Boolean(entry.submenu && entry.submenu.length > 0);
          const subOpen = openSubIdx === idx;

          return (
            <div
              key={`item-${idx}`}
              className="relative"
              onMouseEnter={(e) => {
                if (hasSub && !entry.disabled) {
                  setOpenSubIdx(idx);
                  setOpenSubRect(e.currentTarget.getBoundingClientRect());
                } else {
                  setOpenSubIdx(null);
                  setOpenSubRect(null);
                }
              }}
            >
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  role="menuitem"
                  disabled={entry.disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (entry.disabled) return;
                    if (hasSub) {
                      if (subOpen) {
                        setOpenSubIdx(null);
                        setOpenSubRect(null);
                      } else {
                        setOpenSubIdx(idx);
                        setOpenSubRect(e.currentTarget.getBoundingClientRect());
                      }
                      return;
                    }
                    onClose();
                    entry.onClick?.();
                  }}
                  className={`flex-1 min-w-0 px-2 h-7 rounded-[5px] flex items-center justify-between gap-3 text-[12px] text-left cursor-pointer transition-colors duration-100 disabled:opacity-40 disabled:cursor-not-allowed ${
                    entry.danger
                      ? "text-[#fca5a5] hover:bg-vx-danger/18"
                      : subOpen
                        ? "bg-white/[0.08] text-vx-ink"
                        : "text-vx-ink hover:bg-white/[0.07]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0 flex-1">
                    {hasChecks && (
                      <span className="w-3.5 h-3.5 inline-flex items-center justify-center shrink-0 text-vx-studio">
                        {entry.checked ? <Check className="w-3 h-3" /> : null}
                      </span>
                    )}
                    {entry.icon && (
                      <span className="inline-flex items-center justify-center shrink-0 [&>svg]:w-3.5 [&>svg]:h-3.5">
                        {entry.icon}
                      </span>
                    )}
                    <span className="truncate">{entry.label}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 shrink-0">
                    {entry.badge && (
                      <span className="vx-mono text-[9.5px] px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-surface text-vx-ink-muted leading-none">
                        {entry.badge}
                      </span>
                    )}
                    {hasSub ? (
                      <ChevronRight className="w-3.5 h-3.5 text-vx-ink-muted" />
                    ) : entry.shortcut ? (
                      <span className="vx-mono text-[10px] text-vx-ink-muted">
                        {entry.shortcut}
                      </span>
                    ) : null}
                  </span>
                </button>
                {entry.onDelete && (
                  <button
                    type="button"
                    title={entry.deleteTitle}
                    onClick={(e) => {
                      e.stopPropagation();
                      entry.onDelete?.();
                    }}
                    className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-danger hover:bg-white/[0.08] cursor-pointer shrink-0 transition-colors"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {openSubItems && openSubItems.length > 0 && subPos && (
        <div
          role="menu"
          data-top-menu-dropdown="true"
          style={{ left: subPos.left, top: subPos.top }}
          className="fixed z-[95] min-w-[216px] max-w-[280px] max-h-[calc(100vh-56px)] overflow-y-auto p-1 rounded-[8px] border border-white/[0.12] bg-vx-hud shadow-[0_18px_46px_rgba(0,0,0,0.68)]"
        >
          {openSubItems.map((sub, sIdx) => {
            if (sub.type === "separator") {
              return <div key={`ssep-${sIdx}`} className="my-1 mx-1.5 h-px bg-vx-line" />;
            }
            if (sub.type === "header") {
              return (
                <div
                  key={`shdr-${sIdx}`}
                  className="px-2.5 py-1 text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-muted truncate"
                >
                  {sub.label}
                </div>
              );
            }
            const subHasChecks = openSubItems.some(
              (x) => x.type !== "separator" && x.type !== "header" && x.checked !== undefined,
            );
            return (
              <button
                key={`sitem-${sIdx}`}
                type="button"
                role="menuitem"
                disabled={sub.disabled}
                onClick={(e) => {
                  e.stopPropagation();
                  if (sub.disabled) return;
                  onClose();
                  sub.onClick?.();
                }}
                className={`w-full px-2 h-7 rounded-[5px] flex items-center justify-between gap-2.5 text-[12px] text-left cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  sub.danger
                    ? "text-[#fca5a5] hover:bg-vx-danger/18"
                    : "text-vx-ink hover:bg-white/[0.07]"
                }`}
              >
                <span className="inline-flex items-center gap-2 min-w-0 flex-1">
                  {subHasChecks && (
                    <span className="w-3.5 h-3.5 inline-flex items-center justify-center shrink-0 text-vx-studio">
                      {sub.checked ? <Check className="w-3 h-3" /> : null}
                    </span>
                  )}
                  {sub.icon && (
                    <span className="inline-flex items-center justify-center shrink-0 [&>svg]:w-3.5 [&>svg]:h-3.5">
                      {sub.icon}
                    </span>
                  )}
                  <span className="truncate">{sub.label}</span>
                </span>
                {sub.shortcut && (
                  <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                    {sub.shortcut}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function SaveLayoutPresetModal({
  open,
  onClose,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const { t } = useHostI18n();
  const [name, setName] = useState("");

  useEffect(() => {
    if (open) setName("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onSave(trimmed);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[96] bg-black/60 flex items-center justify-center p-4"
      onPointerDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        onPointerDown={(e) => e.stopPropagation()}
        className="w-full max-w-[380px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_60px_rgba(0,0,0,0.65)] overflow-hidden"
      >
        <div className="h-10 px-4 border-b border-vx-line flex items-center justify-between">
          <span className="text-[12.5px] font-semibold text-vx-ink">
            {t("layout.saveModal.title")}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="w-6 h-6 rounded-[5px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="p-4 flex flex-col gap-3">
          <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
            {t("layout.saveModal.desc")}
          </p>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={t("layout.saveModal.placeholder")}
          />
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!name.trim()}
              icon={<Save className="w-3.5 h-3.5" />}
              onClick={submit}
            >
              {t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TopMenuBar({
  onInstallVpkgPath,
  onOpenUpdateCheck,
}: {
  onInstallVpkgPath: (path: string) => void;
  onOpenUpdateCheck: (autoTrigger?: boolean) => void;
}) {
  const { locale, preference, supportedLocales, t, resolveText, formatError } = useHostI18n();
  const setLocalePreference = useLocaleStore((s) => s.setLocalePreference);
  const pushToast = useToastStore((s) => s.push);

  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const setPaletteOpen = useWorkspaceStore((s) => s.setPaletteOpen);
  const setManagerOpen = useWorkspaceStore((s) => s.setManagerOpen);
  const openSettingsModal = useWorkspaceStore((s) => s.openSettingsModal);

  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);

  const activityRail = useContributionRegistry((s) => s.activityRail);
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);
  const dockPanels = useContributionRegistry((s) => s.dockPanels);
  const workspaceActions = useContributionRegistry((s) => s.workspaceActions);
  const workspaceSources = useContributionRegistry((s) => s.workspaceSources);
  const pluginMenuItems = useContributionRegistry((s) => s.menuItems);

  const activePanelId = useDockLayoutStore((s) => s.activePanelId);
  const openPanelIds = useDockLayoutStore((s) => s.openPanelIds);
  const maximizedGroupId = useDockLayoutStore((s) => s.maximizedGroupId);
  const locked = useDockLayoutStore((s) => s.locked);
  const activePresetId = useDockLayoutStore((s) => s.activePresetId);
  const customPresets = useDockLayoutStore((s) => s.customPresets);

  const appVersion = useUpdateStore((s) => s.currentVersion);
  const updateInfo = useUpdateStore((s) => s.updateInfo);
  const skippedVersion = useUpdateStore((s) => s.skippedVersion);
  const hasVisibleUpdate = Boolean(
    updateInfo?.hasUpdate && updateInfo.latestVersion !== skippedVersion,
  );

  const [openMenu, setOpenMenu] = useState<BarDropdownId | null>(null);
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const barRef = useRef<HTMLElement | null>(null);

  const activePluginCount = useMemo(
    () => Object.values(pluginStatuses).filter((st) => st === "active").length,
    [pluginStatuses],
  );

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpenMenu(null);
      }
    };
    const onBlur = () => setOpenMenu(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [openMenu]);

  const closeMenu = useCallback(() => setOpenMenu(null), []);

  const switchLocale = useCallback(
    async (nextPref: string) => {
      try {
        const activeManifests = usePluginManager
          .getState()
          .records.filter(
            (r) => r.enabled && usePluginManager.getState().statuses[r.manifest.id] === "active",
          )
          .map((r) => r.manifest);
        await setLocalePreference(nextPref, activeManifests);
      } catch (err) {
        pushToast("error", t("settings.languageChangeFailed", { error: formatError(err) }));
      }
    },
    [setLocalePreference, pushToast, t, formatError],
  );

  const appendPluginMenuItems = useCallback(
    (slot: TopMenuSlot): BarMenuEntry[] => {
      const items = pluginMenuItems.filter(
        ({ item }) => item.menu === slot && (item.when ? item.when() : true),
      );
      if (items.length === 0) return [];
      const byGroup = new Map<string, typeof items>();
      for (const reg of items) {
        const g = reg.item.group ?? "default";
        const list = byGroup.get(g) ?? [];
        list.push(reg);
        byGroup.set(g, list);
      }
      const out: BarMenuEntry[] = [];
      let first = true;
      for (const [, groupItems] of byGroup) {
        if (!first) out.push({ type: "separator" });
        first = false;
        groupItems
          .slice()
          .sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100))
          .forEach(({ item }) => {
            out.push({
              label: resolveText(item.label),
              icon: item.icon,
              shortcut: item.shortcut,
              danger: item.danger,
              checked: item.checked ? item.checked() : undefined,
              disabled: item.disabled ? item.disabled() : undefined,
              onClick: () => void item.run(),
            });
          });
      }
      return out;
    },
    [pluginMenuItems, resolveText],
  );

  const dockModules = useMemo(() => {
    void activityRail;
    void inspectorPanels;
    void dockPanels;
    void pluginRecords;
    void pluginStatuses;
    void locale;
    return collectDockModules();
  }, [activityRail, inspectorPanels, dockPanels, pluginRecords, pluginStatuses, locale]);

  const openPanelSet = useMemo(() => new Set(openPanelIds), [openPanelIds]);

  const sourceIconByKind = useMemo(() => {
    const map = new Map<string, ReactNode>();
    for (const s of workspaceSources) {
      map.set(s.item.kind, s.item.icon);
    }
    return map;
  }, [workspaceSources]);

  const buildLayoutEntries = useCallback((): BarMenuEntry[] => {
    const store = useDockLayoutStore.getState();
    const builtinList: { id: BuiltinPresetId; label: string }[] = [
      { id: "default", label: t("layout.preset.default") },
      { id: "dual", label: t("layout.preset.dual") },
      { id: "focus", label: t("layout.preset.focus") },
    ];
    const entries: BarMenuEntry[] = [
      { type: "header", label: t("menu.layout.builtinHeader") },
      ...builtinList.map((p) => ({
        label: p.label,
        checked: activePresetId === p.id,
        onClick: () => store.applyBuiltinPreset(p.id),
      })),
    ];

    if (customPresets.length > 0) {
      entries.push({ type: "separator" });
      entries.push({ type: "header", label: t("menu.layout.customHeader") });
      for (const preset of customPresets) {
        entries.push({
          label: preset.name,
          checked: activePresetId === preset.id,
          onClick: () => {
            const ok = store.applyCustomPreset(preset.id);
            if (!ok) {
              pushToast("error", t("layout.toast.applyFailed"));
            }
          },
          onDelete: () => {
            store.deleteCustomPreset(preset.id);
            pushToast("info", t("layout.toast.deletedPreset", { name: preset.name }));
          },
          deleteTitle: t("menu.layout.deletePreset"),
        });
      }
    }

    entries.push(
      { type: "separator" },
      {
        label: t("menu.layout.savePreset"),
        icon: <Save className="w-3.5 h-3.5 text-vx-studio" />,
        onClick: () => setSaveModalOpen(true),
      },
      {
        label: t("menu.layout.resetDefault"),
        icon: <RotateCcw className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => {
          store.resetToDefault();
          pushToast("info", t("layout.toast.resetDone"));
        },
      },
      { type: "separator" },
      {
        label: t("menu.layout.lockLayout"),
        icon: locked ? (
          <Lock className="w-3.5 h-3.5 text-vx-warn" />
        ) : (
          <Unlock className="w-3.5 h-3.5 text-vx-ink-soft" />
        ),
        checked: locked,
        onClick: () => store.setLocked(!locked),
      },
    );

    const pluginExtra = appendPluginMenuItems("layout");
    if (pluginExtra.length > 0) {
      entries.push({ type: "separator" }, ...pluginExtra);
    }
    return entries;
  }, [activePresetId, customPresets, locked, t, pushToast, appendPluginMenuItems]);

  const menuEntriesById = useMemo<Record<BarDropdownId, BarMenuEntry[]>>(() => {
    const store = useDockLayoutStore.getState();

    // 1. File menu
    const visibleWsActions = workspaceActions.filter((a) =>
      a.item.when ? a.item.when() : true,
    );
    const fileEntries: BarMenuEntry[] = [
      ...visibleWsActions.map((a) => ({
        label: resolveText(a.item.title),
        icon: a.item.icon,
        onClick: () => void a.item.run(),
      })),
      ...(workspaces.length > 0
        ? [
            { type: "separator" as const },
            {
              label: t("menu.file.switchWorkspace"),
              icon: <FolderOpen className="w-3.5 h-3.5 text-vx-ink-soft" />,
              submenu: workspaces.map((ws) => ({
                label: ws.name,
                icon: sourceIconByKind.get(ws.sourceKind),
                checked: ws.id === activeWorkspaceId,
                onClick: () => {
                  setActiveWorkspace(ws.id);
                  const meta = workspaceSources.find((s) => s.item.kind === ws.sourceKind);
                  meta?.item.onSelect?.(ws);
                },
              })),
            },
          ]
        : []),
      ...(() => {
        const extra = appendPluginMenuItems("file");
        return extra.length > 0 ? [{ type: "separator" as const }, ...extra] : [];
      })(),
      { type: "separator" },
      {
        label: t("menu.file.preferences"),
        icon: <Settings className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => openSettingsModal("general"),
      },
      {
        label: t("menu.file.storageSettings"),
        icon: <HardDrive className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => openSettingsModal("storage"),
      },
      ...(isTauriEnv()
        ? [
            { type: "separator" as const },
            {
              label: t("menu.file.quit"),
              icon: <LogOut className="w-3.5 h-3.5" />,
              danger: true,
              onClick: () => void hostApi.quitApp(),
            },
          ]
        : []),
    ];

    // 2. View menu
    const hasOpenInspector = dockModules.some(
      (m) => m.category === "inspector" && openPanelSet.has(m.panelId),
    );
    const viewEntries: BarMenuEntry[] = [
      {
        label: t("shell.openCommandPalette"),
        icon: <Search className="w-3.5 h-3.5 text-vx-studio" />,
        shortcut: "Ctrl K",
        onClick: () => setPaletteOpen(true),
      },
      { type: "separator" },
      {
        label: maximizedGroupId
          ? t("dock.ctx.restorePanel")
          : t("dock.ctx.maximizePanel"),
        icon: <Maximize2 className="w-3.5 h-3.5 text-vx-ink-soft" />,
        shortcut: "Shift+Space",
        disabled: !activePanelId && !maximizedGroupId,
        onClick: () => store.toggleMaximizePanel(),
      },
      {
        label: hasOpenInspector
          ? t("menu.view.hideInspectors")
          : t("menu.view.showInspectors"),
        icon: <PanelRight className="w-3.5 h-3.5 text-vx-ink-soft" />,
        shortcut: "Ctrl \\",
        onClick: () => store.toggleInspectorPanels(),
      },
      {
        label: t("menu.view.closeActivePanel"),
        icon: <X className="w-3.5 h-3.5 text-vx-ink-soft" />,
        disabled: locked || !activePanelId,
        onClick: () => {
          if (activePanelId) store.closePanel(activePanelId);
        },
      },
      { type: "separator" },
      {
        label: t("menu.view.language"),
        icon: <Globe className="w-3.5 h-3.5 text-vx-ink-soft" />,
        submenu: [
          {
            label: t("menu.view.languageSystem"),
            checked: preference === "system",
            onClick: () => void switchLocale("system"),
          },
          { type: "separator" },
          ...supportedLocales.map((item) => ({
            label: item.nativeName,
            checked: preference === item.code,
            onClick: () => void switchLocale(item.code),
          })),
        ],
      },
      {
        label: t("menu.view.toggleFullscreen"),
        shortcut: "F11",
        onClick: () => {
          if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => {});
          } else {
            void document.documentElement.requestFullscreen?.().catch(() => {});
          }
        },
      },
      ...(() => {
        const extra = appendPluginMenuItems("view");
        return extra.length > 0 ? [{ type: "separator" as const }, ...extra] : [];
      })(),
    ];

    // 3. Window menu (unified panel registry replacing left 56px rail)
    const workspaceMods = dockModules.filter((m) => m.category === "workspace");
    const inspectorMods = dockModules.filter((m) => m.category === "inspector");
    const toolMods = dockModules.filter((m) => m.category === "tool");

    const windowEntries: BarMenuEntry[] = [];
    if (workspaceMods.length > 0) {
      windowEntries.push({ type: "header", label: t("dock.categoryWorkspace") });
      for (const mod of workspaceMods) {
        windowEntries.push({
          label: mod.title,
          icon: mod.icon ?? <LayoutGrid className="w-3.5 h-3.5 text-vx-ink-muted" />,
          checked: openPanelSet.has(mod.panelId),
          onClick: () => store.openOrFocusPanel(mod.panelId, { activate: true }),
        });
      }
    }
    if (inspectorMods.length > 0) {
      windowEntries.push({ type: "separator" });
      windowEntries.push({ type: "header", label: t("dock.categoryInspector") });
      for (const mod of inspectorMods) {
        const isOpen = openPanelSet.has(mod.panelId);
        windowEntries.push({
          label: mod.title,
          icon: mod.icon ?? <SlidersHorizontal className="w-3.5 h-3.5 text-vx-ink-muted" />,
          checked: isOpen,
          onClick: () => store.openOrFocusPanel(mod.panelId, { location: "right", activate: true }),
        });
      }
    }
    if (toolMods.length > 0) {
      windowEntries.push({ type: "separator" });
      windowEntries.push({ type: "header", label: t("dock.categoryTool") });
      for (const mod of toolMods) {
        windowEntries.push({
          label: mod.title,
          icon: mod.icon ?? <Columns2 className="w-3.5 h-3.5 text-vx-ink-muted" />,
          checked: openPanelSet.has(mod.panelId),
          onClick: () => store.openOrFocusPanel(mod.panelId, { activate: true }),
        });
      }
    }
    if (windowEntries.length === 0) {
      windowEntries.push({
        label: t("shell.noActiveViews"),
        disabled: true,
      });
    }
    const windowExtra = appendPluginMenuItems("window");
    if (windowExtra.length > 0) {
      windowEntries.push({ type: "separator" }, ...windowExtra);
    }

    // 4. Layout menu
    const layoutEntries = buildLayoutEntries();

    // 5. Plugins menu
    const pluginEntries: BarMenuEntry[] = [
      {
        label: t("shell.openPluginManager"),
        icon: <Blocks className="w-3.5 h-3.5 text-vx-studio" />,
        badge: `${activePluginCount}/${pluginRecords.length}`,
        onClick: () => setManagerOpen(true),
      },
      ...(isTauriEnv()
        ? [
            {
              label: t("menu.plugins.installVpkg"),
              icon: <PackagePlus className="w-3.5 h-3.5 text-vx-ink-soft" />,
              onClick: async () => {
                const picked = await hostApi.pickVpkgFile(t("dialog.pickVpkg"));
                if (picked) onInstallVpkgPath(picked);
              },
            },
          ]
        : []),
      ...(() => {
        const extra = appendPluginMenuItems("plugins");
        return extra.length > 0 ? [{ type: "separator" as const }, ...extra] : [];
      })(),
    ];

    // 6. Help menu
    const helpEntries: BarMenuEntry[] = [
      {
        label: t("menu.help.shortcuts"),
        icon: <Keyboard className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => openSettingsModal("general"),
      },
      {
        label: appVersion
          ? t("shell.checkUpdateWithVersion", { version: appVersion })
          : t("shell.checkUpdate"),
        icon: <RefreshCw className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => onOpenUpdateCheck(true),
      },
      ...(isTauriEnv()
        ? [
            {
              label: t("menu.help.revealDataDir"),
              icon: <FolderOpen className="w-3.5 h-3.5 text-vx-ink-soft" />,
              onClick: async () => {
                try {
                  const info = await hostApi.getStorageInfo();
                  await hostApi.revealPath(info.currentDataDir);
                } catch (err) {
                  pushToast("error", formatError(err));
                }
              },
            },
          ]
        : []),
      { type: "separator" },
      {
        label: t("menu.help.about"),
        icon: <Info className="w-3.5 h-3.5 text-vx-ink-soft" />,
        onClick: () => openSettingsModal("about"),
      },
      ...(() => {
        const extra = appendPluginMenuItems("help");
        return extra.length > 0 ? [{ type: "separator" as const }, ...extra] : [];
      })(),
    ];

    return {
      file: fileEntries,
      view: viewEntries,
      window: windowEntries,
      layout: layoutEntries,
      plugins: pluginEntries,
      help: helpEntries,
      __layout_quick__: layoutEntries,
    };
  }, [
    workspaceActions,
    workspaces,
    activeWorkspaceId,
    setActiveWorkspace,
    workspaceSources,
    sourceIconByKind,
    resolveText,
    appendPluginMenuItems,
    openSettingsModal,
    t,
    dockModules,
    openPanelSet,
    maximizedGroupId,
    activePanelId,
    locked,
    setPaletteOpen,
    preference,
    supportedLocales,
    switchLocale,
    buildLayoutEntries,
    activePluginCount,
    pluginRecords.length,
    setManagerOpen,
    onInstallVpkgPath,
    appVersion,
    onOpenUpdateCheck,
    pushToast,
    formatError,
  ]);

  const topMenus: { id: TopMenuSlot; label: string }[] = [
    { id: "file", label: t("menu.bar.file") },
    { id: "view", label: t("menu.bar.view") },
    { id: "window", label: t("menu.bar.window") },
    { id: "layout", label: t("menu.bar.layout") },
    { id: "plugins", label: t("menu.bar.plugins") },
    { id: "help", label: t("menu.bar.help") },
  ];

  const activePresetLabel = useMemo(() => {
    if (activePresetId === "default") return t("layout.preset.defaultShort");
    if (activePresetId === "dual") return t("layout.preset.dualShort");
    if (activePresetId === "focus") return t("layout.preset.focusShort");
    const custom = customPresets.find((p) => p.id === activePresetId);
    if (custom) return custom.name;
    return t("layout.preset.customShort");
  }, [activePresetId, customPresets, t]);

  return (
    <>
      <header
        ref={barRef}
        className="h-[38px] shrink-0 bg-vx-rail border-b border-vx-line-strong flex items-center justify-between px-2 gap-2 select-none relative z-[60]"
      >
        {/* Left: Brand + Desktop Menu Bar + Divider + Workspace Switcher */}
        <div className="flex items-center gap-1 min-w-0">
          <div className="w-[34px] h-[26px] shrink-0 rounded-[6px] flex items-center justify-center vx-mono font-bold text-[12px] tracking-[0.06em] text-vx-studio">
            VX
          </div>

          <nav className="flex items-center gap-0.5 shrink-0" aria-label={t("menu.bar.ariaLabel")}>
            {topMenus.map((m) => {
              const isOpen = openMenu === m.id;
              return (
                <div key={m.id} className="relative">
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={isOpen}
                    onClick={() => {
                      useContextMenuStore.getState().close();
                      setOpenMenu(isOpen ? null : m.id);
                    }}
                    onMouseEnter={() => {
                      if (openMenu && openMenu !== "__layout_quick__") {
                        setOpenMenu(m.id);
                      }
                    }}
                    className={`h-[26px] px-2 rounded-[5px] text-[12px] font-medium cursor-pointer whitespace-nowrap transition-colors duration-100 ${
                      isOpen
                        ? "bg-white/[0.1] text-vx-ink"
                        : "text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.06]"
                    }`}
                  >
                    {m.label}
                  </button>
                  {isOpen && (
                    <MenuDropdownList
                      entries={menuEntriesById[m.id]}
                      onClose={closeMenu}
                    />
                  )}
                </div>
              );
            })}
          </nav>

          <span className="w-px h-4 bg-vx-line-strong mx-1.5 shrink-0" />

          <WorkspaceSwitcher />
        </div>

        {/* Right: Update Badge + Unity-Style Layout Quick Picker + Command Palette */}
        <div className="flex items-center gap-1.5 shrink-0">
          {hasVisibleUpdate && updateInfo && (
            <button
              type="button"
              onClick={() => openSettingsModal("about")}
              title={t("shell.newVersionTooltip", { version: updateInfo.latestVersion })}
              className="h-[26px] px-2.5 rounded-[6px] border border-vx-studio/45 bg-vx-studio/16 text-[11px] font-medium text-[#7dd3fc] hover:bg-vx-studio/24 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors duration-120"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              <ArrowDownToLine className="w-3 h-3" />
              <span>{t("shell.newVersionBadge", { version: updateInfo.latestVersion })}</span>
            </button>
          )}

          {/* Quick Layout Preset Dropdown (Unity top-right ergonomics) */}
          <div className="relative">
            <button
              type="button"
              title={t("menu.layout.quickTooltip")}
              onClick={() => {
                useContextMenuStore.getState().close();
                setOpenMenu(openMenu === "__layout_quick__" ? null : "__layout_quick__");
              }}
              className={`h-[26px] px-2 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors duration-120 ${
                openMenu === "__layout_quick__"
                  ? "border-vx-studio/60 bg-vx-elevated text-vx-ink"
                  : "border-vx-line bg-vx-surface text-vx-ink-soft hover:text-vx-ink hover:border-white/[0.14]"
              }`}
            >
              {locked ? (
                <Lock className="w-3 h-3 text-vx-warn shrink-0" />
              ) : (
                <LayoutGrid className="w-3 h-3 text-vx-studio shrink-0" />
              )}
              <span className="max-w-[110px] truncate hidden md:inline">
                {activePresetLabel}
              </span>
              <ChevronDown
                className={`w-3 h-3 text-vx-ink-muted shrink-0 transition-transform duration-120 ${
                  openMenu === "__layout_quick__" ? "rotate-180" : ""
                }`}
              />
            </button>
            {openMenu === "__layout_quick__" && (
              <MenuDropdownList
                entries={menuEntriesById.__layout_quick__}
                alignRight
                onClose={closeMenu}
              />
            )}
          </div>

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="h-[26px] px-2.5 rounded-[6px] border border-vx-line bg-vx-surface text-[11px] text-vx-ink-muted hover:text-vx-ink-soft hover:border-white/[0.14] inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)]"
          >
            <Search className="w-3 h-3" />
            <span className="hidden sm:inline">{t("shell.searchCommands")}</span>
            <Kbd>Ctrl K</Kbd>
          </button>
        </div>
      </header>

      <SaveLayoutPresetModal
        open={saveModalOpen}
        onClose={() => setSaveModalOpen(false)}
        onSave={(presetName) => {
          const saved = useDockLayoutStore.getState().saveCustomPreset(presetName);
          if (saved) {
            pushToast("success", t("layout.toast.savedPreset", { name: saved.name }));
          }
        }}
      />
    </>
  );
}
