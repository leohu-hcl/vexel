import { create } from "zustand";
import type {
  ActivityRailRegistration,
  AssetActionRegistration,
  CanvasToolRegistration,
  CommandRegistration,
  ContextMenuItemRegistration,
  Disposable,
  DockPanelRegistration,
  InspectorPanelRegistration,
  IntentHandler,
  MenuItemRegistration,
  SettingsSectionRegistration,
  ViewerRegistration,
  WorkspaceActionRegistration,
  WorkspaceBadgeRegistration,
  WorkspaceSourceMetaRegistration,
  WorkspaceToolbarActionRegistration,
} from "@vexel/sdk";

export interface RegisteredItem<T> {
  pluginId: string;
  item: T;
}

export interface IntentRegistration {
  intent: string;
  handler: IntentHandler;
}

interface ContributionState {
  activityRail: RegisteredItem<ActivityRailRegistration>[];
  dockPanels: RegisteredItem<DockPanelRegistration>[];
  viewers: RegisteredItem<ViewerRegistration>[];
  canvasTools: RegisteredItem<CanvasToolRegistration>[];
  inspectorPanels: RegisteredItem<InspectorPanelRegistration>[];
  commands: RegisteredItem<CommandRegistration>[];
  settingsSections: RegisteredItem<SettingsSectionRegistration>[];
  workspaceActions: RegisteredItem<WorkspaceActionRegistration>[];
  workspaceSources: RegisteredItem<WorkspaceSourceMetaRegistration>[];
  workspaceBadges: RegisteredItem<WorkspaceBadgeRegistration>[];
  toolbarActions: RegisteredItem<WorkspaceToolbarActionRegistration>[];
  assetActions: RegisteredItem<AssetActionRegistration>[];
  menuItems: RegisteredItem<MenuItemRegistration>[];
  contextMenuItems: RegisteredItem<ContextMenuItemRegistration>[];
  intents: RegisteredItem<IntentRegistration>[];
  activeCanvasToolId: string | null;

  addActivityRail: (pluginId: string, item: ActivityRailRegistration) => Disposable;
  addDockPanel: (pluginId: string, item: DockPanelRegistration) => Disposable;
  addViewer: (pluginId: string, item: ViewerRegistration) => Disposable;
  addCanvasTool: (pluginId: string, item: CanvasToolRegistration) => Disposable;
  addInspectorPanel: (pluginId: string, item: InspectorPanelRegistration) => Disposable;
  addCommand: (pluginId: string, item: CommandRegistration) => Disposable;
  addSettingsSection: (pluginId: string, item: SettingsSectionRegistration) => Disposable;
  addWorkspaceAction: (pluginId: string, item: WorkspaceActionRegistration) => Disposable;
  addWorkspaceSourceMeta: (pluginId: string, item: WorkspaceSourceMetaRegistration) => Disposable;
  addWorkspaceBadge: (pluginId: string, item: WorkspaceBadgeRegistration) => Disposable;
  addToolbarAction: (pluginId: string, item: WorkspaceToolbarActionRegistration) => Disposable;
  addAssetAction: (pluginId: string, item: AssetActionRegistration) => Disposable;
  addMenuItem: (pluginId: string, item: MenuItemRegistration) => Disposable;
  addContextMenuItem: (pluginId: string, item: ContextMenuItemRegistration) => Disposable;
  addIntent: (pluginId: string, intent: string, handler: IntentHandler) => Disposable;
  setActiveCanvasToolId: (toolId: string | null) => void;
  disposeByPlugin: (pluginId: string) => void;
}

