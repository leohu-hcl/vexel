import { create } from "zustand";
import type { Capability, Disposable, PluginContext, PluginManifest, VexelPlugin } from "@vexel/sdk";
import type { BuiltinPluginEntry } from "../builtins/m1Plugins";
import { useContributionRegistry } from "./contributionRegistry";
import { hostEventBus } from "./eventBus";
import {
  buildAssetStreamUrl,
  buildPluginAssetUrl,
  hostApi,
  type InstalledPluginRecord,
} from "./hostApi";
import { initSharedPluginRuntime } from "./sharedModules";
import { useWorkspaceStore } from "./workspaceStore";
import { useContextMenuStore } from "../shell/contextMenuStore";

export type RuntimeStatus = "inactive" | "lazy" | "active" | "error";

interface ActiveInstance {
  plugin: VexelPlugin;
  subscriptions: Disposable[];
  styleEl?: HTMLLinkElement;
}

interface PluginManagerState {
  records: InstalledPluginRecord[];
  statuses: Record<string, RuntimeStatus>;
  errors: Record<string, string>;
  loading: boolean;
  bootstrapped: boolean;

  bootstrap: (
    builtins: Record<string, BuiltinPluginEntry>,
    onToast: (kind: "info" | "success" | "error", text: string) => void,
  ) => Promise<void>;
  activateByEvent: (event: string) => Promise<void>;
  activatePlugin: (pluginId: string) => Promise<void>;
  deactivatePlugin: (pluginId: string) => Promise<void>;
  togglePlugin: (pluginId: string, enabled: boolean) => Promise<void>;
  installVpkg: (vpkgPath: string, approved: Capability[]) => Promise<InstalledPluginRecord>;
  installVpkgFromUrl: (
    sourceUrl: string,
    approved: Capability[],
    opts?: {
      installId?: string;
      pluginId?: string;
      expectedSha256?: string | null;
      onActivating?: () => void;
    },
  ) => Promise<InstalledPluginRecord>;
  installDevPlugin: (dirPath: string, approved: Capability[]) => Promise<InstalledPluginRecord>;
  reloadPlugin: (pluginId: string) => Promise<void>;
  uninstallPlugin: (pluginId: string) => Promise<void>;
}

const activeInstances = new Map<string, ActiveInstance>();
const activatingPromises = new Map<string, Promise<void>>();
let builtinModules: Record<string, BuiltinPluginEntry> = {};
let toastSink: (kind: "info" | "success" | "error", text: string) => void = () => {};
let bootstrapPromise: Promise<void> | null = null;

function extensionOf(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  const idx = base.lastIndexOf(".");
  return idx >= 0 ? base.slice(idx + 1).toLowerCase() : "";
}

