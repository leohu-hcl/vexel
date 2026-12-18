import { create } from "zustand";
import type {
  ActivityRailRegistration,
  CanvasToolRegistration,
  CommandRegistration,
  Disposable,
  InspectorPanelRegistration,
  SettingsSectionRegistration,
  ViewerRegistration,
} from "@vexel/sdk";

export interface RegisteredItem<T> {
  pluginId: string;
  item: T;
}

interface ContributionState {
  activityRail: RegisteredItem<ActivityRailRegistration>[];
  viewers: RegisteredItem<ViewerRegistration>[];
  canvasTools: RegisteredItem<CanvasToolRegistration>[];
  inspectorPanels: RegisteredItem<InspectorPanelRegistration>[];
  commands: RegisteredItem<CommandRegistration>[];
  settingsSections: RegisteredItem<SettingsSectionRegistration>[];
  activeCanvasToolId: string | null;

  addActivityRail: (pluginId: string, item: ActivityRailRegistration) => Disposable;
  addViewer: (pluginId: string, item: ViewerRegistration) => Disposable;
  addCanvasTool: (pluginId: string, item: CanvasToolRegistration) => Disposable;
  addInspectorPanel: (pluginId: string, item: InspectorPanelRegistration) => Disposable;
  addCommand: (pluginId: string, item: CommandRegistration) => Disposable;
  addSettingsSection: (pluginId: string, item: SettingsSectionRegistration) => Disposable;
  setActiveCanvasToolId: (toolId: string | null) => void;
  disposeByPlugin: (pluginId: string) => void;
}

export const useContributionRegistry = create<ContributionState>((set) => ({
  activityRail: [],
  viewers: [],
  canvasTools: [],
  inspectorPanels: [],
  commands: [],
  settingsSections: [],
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
        viewers: s.viewers.filter((r) => r.pluginId !== pluginId),
        canvasTools: nextTools,
        inspectorPanels: s.inspectorPanels.filter((r) => r.pluginId !== pluginId),
        commands: s.commands.filter((r) => r.pluginId !== pluginId),
        settingsSections: s.settingsSections.filter((r) => r.pluginId !== pluginId),
        activeCanvasToolId: stillActive,
      };
    });
  },
}));
