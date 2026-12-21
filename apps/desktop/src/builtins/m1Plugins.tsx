import type { PluginManifest, VexelPlugin } from "@vexel/sdk";
import workspaceLocalPlugin from "@vexel/plugin-workspace-local";
import workspaceNasPlugin from "@vexel/plugin-workspace-nas";
import versioningPlugin from "@vexel/plugin-versioning";
import viewerImageDiffPlugin from "@vexel/plugin-viewer-image-diff";

import workspaceLocalManifest from "@vexel/plugin-workspace-local/manifest.json";
import viewerImageDiffManifest from "@vexel/plugin-viewer-image-diff/manifest.json";
import workspaceNasManifest from "@vexel/plugin-workspace-nas/manifest.json";
import versioningManifest from "@vexel/plugin-versioning/manifest.json";

export type BuiltinPluginEntry =
  | VexelPlugin
  | (() => Promise<VexelPlugin | { default: VexelPlugin }>);

export const BUILTIN_MANIFESTS: PluginManifest[] = [
  workspaceLocalManifest as PluginManifest,
  viewerImageDiffManifest as PluginManifest,
  workspaceNasManifest as PluginManifest,
  versioningManifest as PluginManifest,
];

export const BUILTIN_PLUGINS: Record<string, BuiltinPluginEntry> = {
  "vexel.workspace.local": workspaceLocalPlugin,
  "vexel.workspace.nas": workspaceNasPlugin,
  "vexel.versioning": versioningPlugin,
  "vexel.viewer.image-diff": viewerImageDiffPlugin,
};