function createContext(manifest: PluginManifest, subscriptions: Disposable[]): PluginContext {
  const reg = useContributionRegistry.getState();
  const track = (d: Disposable): Disposable => {
    subscriptions.push(d);
    return d;
  };
  return {
    pluginId: manifest.id,
    manifest,
    subscriptions,
    host: {
      call: (namespace, action, payload) =>
        hostApi.dispatch(manifest.id, namespace, action, payload),
      toast: (kind, message) => toastSink(kind, message),
      assetUrl: (kind, ref) => buildAssetStreamUrl(kind, ref),
      pickFolder: (title) => hostApi.pickFolder(title),
      pickFiles: (title, multiple) => hostApi.pickFiles(title, multiple),
      saveFile: (title, defaultPath) => hostApi.saveFile(title, defaultPath),
      onEvent: (eventName, listener) => track(hostApi.onEvent(eventName, listener)),
      focusView: (viewId) => {
        void usePluginManager.getState().activateByEvent(`onView:${viewId}`);
        useWorkspaceStore.getState().focusView(viewId);
      },
      goBack: () => useWorkspaceStore.getState().goBack(),
      getPreviousViewId: () => useWorkspaceStore.getState().previousViewId,
      showContextMenu: (x, y, entries) => useContextMenuStore.getState().show(x, y, entries),
      isOverlayOpen: () => {
        const ws = useWorkspaceStore.getState();
        if (ws.paletteOpen || ws.managerOpen || ws.storageModalOpen) return true;
        if (useContextMenuStore.getState().open) return true;
        if (typeof document !== "undefined" && document.querySelector('[role="dialog"]')) {
          return true;
        }
        return false;
      },
      disablePlugin: async (targetPluginId) => {
        if (manifest.tier !== "built_in" && targetPluginId !== manifest.id) {
          toastSink("error", "外部插件无权停用其他插件，请在插件管理器中手动操作");
          useWorkspaceStore.getState().setManagerOpen(true);
          return;
        }
        await usePluginManager.getState().togglePlugin(targetPluginId, false);
      },
      openStorageSettings: () => useWorkspaceStore.getState().setStorageModalOpen(true),
      getStorageDir: async () => {
        try {
          const info = await hostApi.getStorageInfo();
          return info.configuredDataDir ?? info.currentDataDir;
        } catch {
          return null;
        }
      },
      workspaces: {
        list: () => useWorkspaceStore.getState().workspaces,
        activeId: () => useWorkspaceStore.getState().activeWorkspaceId,
        setActive: (id) => useWorkspaceStore.getState().setActiveWorkspace(id),
        refresh: () => useWorkspaceStore.getState().refreshWorkspaces(),
        remove: (id) => useWorkspaceStore.getState().removeWorkspace(id),
        rename: (id, name) => useWorkspaceStore.getState().renameWorkspace(id, name),
        subscribe: (listener) => {
          const unsub = useWorkspaceStore.subscribe(listener);
          return { dispose: unsub };
        },
      },
      selection: {
        getAsset: () => useWorkspaceStore.getState().selectedAsset,
        setAsset: (a) => useWorkspaceStore.getState().setSelectedAsset(a),
        getCompare: () => useWorkspaceStore.getState().comparePair,
        setCompare: (p) => useWorkspaceStore.getState().setComparePair(p),
        openInspect: (a, list) => useWorkspaceStore.getState().openInspect(a, list),
        openCompare: (p) => useWorkspaceStore.getState().openCompare(p),
        getInspectList: () => useWorkspaceStore.getState().inspectList,
        stepInspect: (delta) => useWorkspaceStore.getState().stepInspect(delta),
        getPreviewOverride: () => useWorkspaceStore.getState().previewOverride,
        setPreviewOverride: (ov) => useWorkspaceStore.getState().setPreviewOverride(ov),
        subscribe: (listener) => {
          const unsub = useWorkspaceStore.subscribe(listener);
          return { dispose: unsub };
        },
      },
      contributions: {
        hasView: (viewId) =>
          useContributionRegistry.getState().activityRail.some((r) => r.item.id === viewId),
        hasRole: (role) =>
          useContributionRegistry
            .getState()
            .activityRail.some((r) => r.item.roles?.includes(role)),
        findViewByRole: (role) => {
          const hit = useContributionRegistry
            .getState()
            .activityRail.find((r) => r.item.roles?.includes(role));
          return hit
            ? {
                pluginId: hit.pluginId,
                id: hit.item.id,
                title: hit.item.title,
                shortLabel: hit.item.shortLabel,
                roles: hit.item.roles,
                handlesIntents: hit.item.handlesIntents,
              }
            : null;
        },
        listViews: () =>
          useContributionRegistry
            .getState()
            .activityRail.map((r) => ({
              pluginId: r.pluginId,
              id: r.item.id,
              title: r.item.title,
              shortLabel: r.item.shortLabel,
              roles: r.item.roles,
              handlesIntents: r.item.handlesIntents,
            })),
        listViewers: () =>
          useContributionRegistry
            .getState()
            .viewers.map((r) => ({ pluginId: r.pluginId, viewer: r.item })),
        matchViewers: (asset) => {
          const lowerName = (asset.assetRef.relPath.split("/").pop() ?? asset.assetRef.relPath).toLowerCase();
          const ext = extensionOf(asset.assetRef.relPath);
          return useContributionRegistry
            .getState()
            .viewers.filter((r) =>
              r.item.extensions.some((pattern) => {
                const norm = pattern.replace(/^\./, "").toLowerCase();
                if (norm === "*") return true;
                if (norm.includes(".")) {
                  return lowerName.endsWith(`.${norm}`);
                }
                return ext !== "" && norm === ext;
              }),
            )
            .map((r) => ({ pluginId: r.pluginId, viewer: r.item }));
        },
        listCanvasTools: () =>
          useContributionRegistry
            .getState()
            .canvasTools.map((r) => ({ pluginId: r.pluginId, tool: r.item })),
        listWorkspaceActions: () =>
          useContributionRegistry
            .getState()
            .workspaceActions.map((r) => ({ pluginId: r.pluginId, action: r.item })),
        listWorkspaceSources: () =>
          useContributionRegistry
            .getState()
            .workspaceSources.map((r) => ({ pluginId: r.pluginId, source: r.item })),
        listWorkspaceBadges: () =>
          useContributionRegistry
            .getState()
            .workspaceBadges.map((r) => ({ pluginId: r.pluginId, badge: r.item })),
        listToolbarActions: (scope) =>
          useContributionRegistry
            .getState()
            .toolbarActions.filter((r) => r.item.scope === scope)
            .map((r) => ({ pluginId: r.pluginId, action: r.item })),
        listAssetActions: () =>
          useContributionRegistry
            .getState()
            .assetActions.map((r) => ({ pluginId: r.pluginId, action: r.item })),
        getActiveCanvasToolId: () => useContributionRegistry.getState().activeCanvasToolId,
        setActiveCanvasToolId: (toolId) =>
          useContributionRegistry.getState().setActiveCanvasToolId(toolId),
        subscribe: (listener) => {
          const unsub = useContributionRegistry.subscribe(listener);
          return { dispose: unsub };
        },
      },
      events: {
        emit: (topic, payload) => hostEventBus.emit(topic, payload),
        on: (topic, listener) => track(hostEventBus.on(topic, listener)),
      },
      intents: {
        canHandle: (intent) => {
          const st = useContributionRegistry.getState();
          if (st.intents.some((r) => r.item.intent === intent)) return true;
          if (st.activityRail.some((r) => r.item.handlesIntents?.includes(intent))) return true;
          const recs = usePluginManager.getState().records;
          return recs.some(
            (r) => r.enabled && (r.manifest.activationEvents ?? []).includes(`onIntent:${intent}`),
          );
        },
        invoke: async (intent, payload) => {
          await usePluginManager.getState().activateByEvent(`onIntent:${intent}`);
          const st = useContributionRegistry.getState();
          const explicit = st.intents.find((r) => r.item.intent === intent);
          if (explicit) {
            await explicit.item.handler(payload);
            return true;
          }
          const viewHit = st.activityRail.find((r) => r.item.handlesIntents?.includes(intent));
          if (viewHit) {
            await usePluginManager.getState().activateByEvent(`onView:${viewHit.item.id}`);
            useWorkspaceStore.getState().focusView(viewHit.item.id);
            return true;
          }
          return false;
        },
      },
    },
    registerActivityRail: (item) => track(reg.addActivityRail(manifest.id, item)),
    registerViewer: (viewer) => track(reg.addViewer(manifest.id, viewer)),
    registerCanvasTool: (tool) => track(reg.addCanvasTool(manifest.id, tool)),
    registerInspectorPanel: (panel) => track(reg.addInspectorPanel(manifest.id, panel)),
    registerCommand: (cmd) => track(reg.addCommand(manifest.id, cmd)),
    registerSettingsSection: (section) => track(reg.addSettingsSection(manifest.id, section)),
    registerWorkspaceAction: (action) => track(reg.addWorkspaceAction(manifest.id, action)),
    registerWorkspaceSourceMeta: (meta) => track(reg.addWorkspaceSourceMeta(manifest.id, meta)),
    registerWorkspaceBadge: (badge) => track(reg.addWorkspaceBadge(manifest.id, badge)),
    registerToolbarAction: (action) => track(reg.addToolbarAction(manifest.id, action)),
    registerAssetAction: (action) => track(reg.addAssetAction(manifest.id, action)),
    registerIntent: (intent, handler) => track(reg.addIntent(manifest.id, intent, handler)),
  };
}

