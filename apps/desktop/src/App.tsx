import { useCallback, useEffect, useMemo, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { UiKitLocaleProvider } from "@vexel/ui-kit";
import type { CommandRegistration } from "@vexel/sdk";
import { BUILTIN_LOCALE_BUNDLES, BUILTIN_PLUGINS } from "./builtins/m1Plugins";
import { useContributionRegistry } from "./runtime/contributionRegistry";
import { isTauriEnv } from "./runtime/hostApi";
import { registerBuiltinLocaleBundles, useHostI18n, useLocaleStore } from "./runtime/i18nStore";
import { usePluginManager } from "./runtime/pluginLoader";
import { useUpdateStore } from "./runtime/updateStore";
import { useWorkspaceStore } from "./runtime/workspaceStore";
import { CommandPalette } from "./shell/CommandPalette";
import { ContextMenuHost } from "./shell/ContextMenuHost";
import { useContextMenuStore } from "./shell/contextMenuStore";
import { useDockLayoutStore } from "./shell/dock/dockLayoutStore";
import { collectDockModules } from "./shell/dock/dockRegistry";
import { DockWorkbench } from "./shell/dock/DockWorkbench";
import { PluginManagerModal } from "./shell/PluginManagerModal";
import { StorageSettingsModal } from "./shell/StorageSettingsModal";
import { ToastHost } from "./shell/ToastHost";
import { useToastStore } from "./shell/toastStore";
import { TopMenuBar } from "./shell/TopMenuBar";

registerBuiltinLocaleBundles(BUILTIN_LOCALE_BUNDLES);

export default function App() {
  const { locale, t, uiKitMessages } = useHostI18n();
  const initLocale = useLocaleStore((s) => s.initLocale);
  const setLocalePreference = useLocaleStore((s) => s.setLocalePreference);

  const bootstrap = usePluginManager((s) => s.bootstrap);
  const activateByEvent = usePluginManager((s) => s.activateByEvent);
  const togglePlugin = usePluginManager((s) => s.togglePlugin);
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);
  const activityRail = useContributionRegistry((s) => s.activityRail);
  const inspectorPanels = useContributionRegistry((s) => s.inspectorPanels);
  const dockPanels = useContributionRegistry((s) => s.dockPanels);
  const pluginCommands = useContributionRegistry((s) => s.commands);
  const pushToast = useToastStore((s) => s.push);

  const activeViewId = useWorkspaceStore((s) => s.activeViewId);
  const refreshWorkspaces = useWorkspaceStore((s) => s.refreshWorkspaces);
  const selectedAsset = useWorkspaceStore((s) => s.selectedAsset);
  const activeWorkspace = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null,
  );
  const paletteOpen = useWorkspaceStore((s) => s.paletteOpen);
  const setPaletteOpen = useWorkspaceStore((s) => s.setPaletteOpen);
  const managerOpen = useWorkspaceStore((s) => s.managerOpen);
  const setManagerOpen = useWorkspaceStore((s) => s.setManagerOpen);
  const storageModalOpen = useWorkspaceStore((s) => s.storageModalOpen);
  const setStorageModalOpen = useWorkspaceStore((s) => s.setStorageModalOpen);
  const openSettingsModal = useWorkspaceStore((s) => s.openSettingsModal);
  const [droppedVpkgPath, setDroppedVpkgPath] = useState<string | null>(null);

  const openPanelIds = useDockLayoutStore((s) => s.openPanelIds);
  const dockLocked = useDockLayoutStore((s) => s.locked);

  const appVersion = useUpdateStore((s) => s.currentVersion);
  const initAppVersion = useUpdateStore((s) => s.initVersion);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);

  const openUpdateSettingsAndCheck = useCallback(
    (autoTrigger = true) => {
      openSettingsModal("about");
      if (autoTrigger) {
        void checkForUpdates({ silent: false, openModal: false });
      }
    },
    [openSettingsModal, checkForUpdates],
  );

  const handleDisablePlugin = useCallback(
    (pid: string) => {
      void togglePlugin(pid, false);
    },
    [togglePlugin],
  );

  const handleInstallVpkgPath = useCallback(
    (vpkgPath: string) => {
      setDroppedVpkgPath(vpkgPath);
      setManagerOpen(true);
    },
    [setManagerOpen],
  );

  const switchLanguageQuick = useCallback(
    async (target: "zh-CN" | "en") => {
      const activeManifests = usePluginManager
        .getState()
        .records.filter(
          (r) => r.enabled && usePluginManager.getState().statuses[r.manifest.id] === "active",
        )
        .map((r) => r.manifest);
      await setLocalePreference(target, activeManifests);
    },
    [setLocalePreference],
  );

  useEffect(() => {
    void (async () => {
      await initLocale();
      void refreshWorkspaces();
      void bootstrap(BUILTIN_PLUGINS, pushToast);
      void initAppVersion();
    })();
    if (!isTauriEnv()) return;
    const timer = window.setTimeout(() => {
      if (useUpdateStore.getState().autoCheckUpdates) {
        void checkForUpdates({ silent: true, openModal: false });
      }
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [initLocale, bootstrap, pushToast, refreshWorkspaces, initAppVersion, checkForUpdates]);

  // Global drag-and-drop .vpkg hot installation handler in Tauri desktop host
  useEffect(() => {
    if (!isTauriEnv()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active || event.payload.type !== "drop") return;
        const vpkg = event.payload.paths.find((p) => p.toLowerCase().endsWith(".vpkg"));
        if (vpkg) {
          setDroppedVpkgPath(vpkg);
          setManagerOpen(true);
        }
      })
      .then((fn) => {
        if (!active) fn();
        else unlisten = fn;
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [setManagerOpen]);

  // Trigger lazy plugin activation events on view focus, workspace source change, and asset selection
  useEffect(() => {
    if (!activeViewId) return;
    void activateByEvent(`onView:${activeViewId}`);
  }, [activeViewId, activateByEvent]);

  useEffect(() => {
    if (!activeWorkspace?.sourceKind) return;
    void activateByEvent(`onWorkspaceSource:${activeWorkspace.sourceKind}`);
  }, [activeWorkspace?.sourceKind, activateByEvent]);

  useEffect(() => {
    if (!selectedAsset) return;
    const base = (selectedAsset.assetRef.relPath.split("/").pop() ?? "").toLowerCase();
    const dotIdx = base.lastIndexOf(".");
    if (dotIdx >= 0 && dotIdx < base.length - 1) {
      const ext = base.slice(dotIdx + 1);
      void activateByEvent(`onFileExt:${ext}`);
      const prevDot = base.lastIndexOf(".", dotIdx - 1);
      if (prevDot >= 0 && prevDot < dotIdx - 1) {
        const compoundExt = base.slice(prevDot + 1);
        void activateByEvent(`onFileExt:${compoundExt}`);
      }
    }
    void activateByEvent(`onAssetKind:${selectedAsset.kind}`);
  }, [selectedAsset?.assetRef.relPath, selectedAsset?.kind, activateByEvent]);

  // Global Ctrl+K Command Palette, Ctrl+\ Inspector Toggle, Shift+Space Panel Maximize, & plugin shortcuts
  useEffect(() => {
    const matchesShortcut = (e: KeyboardEvent, shortcut: string): boolean => {
      const tokens = shortcut
        .trim()
        .toLowerCase()
        .split(/[\s+]+/)
        .filter(Boolean);
      if (tokens.length === 0) return false;
      const needCtrl = tokens.includes("ctrl") || tokens.includes("cmd") || tokens.includes("meta");
      const needShift = tokens.includes("shift");
      const needAlt = tokens.includes("alt");
      const keyToken = tokens.find(
        (tk) => tk !== "ctrl" && tk !== "cmd" && tk !== "meta" && tk !== "shift" && tk !== "alt",
      );
      if (!keyToken) return false;
      return (
        (e.ctrlKey || e.metaKey) === needCtrl &&
        e.shiftKey === needShift &&
        e.altKey === needAlt &&
        e.key.toLowerCase() === keyToken
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === "\\") {
        e.preventDefault();
        useDockLayoutStore.getState().toggleInspectorPanels();
        return;
      }

      if (paletteOpen || managerOpen || storageModalOpen) return;
      if (useContextMenuStore.getState().open) return;

      const tag = (e.target as HTMLElement | null)?.tagName;
      const isEditable =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean((e.target as HTMLElement | null)?.isContentEditable);
      if (isEditable) return;

      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Space") {
        e.preventDefault();
        useDockLayoutStore.getState().toggleMaximizePanel();
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
      for (const reg of pluginCommands) {
        if (reg.item.shortcut && matchesShortcut(e, reg.item.shortcut)) {
          e.preventDefault();
          void reg.item.run();
          return;
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pluginCommands, paletteOpen, managerOpen, storageModalOpen, setPaletteOpen]);

  const hostCommands = useMemo<CommandRegistration[]>(() => {
    void activityRail;
    void inspectorPanels;
    void dockPanels;
    void pluginRecords;
    void pluginStatuses;
    void locale;

    const dockModules = collectDockModules();
    const openSet = new Set(openPanelIds);
    const hasOpenInspector = dockModules.some(
      (m) => m.category === "inspector" && openSet.has(m.panelId),
    );
    const dockStore = useDockLayoutStore.getState();

    return [
      {
        id: "host.toggleInspector",
        title: hasOpenInspector
          ? t("commands.toggleInspectorCollapse")
          : t("commands.toggleInspectorExpand"),
        category: t("commands.catView"),
        shortcut: "Ctrl \\",
        run: () => dockStore.toggleInspectorPanels(),
      },
      {
        id: "host.toggleMaximizePanel",
        title: t("commands.toggleMaximizePanel"),
        category: t("commands.catLayout"),
        shortcut: "Shift+Space",
        run: () => dockStore.toggleMaximizePanel(),
      },
      {
        id: "host.layoutPreset.default",
        title: t("commands.applyLayoutPreset", { name: t("layout.preset.default") }),
        category: t("commands.catLayout"),
        run: () => dockStore.applyBuiltinPreset("default"),
      },
      {
        id: "host.layoutPreset.dual",
        title: t("commands.applyLayoutPreset", { name: t("layout.preset.dual") }),
        category: t("commands.catLayout"),
        run: () => dockStore.applyBuiltinPreset("dual"),
      },
      {
        id: "host.layoutPreset.focus",
        title: t("commands.applyLayoutPreset", { name: t("layout.preset.focus") }),
        category: t("commands.catLayout"),
        run: () => dockStore.applyBuiltinPreset("focus"),
      },
      {
        id: "host.layoutReset",
        title: t("commands.resetLayout"),
        category: t("commands.catLayout"),
        run: () => {
          dockStore.resetToDefault();
          pushToast("info", t("layout.toast.resetDone"));
        },
      },
      {
        id: "host.toggleLayoutLock",
        title: dockLocked ? t("commands.unlockLayout") : t("commands.lockLayout"),
        category: t("commands.catLayout"),
        run: () => dockStore.setLocked(!dockLocked),
      },
      {
        id: "host.openGeneralSettings",
        title: t("commands.openGeneralSettings"),
        category: t("commands.catHost"),
        run: () => openSettingsModal("general"),
      },
      {
        id: "host.openStorageSettings",
        title: t("commands.openStorageSettings"),
        category: t("commands.catHost"),
        run: () => openSettingsModal("storage"),
      },
      {
        id: "host.switchLanguage.zh",
        title: t("commands.switchLanguageZh"),
        category: t("commands.catHost"),
        run: () => switchLanguageQuick("zh-CN"),
      },
      {
        id: "host.switchLanguage.en",
        title: t("commands.switchLanguageEn"),
        category: t("commands.catHost"),
        run: () => switchLanguageQuick("en"),
      },
      {
        id: "host.openPluginManager",
        title: t("commands.openPluginManager"),
        category: t("commands.catHost"),
        run: () => setManagerOpen(true),
      },
      {
        id: "host.checkAppUpdate",
        title: appVersion
          ? t("commands.checkUpdateWithVersion", { version: appVersion })
          : t("commands.checkUpdateReleases"),
        category: t("commands.catHost"),
        run: () => openUpdateSettingsAndCheck(true),
      },
      ...dockModules.map((mod) => ({
        id: `host.panel.${mod.panelId}`,
        title: t("commands.focusView", { title: mod.title }),
        category: t("commands.catView"),
        run: () => dockStore.openOrFocusPanel(mod.panelId, { activate: true }),
      })),
    ];
  }, [
    locale,
    t,
    activityRail,
    inspectorPanels,
    dockPanels,
    pluginRecords,
    pluginStatuses,
    openPanelIds,
    dockLocked,
    pushToast,
    openSettingsModal,
    switchLanguageQuick,
    setManagerOpen,
    appVersion,
    openUpdateSettingsAndCheck,
  ]);

  return (
    <UiKitLocaleProvider messages={uiKitMessages}>
      <div
        className="h-screen w-screen flex flex-col bg-vx-ground text-vx-ink overflow-hidden select-none"
        onContextMenu={(e) => {
          const target = e.target as HTMLElement | null;
          const tag = target?.tagName;
          if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
          // Suppress native browser menu on generic chrome; contextual targets handle their own scoped menus.
          e.preventDefault();
        }}
      >
        <TopMenuBar
          onInstallVpkgPath={handleInstallVpkgPath}
          onOpenUpdateCheck={openUpdateSettingsAndCheck}
        />

        <DockWorkbench />

        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          hostCommands={hostCommands}
        />
        <PluginManagerModal
          open={managerOpen}
          onClose={() => setManagerOpen(false)}
          droppedVpkgPath={droppedVpkgPath}
          onConsumedDrop={() => setDroppedVpkgPath(null)}
        />
        <StorageSettingsModal
          open={storageModalOpen}
          onClose={() => setStorageModalOpen(false)}
          onDisablePlugin={handleDisablePlugin}
          onOpenPluginManager={() => {
            setStorageModalOpen(false);
            setManagerOpen(true);
          }}
        />
        <ContextMenuHost />
        <ToastHost />
      </div>
    </UiKitLocaleProvider>
  );
}
