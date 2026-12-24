import type { ReactNode } from "react";
import { resolveLocalizedText } from "@vexel/i18n";
import type {
  ActivityRailRegistration,
  DockPanelCategory,
  DockPanelHints,
  DockPanelRegistration,
  InspectorPanelRegistration,
  PluginManifest,
} from "@vexel/sdk";
import { useContributionRegistry, type RegisteredItem } from "../../runtime/contributionRegistry";
import { resolveManifestText } from "../../runtime/i18nStore";
import { usePluginManager } from "../../runtime/pluginLoader";

export type DockModuleSourceKind =
  | "activityRail"
  | "inspector"
  | "dockPanel"
  | "lazyActivityRail"
  | "lazyDockPanel";

export interface DockModuleDescriptor {
  panelId: string;
  sourceKind: DockModuleSourceKind;
  pluginId: string;
  localId: string;
  title: string;
  category: DockPanelCategory;
  order: number;
  roles: string[];
  icon?: ReactNode;
  hiddenInDefault: boolean;
  dock?: DockPanelHints;
  isLazy: boolean;
}

export function viewPanelId(viewId: string): string {
  return `view:${viewId}`;
}

export function inspectorPanelId(pluginId: string, id: string): string {
  return `inspector:${pluginId}:${id}`;
}

export function dockPanelId(pluginId: string, id: string): string {
  return `panel:${pluginId}:${id}`;
}

export function extractViewIdFromPanelId(panelId: string | null | undefined): string | null {
  if (!panelId || !panelId.startsWith("view:")) return null;
  return panelId.slice("view:".length) || null;
}

export function collectDockModules(): DockModuleDescriptor[] {
  const reg = useContributionRegistry.getState();
  const pm = usePluginManager.getState();
  const list: DockModuleDescriptor[] = [];
  const seenPanelIds = new Set<string>();

  for (const entry of reg.activityRail) {
    const pid = viewPanelId(entry.item.id);
    if (seenPanelIds.has(pid)) continue;
    seenPanelIds.add(pid);
    const order = entry.item.order ?? 100;
    list.push({
      panelId: pid,
      sourceKind: "activityRail",
      pluginId: entry.pluginId,
      localId: entry.item.id,
      title: resolveLocalizedText(entry.item.title),
      category: order >= 80 ? "tool" : "workspace",
      order,
      roles: entry.item.roles ?? [],
      icon: entry.item.icon,
      hiddenInDefault: Boolean(entry.item.hiddenInRail) || entry.item.dock?.defaultOpen === false,
      dock: entry.item.dock,
      isLazy: false,
    });
  }

  for (const entry of reg.dockPanels) {
    const pid = dockPanelId(entry.pluginId, entry.item.id);
    if (seenPanelIds.has(pid)) continue;
    seenPanelIds.add(pid);
    list.push({
      panelId: pid,
      sourceKind: "dockPanel",
      pluginId: entry.pluginId,
      localId: entry.item.id,
      title: resolveLocalizedText(entry.item.title),
      category: entry.item.category ?? "workspace",
      order: entry.item.order ?? 100,
      roles: entry.item.roles ?? [],
      icon: entry.item.icon,
      hiddenInDefault: entry.item.dock?.defaultOpen === false,
      dock: entry.item.dock,
      isLazy: false,
    });
  }

  for (const entry of reg.inspectorPanels) {
    const pid = inspectorPanelId(entry.pluginId, entry.item.id);
    if (seenPanelIds.has(pid)) continue;
    seenPanelIds.add(pid);
    list.push({
      panelId: pid,
      sourceKind: "inspector",
      pluginId: entry.pluginId,
      localId: entry.item.id,
      title: resolveLocalizedText(entry.item.title),
      category: "inspector",
      order: entry.item.order ?? 100,
      roles: [],
      icon: entry.item.icon,
      hiddenInDefault: entry.item.dock?.defaultOpen === false,
      dock: entry.item.dock,
      isLazy: false,
    });
  }

  // Include enabled lazy plugins that declare views / dockPanels in manifest.json
  for (const rec of pm.records) {
    if (!rec.enabled || pm.statuses[rec.manifest.id] === "active") continue;
    const manifest: PluginManifest = rec.manifest;
    for (const decl of manifest.contributes?.activityRail ?? []) {
      const pid = viewPanelId(decl.id);
      if (seenPanelIds.has(pid)) continue;
      seenPanelIds.add(pid);
      const order = decl.order ?? 100;
      list.push({
        panelId: pid,
        sourceKind: "lazyActivityRail",
        pluginId: manifest.id,
        localId: decl.id,
        title: resolveManifestText(
          manifest,
          `contributes.activityRail.${decl.id}.title`,
          decl.title,
        ),
        category: order >= 80 ? "tool" : "workspace",
        order,
        roles: [],
        hiddenInDefault: Boolean(decl.hiddenInRail),
        isLazy: true,
      });
    }
    for (const decl of manifest.contributes?.dockPanels ?? []) {
      const pid = dockPanelId(manifest.id, decl.id);
      if (seenPanelIds.has(pid)) continue;
      seenPanelIds.add(pid);
      list.push({
        panelId: pid,
        sourceKind: "lazyDockPanel",
        pluginId: manifest.id,
        localId: decl.id,
        title: resolveManifestText(
          manifest,
          `contributes.dockPanels.${decl.id}.title`,
          decl.title,
        ),
        category: decl.category ?? "workspace",
        order: decl.order ?? 100,
        roles: [],
        hiddenInDefault: true,
        isLazy: true,
      });
    }
  }

  return list.sort((a, b) => a.order - b.order);
}

export function findDockModule(idOrPanelId: string): DockModuleDescriptor | null {
  const modules = collectDockModules();
  const exact = modules.find((m) => m.panelId === idOrPanelId);
  if (exact) return exact;
  // Support shorthand view id or local panel id
  const byView = modules.find((m) => m.panelId === viewPanelId(idOrPanelId));
  if (byView) return byView;
  return modules.find((m) => m.localId === idOrPanelId) ?? null;
}

export function resolveRegisteredEntry(panelId: string):
  | { kind: "activityRail"; entry: RegisteredItem<ActivityRailRegistration> }
  | { kind: "inspector"; entry: RegisteredItem<InspectorPanelRegistration> }
  | { kind: "dockPanel"; entry: RegisteredItem<DockPanelRegistration> }
  | null {
  const reg = useContributionRegistry.getState();

  if (panelId.startsWith("view:")) {
    const viewId = panelId.slice("view:".length);
    const hit = reg.activityRail.find((r) => r.item.id === viewId);
    return hit ? { kind: "activityRail", entry: hit } : null;
  }

  if (panelId.startsWith("inspector:")) {
    const rest = panelId.slice("inspector:".length);
    const hit = reg.inspectorPanels.find((r) => `${r.pluginId}:${r.item.id}` === rest);
    return hit ? { kind: "inspector", entry: hit } : null;
  }

  if (panelId.startsWith("panel:")) {
    const rest = panelId.slice("panel:".length);
    const hit = reg.dockPanels.find((r) => `${r.pluginId}:${r.item.id}` === rest);
    return hit ? { kind: "dockPanel", entry: hit } : null;
  }

  return null;
}

export function isPanelAvailable(panelId: string): boolean {
  if (resolveRegisteredEntry(panelId)) return true;
  // Allow enabled lazy plugins whose manifest declares this panel
  const mod = collectDockModules().find((m) => m.panelId === panelId);
  return Boolean(mod);
}