function shouldActivateOnStartup(manifest: PluginManifest): boolean {
  const evs = manifest.activationEvents ?? [];
  return evs.length === 0 || evs.includes("onStartup") || evs.includes("*");
}

export const usePluginManager = create<PluginManagerState>((set, get) => ({
  records: [],
  statuses: {},
  errors: {},
  loading: false,
  bootstrapped: false,

  bootstrap: async (builtins, onToast) => {
    builtinModules = builtins;
    toastSink = onToast;
    if (bootstrapPromise) {
      return bootstrapPromise;
    }

    bootstrapPromise = (async () => {
      initSharedPluginRuntime();
      set({ loading: true });

      try {
        const records = await hostApi.listPlugins();
        const prevStatuses = get().statuses;
        const statuses: Record<string, RuntimeStatus> = {};
        for (const rec of records) {
          const id = rec.manifest.id;
          if (activeInstances.has(id)) {
            statuses[id] = "active";
          } else if (prevStatuses[id] === "error") {
            statuses[id] = "error";
          } else {
            statuses[id] = rec.enabled
              ? shouldActivateOnStartup(rec.manifest)
                ? "inactive"
                : "lazy"
              : "inactive";
          }
        }
        set({ records, statuses, loading: false });

        for (const rec of records) {
          if (rec.enabled && shouldActivateOnStartup(rec.manifest)) {
            await get().activatePlugin(rec.manifest.id);
          }
        }
        const savedViewId = useWorkspaceStore.getState().activeViewId;
        if (savedViewId) {
          await get().activateByEvent(`onView:${savedViewId}`);
        }
      } catch (err) {
        set({ loading: false });
        toastSink("error", `插件系统初始化失败: ${String(err)}`);
      } finally {
        set({ bootstrapped: true });
        bootstrapPromise = null;
      }
    })();

    return bootstrapPromise;
  },

  activateByEvent: async (event) => {
    const { records, statuses, activatePlugin } = get();
    for (const rec of records) {
      if (!rec.enabled) continue;
      if (statuses[rec.manifest.id] === "active") continue;
      const evs = rec.manifest.activationEvents ?? [];
      if (evs.includes(event) || evs.includes("*")) {
        await activatePlugin(rec.manifest.id);
      }
    }
  },

  activatePlugin: async (pluginId) => {
    if (activeInstances.has(pluginId)) {
      if (get().statuses[pluginId] !== "active") {
        set((s) => ({ statuses: { ...s.statuses, [pluginId]: "active" } }));
      }
      return;
    }
    const inflight = activatingPromises.get(pluginId);
    if (inflight) {
      return inflight;
    }
    const rec = get().records.find((r) => r.manifest.id === pluginId);
    if (!rec || !rec.enabled) return;

    const run = (async () => {
      const subscriptions: Disposable[] = [];
      let styleEl: HTMLLinkElement | undefined;

      try {
        let pluginMod: VexelPlugin | undefined;
        if (rec.manifest.tier === "built_in") {
          const entry = builtinModules[pluginId];
          if (typeof entry === "function") {
            const loaded = await entry();
            pluginMod = ("default" in loaded ? loaded.default : loaded) as VexelPlugin;
          } else {
            pluginMod = entry;
          }
        } else if (rec.manifest.frontend?.entry) {
          if (rec.manifest.frontend.style) {
            styleEl = document.createElement("link");
            styleEl.rel = "stylesheet";
            styleEl.dataset.vexelPlugin = pluginId;
            styleEl.href = `${buildPluginAssetUrl(pluginId, rec.manifest.frontend.style)}?t=${Date.now()}`;
            document.head.appendChild(styleEl);
          }
          const entryUrl = `${buildPluginAssetUrl(pluginId, rec.manifest.frontend.entry)}?t=${Date.now()}`;
          const imported = await import(/* @vite-ignore */ entryUrl);
          pluginMod = (imported.default ?? imported) as VexelPlugin;
        }

        if (!pluginMod || typeof pluginMod.activate !== "function") {
          throw new Error(`插件 '${pluginId}' 缺少默认导出的 activate(ctx) 函数`);
        }

        const ctx = createContext(rec.manifest, subscriptions);
        await pluginMod.activate(ctx);
        activeInstances.set(pluginId, { plugin: pluginMod, subscriptions, styleEl });

        set((s) => ({
          statuses: { ...s.statuses, [pluginId]: "active" },
          errors: Object.fromEntries(Object.entries(s.errors).filter(([k]) => k !== pluginId)),
        }));
      } catch (err) {
        subscriptions.forEach((d) => d.dispose());
        useContributionRegistry.getState().disposeByPlugin(pluginId);
        styleEl?.remove();
        const msg = err instanceof Error ? err.message : String(err);
        set((s) => ({
          statuses: { ...s.statuses, [pluginId]: "error" },
          errors: { ...s.errors, [pluginId]: msg },
        }));
        toastSink("error", `插件 ${rec.manifest.name} 激活失败: ${msg}`);
      } finally {
        activatingPromises.delete(pluginId);
      }
    })();

    activatingPromises.set(pluginId, run);
    return run;
  },

  deactivatePlugin: async (pluginId) => {
    const inst = activeInstances.get(pluginId);
    if (inst) {
      try {
        await inst.plugin.deactivate?.();
      } catch (err) {
        console.warn(`[Vexel] deactivate error for ${pluginId}:`, err);
      }
      for (const d of inst.subscriptions) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
      inst.styleEl?.remove();
      activeInstances.delete(pluginId);
    }
    useContributionRegistry.getState().disposeByPlugin(pluginId);
    set((s) => ({
      statuses: { ...s.statuses, [pluginId]: "inactive" },
    }));
  },

  togglePlugin: async (pluginId, enabled) => {
    const updated = await hostApi.setPluginEnabled(pluginId, enabled);
    set((s) => ({
      records: s.records.map((r) => (r.manifest.id === pluginId ? updated : r)),
    }));
    if (enabled) {
      await get().activatePlugin(pluginId);
      toastSink("success", `已启用插件：${updated.manifest.name}`);
    } else {
      await get().deactivatePlugin(pluginId);
      toastSink("info", `已停用插件并清理其贡献槽位：${updated.manifest.name}`);
    }
  },

  installVpkg: async (vpkgPath, approved) => {
    const rec = await hostApi.installVpkg(vpkgPath, approved);
    await get().deactivatePlugin(rec.manifest.id);
    set((s) => ({
      records: [...s.records.filter((r) => r.manifest.id !== rec.manifest.id), rec],
      statuses: { ...s.statuses, [rec.manifest.id]: "inactive" },
    }));
    await get().activatePlugin(rec.manifest.id);
    toastSink("success", `已热安装并启用外部插件：${rec.manifest.name}`);
    return rec;
  },

  installVpkgFromUrl: async (sourceUrl, approved, opts) => {
    const rec = await hostApi.installVpkgFromUrl(sourceUrl, approved, opts);
    opts?.onActivating?.();
    await get().deactivatePlugin(rec.manifest.id);
    set((s) => ({
      records: [...s.records.filter((r) => r.manifest.id !== rec.manifest.id), rec],
      statuses: { ...s.statuses, [rec.manifest.id]: "inactive" },
    }));
    await get().activatePlugin(rec.manifest.id);
    toastSink("success", `已从市场索引安装并启用插件：${rec.manifest.name}`);
    return rec;
  },

  installDevPlugin: async (dirPath, approved) => {
    const rec = await hostApi.installDevPlugin(dirPath, approved);
    await get().deactivatePlugin(rec.manifest.id);
    set((s) => ({
      records: [...s.records.filter((r) => r.manifest.id !== rec.manifest.id), rec],
      statuses: { ...s.statuses, [rec.manifest.id]: "inactive" },
    }));
    await get().activatePlugin(rec.manifest.id);
    toastSink("success", `已挂载本地开发目录并热激活：${rec.manifest.name}`);
    return rec;
  },

  reloadPlugin: async (pluginId) => {
    await hostApi.stopSidecar(pluginId);
    await get().deactivatePlugin(pluginId);
    await get().activatePlugin(pluginId);
    toastSink("success", `已热重载外部插件：${pluginId}`);
  },

  uninstallPlugin: async (pluginId) => {
    await get().deactivatePlugin(pluginId);
    await hostApi.uninstallPlugin(pluginId);
    set((s) => ({
      records: s.records.filter((r) => r.manifest.id !== pluginId),
      statuses: Object.fromEntries(Object.entries(s.statuses).filter(([k]) => k !== pluginId)),
    }));
    toastSink("info", `已卸载插件：${pluginId}`);
  },
}));
