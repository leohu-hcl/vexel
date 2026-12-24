import { resolveLocalizedText } from "@vexel/i18n";
import type { ContextMenuEntry, ContextMenuScope } from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";

const GROUP_PRIORITY: Record<string, number> = {
  primary: 10,
  navigation: 20,
  layout: 30,
  split: 35,
  add: 40,
  edit: 50,
  compare: 60,
  cache: 70,
  tools: 80,
  plugin: 90,
  clipboard: 100,
  close: 110,
  danger: 120,
};

function groupRank(group: string): number {
  return GROUP_PRIORITY[group] ?? 85;
}

/**
 * Strips leading/trailing/duplicate separators and recursively cleans nested submenus.
 */
export function cleanMenuEntries(entries: ContextMenuEntry[]): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  for (const raw of entries) {
    if (raw.type === "separator") {
      if (out.length === 0) continue;
      if (out[out.length - 1].type === "separator") continue;
      out.push(raw);
      continue;
    }
    if (raw.type === "header") {
      out.push(raw);
      continue;
    }
    if (raw.submenu) {
      const cleanedSub = cleanMenuEntries(raw.submenu);
      out.push({
        ...raw,
        submenu: cleanedSub,
        disabled: raw.disabled || cleanedSub.length === 0,
      });
      continue;
    }
    out.push(raw);
  }
  while (out.length > 0 && out[out.length - 1].type === "separator") {
    out.pop();
  }
  return out;
}

/**
 * Composes a scoped context menu by merging local target entries with all plugin-registered
 * `registerContextMenuItem` entries matching `scope`, ordered cleanly by group & order.
 */
export function composeScopedContextMenu(
  scope: ContextMenuScope,
  target: unknown,
  localEntries: ContextMenuEntry[] = [],
): ContextMenuEntry[] {
  const registered = useContributionRegistry
    .getState()
    .contextMenuItems.filter(
      ({ item }) => item.scope === scope && (item.when ? item.when(target) : true),
    );

  if (registered.length === 0) {
    return cleanMenuEntries(localEntries);
  }

  const byGroup = new Map<string, typeof registered>();
  for (const reg of registered) {
    const g = reg.item.group ?? "plugin";
    const list = byGroup.get(g) ?? [];
    list.push(reg);
    byGroup.set(g, list);
  }

  const sortedGroups = [...byGroup.entries()].sort(([ga], [gb]) => {
    const diff = groupRank(ga) - groupRank(gb);
    return diff !== 0 ? diff : ga.localeCompare(gb);
  });

  const pluginEntries: ContextMenuEntry[] = [];
  for (let gi = 0; gi < sortedGroups.length; gi++) {
    const [, list] = sortedGroups[gi];
    if (gi > 0) pluginEntries.push({ type: "separator" });
    list
      .slice()
      .sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100))
      .forEach(({ item }) => {
        const label =
          typeof item.label === "function"
            ? (item.label as (arg: unknown) => string)(target)
            : resolveLocalizedText(item.label);
        pluginEntries.push({
          label,
          icon: item.icon,
          shortcut: item.shortcut,
          danger: item.danger,
          checked: item.checked ? item.checked(target) : undefined,
          disabled: item.disabled ? item.disabled(target) : undefined,
          group: item.group,
          order: item.order,
          onClick: () => void item.run(target),
        });
      });
  }

  const combined: ContextMenuEntry[] =
    localEntries.length > 0
      ? [...localEntries, { type: "separator" }, ...pluginEntries]
      : pluginEntries;

  return cleanMenuEntries(combined);
}
