import { extractManifestL10n, type MessageCatalog } from "@vexel/i18n";
import type { PluginManifest, VexelPlugin } from "@vexel/sdk";
import workspaceLocalPlugin from "@vexel/plugin-workspace-local";
import workspaceNasPlugin from "@vexel/plugin-workspace-nas";
import versioningPlugin from "@vexel/plugin-versioning";
import viewerImageDiffPlugin from "@vexel/plugin-viewer-image-diff";

import workspaceLocalManifest from "@vexel/plugin-workspace-local/manifest.json";
import viewerImageDiffManifest from "@vexel/plugin-viewer-image-diff/manifest.json";
import workspaceNasManifest from "@vexel/plugin-workspace-nas/manifest.json";
import versioningManifest from "@vexel/plugin-versioning/manifest.json";

import workspaceLocalZh from "@vexel/plugin-workspace-local/locales/zh-CN.json";
import workspaceLocalEn from "@vexel/plugin-workspace-local/locales/en.json";
import viewerImageDiffZh from "@vexel/plugin-viewer-image-diff/locales/zh-CN.json";
import viewerImageDiffEn from "@vexel/plugin-viewer-image-diff/locales/en.json";
import workspaceNasZh from "@vexel/plugin-workspace-nas/locales/zh-CN.json";
import workspaceNasEn from "@vexel/plugin-workspace-nas/locales/en.json";
import versioningZh from "@vexel/plugin-versioning/locales/zh-CN.json";
import versioningEn from "@vexel/plugin-versioning/locales/en.json";

import { registerBuiltinLocaleBundles, type BuiltinLocaleBundles } from "../runtime/i18nStore";

export type BuiltinPluginEntry =
  | VexelPlugin
  | (() => Promise<VexelPlugin | { default: VexelPlugin }>);

export const BUILTIN_LOCALE_BUNDLES: BuiltinLocaleBundles = {
  "vexel.workspace.local": {
    "zh-CN": workspaceLocalZh as MessageCatalog,
    en: workspaceLocalEn as MessageCatalog,
  },
  "vexel.viewer.image-diff": {
    "zh-CN": viewerImageDiffZh as MessageCatalog,
    en: viewerImageDiffEn as MessageCatalog,
  },
  "vexel.workspace.nas": {
    "zh-CN": workspaceNasZh as MessageCatalog,
    en: workspaceNasEn as MessageCatalog,
  },
  "vexel.versioning": {
    "zh-CN": versioningZh as MessageCatalog,
    en: versioningEn as MessageCatalog,
  },
};

registerBuiltinLocaleBundles(BUILTIN_LOCALE_BUNDLES);

function withManifestL10n(raw: PluginManifest): PluginManifest {
  const bundles = BUILTIN_LOCALE_BUNDLES[raw.id];
  if (!bundles) return raw;
  const manifestL10n: Record<string, Record<string, string>> = {};
  for (const [loc, cat] of Object.entries(bundles)) {
    const extracted = extractManifestL10n(cat);
    if (Object.keys(extracted).length > 0) {
      manifestL10n[loc] = extracted;
    }
  }
  return Object.keys(manifestL10n).length > 0 ? { ...raw, manifestL10n } : raw;
}

export const BUILTIN_MANIFESTS: PluginManifest[] = [
  withManifestL10n(workspaceLocalManifest as PluginManifest),
  withManifestL10n(viewerImageDiffManifest as PluginManifest),
  withManifestL10n(workspaceNasManifest as PluginManifest),
  withManifestL10n(versioningManifest as PluginManifest),
];

export const BUILTIN_PLUGINS: Record<string, BuiltinPluginEntry> = {
  "vexel.workspace.local": workspaceLocalPlugin,
  "vexel.workspace.nas": workspaceNasPlugin,
  "vexel.versioning": versioningPlugin,
  "vexel.viewer.image-diff": viewerImageDiffPlugin,
};
