import type { PluginManifest, VexelPlugin } from "@vexel/sdk";
import workspaceLocalPlugin from "@vexel/plugin-workspace-local";
import workspaceNasPlugin from "@vexel/plugin-workspace-nas";
import versioningPlugin from "@vexel/plugin-versioning";
import viewerImageDiffPlugin from "@vexel/plugin-viewer-image-diff";
import toolsCanvasPlugin from "@vexel/plugin-tools-canvas";
import workflowReviewPlugin from "@vexel/plugin-workflow-review";
import workflowAgentPlugin from "@vexel/plugin-workflow-agent";

import workspaceLocalManifest from "@vexel/plugin-workspace-local/manifest.json";
import viewerImageDiffManifest from "@vexel/plugin-viewer-image-diff/manifest.json";
import viewerSpineManifest from "@vexel/plugin-viewer-spine/manifest.json";
import viewerRichFormatsManifest from "@vexel/plugin-viewer-rich-formats/manifest.json";
import toolsCanvasManifest from "@vexel/plugin-tools-canvas/manifest.json";
import workspaceNasManifest from "@vexel/plugin-workspace-nas/manifest.json";
import versioningManifest from "@vexel/plugin-versioning/manifest.json";
import workflowReviewManifest from "@vexel/plugin-workflow-review/manifest.json";
import workflowAgentManifest from "@vexel/plugin-workflow-agent/manifest.json";
import toolsDiagnosticsManifest from "@vexel/plugin-tools-diagnostics/manifest.json";

export type BuiltinPluginEntry =
  | VexelPlugin
  | (() => Promise<VexelPlugin | { default: VexelPlugin }>);

export const BUILTIN_MANIFESTS: PluginManifest[] = [
  workspaceLocalManifest as PluginManifest,
  viewerImageDiffManifest as PluginManifest,
  viewerSpineManifest as PluginManifest,
  viewerRichFormatsManifest as PluginManifest,
  toolsCanvasManifest as PluginManifest,
  workspaceNasManifest as PluginManifest,
  versioningManifest as PluginManifest,
  workflowReviewManifest as PluginManifest,
  workflowAgentManifest as PluginManifest,
  toolsDiagnosticsManifest as PluginManifest,
];

export const BUILTIN_PLUGINS: Record<string, BuiltinPluginEntry> = {
  "vexel.workspace.local": workspaceLocalPlugin,
  "vexel.workspace.nas": workspaceNasPlugin,
  "vexel.versioning": versioningPlugin,
  "vexel.viewer.image-diff": viewerImageDiffPlugin,
  // Specialized built-in plugins use dynamic import() + lazy activationEvents
  "vexel.viewer.spine": () => import("@vexel/plugin-viewer-spine"),
  "vexel.viewer.rich-formats": () => import("@vexel/plugin-viewer-rich-formats"),
  "vexel.tools.canvas": toolsCanvasPlugin,
  "vexel.workflow.review": workflowReviewPlugin,
  "vexel.workflow.agent": workflowAgentPlugin,
  "vexel.tools.diagnostics": () => import("@vexel/plugin-tools-diagnostics"),
};