export const useContributionRegistry = create<ContributionState>((set) => ({
  activityRail: [],
  dockPanels: [],
  viewers: [],
  canvasTools: [],
  inspectorPanels: [],
  commands: [],
  settingsSections: [],
  workspaceActions: [],
  workspaceSources: [],
  workspaceBadges: [],
  toolbarActions: [],
  assetActions: [],
  menuItems: [],
  contextMenuItems: [],
  intents: [],
  activeCanvasToolId: null,

  addActivityRail: (pluginId, item) => {
    set((s) => ({
      activityRail: [
        ...s.activityRail.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          activityRail: s.activityRail.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addDockPanel: (pluginId, item) => {
    set((s) => ({
      dockPanels: [
        ...s.dockPanels.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          dockPanels: s.dockPanels.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addViewer: (pluginId, item) => {
    set((s) => ({
      viewers: [
        ...s.viewers.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (b.item.priority ?? 0) - (a.item.priority ?? 0)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          viewers: s.viewers.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        })),
    };
  },

  addCanvasTool: (pluginId, item) => {
    set((s) => ({
      canvasTools: [
        ...s.canvasTools.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => {
          const nextTools = s.canvasTools.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          );
          const stillActive =
            s.activeCanvasToolId && nextTools.some((t) => t.item.id === s.activeCanvasToolId)
              ? s.activeCanvasToolId
              : null;
          return { canvasTools: nextTools, activeCanvasToolId: stillActive };
        }),
    };
  },

  addInspectorPanel: (pluginId, item) => {
    set((s) => ({
      inspectorPanels: [
        ...s.inspectorPanels.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          inspectorPanels: s.inspectorPanels.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addCommand: (pluginId, item) => {
    set((s) => ({
      commands: [
        ...s.commands.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ],
    }));
    return {
      dispose: () =>
        set((s) => ({
          commands: s.commands.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        })),
    };
  },

  addSettingsSection: (pluginId, item) => {
    set((s) => ({
      settingsSections: [
        ...s.settingsSections.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          settingsSections: s.settingsSections.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addWorkspaceAction: (pluginId, item) => {
    set((s) => ({
      workspaceActions: [
        ...s.workspaceActions.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          workspaceActions: s.workspaceActions.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addWorkspaceSourceMeta: (pluginId, item) => {
    set((s) => ({
      workspaceSources: [
        ...s.workspaceSources.filter(
          (r) => !(r.pluginId === pluginId && r.item.kind === item.kind),
        ),
        { pluginId, item },
      ],
    }));
    return {
      dispose: () =>
        set((s) => ({
          workspaceSources: s.workspaceSources.filter(
            (r) => !(r.pluginId === pluginId && r.item.kind === item.kind),
          ),
        })),
    };
  },

  addWorkspaceBadge: (pluginId, item) => {
    set((s) => ({
      workspaceBadges: [
        ...s.workspaceBadges.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          workspaceBadges: s.workspaceBadges.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addToolbarAction: (pluginId, item) => {
    set((s) => ({
      toolbarActions: [
        ...s.toolbarActions.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          toolbarActions: s.toolbarActions.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addAssetAction: (pluginId, item) => {
    set((s) => ({
      assetActions: [
        ...s.assetActions.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          assetActions: s.assetActions.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addMenuItem: (pluginId, item) => {
    set((s) => ({
      menuItems: [
        ...s.menuItems.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          menuItems: s.menuItems.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addContextMenuItem: (pluginId, item) => {
    set((s) => ({
      contextMenuItems: [
        ...s.contextMenuItems.filter((r) => !(r.pluginId === pluginId && r.item.id === item.id)),
        { pluginId, item },
      ].sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100)),
    }));
    return {
      dispose: () =>
        set((s) => ({
          contextMenuItems: s.contextMenuItems.filter(
            (r) => !(r.pluginId === pluginId && r.item.id === item.id),
          ),
        })),
    };
  },

  addIntent: (pluginId, intent, handler) => {
    set((s) => ({
      intents: [
        ...s.intents.filter((r) => !(r.pluginId === pluginId && r.item.intent === intent)),
        { pluginId, item: { intent, handler } },
      ],
    }));
    return {
      dispose: () =>
        set((s) => ({
          intents: s.intents.filter(
            (r) => !(r.pluginId === pluginId && r.item.intent === intent),
          ),
        })),
    };
  },

  setActiveCanvasToolId: (toolId) => set({ activeCanvasToolId: toolId }),

  disposeByPlugin: (pluginId) => {
    set((s) => {
      const nextTools = s.canvasTools.filter((r) => r.pluginId !== pluginId);
      const stillActive =
        s.activeCanvasToolId && nextTools.some((t) => t.item.id === s.activeCanvasToolId)
          ? s.activeCanvasToolId
          : null;
      return {
        activityRail: s.activityRail.filter((r) => r.pluginId !== pluginId),
        dockPanels: s.dockPanels.filter((r) => r.pluginId !== pluginId),
        viewers: s.viewers.filter((r) => r.pluginId !== pluginId),
        canvasTools: nextTools,
        inspectorPanels: s.inspectorPanels.filter((r) => r.pluginId !== pluginId),
        commands: s.commands.filter((r) => r.pluginId !== pluginId),
        settingsSections: s.settingsSections.filter((r) => r.pluginId !== pluginId),
        workspaceActions: s.workspaceActions.filter((r) => r.pluginId !== pluginId),
        workspaceSources: s.workspaceSources.filter((r) => r.pluginId !== pluginId),
        workspaceBadges: s.workspaceBadges.filter((r) => r.pluginId !== pluginId),
        toolbarActions: s.toolbarActions.filter((r) => r.pluginId !== pluginId),
        assetActions: s.assetActions.filter((r) => r.pluginId !== pluginId),
        menuItems: s.menuItems.filter((r) => r.pluginId !== pluginId),
        contextMenuItems: s.contextMenuItems.filter((r) => r.pluginId !== pluginId),
        intents: s.intents.filter((r) => r.pluginId !== pluginId),
        activeCanvasToolId: stillActive,
      };
    });
  },
}));
