import type { ComponentType, ReactNode } from "react";

export const VEXEL_PLUGIN_API_VERSION = "1.0" as const;

export type PluginTier = "built_in" | "external_esm" | "external_bridge";

export type Capability =
  | "assets:read"
  | "fs:workspace-read"
  | "fs:workspace-write"
  | "storage:plugin-kv"
  | "image:primitives"
  | "clipboard:write"
  | "http:fetch"
  | "process:sidecar"
  | "ui:toast";

export type AssetLocator =
  | { kind: "disk"; absPath: string }
  | { kind: "cas"; vaultId: string; sha256: string }
  | { kind: "virtual"; pluginId: string; uri: string };

export interface AssetRef {
  workspaceId: string;
  relPath: string;
  revisionId?: string | null;
  contentHash?: string | null;
  locator: AssetLocator;
}

export type AssetKind =
  | "image"
  | "psd"
  | "spine"
  | "font"
  | "audio"
  | "video"
  | "text"
  | "model3d"
  | "other";

export interface AssetEntry {
  assetRef: AssetRef;
  kind: AssetKind;
  mimeType: string;
  sizeBytes: number;
  modifiedMs: number;
  width?: number | null;
  height?: number | null;
  metadataOnly: boolean;
  extra?: Record<string, unknown>;
}

export interface WorkspaceConfig {
  id: string;
  name: string;
  sourceKind: string;
  versionProvider?: string | null;
  settings: Record<string, unknown>;
}

export interface FrontendEntry {
  entry: string;
  style?: string;
}

export interface BackendRpcSpec {
  protocol: "jsonrpc-stdio" | "mcp-stdio" | "mcp-http";
  entry: Record<string, string>;
  idleTimeoutSec?: number;
  provides: string[];
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  tier: PluginTier;
  author?: string;
  description?: string;
  frontend?: FrontendEntry | null;
  backend?: BackendRpcSpec | null;
  activationEvents?: string[];
  capabilities: Capability[];
  contributes?: {
    activityRail?: { id: string; title: string; icon?: string; order?: number }[];
    workspaceSources?: { kind: string; title: string; supportsSnapshot?: boolean }[];
    versionProviders?: { id: string; title: string }[];
    assetViewers?: { id: string; title: string; extensions: string[]; priority?: number }[];
    canvasTools?: { id: string; title: string; shortcut?: string }[];
    inspectorPanels?: { id: string; title: string; when?: string; order?: number }[];
    commands?: { id: string; title: string; shortcut?: string }[];
  };
}

export interface Disposable {
  dispose(): void;
}

export interface ViewerProps {
  asset: AssetEntry;
  compareAsset?: AssetEntry | null;
  streamUrl: (kind: "thumb" | "preview" | "raw", ref: AssetRef) => string;
}

export interface InspectorPanelProps {
  workspace: WorkspaceConfig | null;
  asset: AssetEntry | null;
}

export interface CanvasToolRegistration {
  id: string;
  title: string;
  shortcut?: string;
  icon?: ReactNode;
  Overlay?: ComponentType<{ asset: AssetEntry; zoom: number }>;
  onToggle?: (active: boolean) => void;
}

export interface ActivityRailRegistration {
  id: string;
  title: string;
  icon: ReactNode;
  order?: number;
  badge?: () => number | string | null;
  renderView: ComponentType<{ workspace: WorkspaceConfig | null }>;
}

export interface ViewerRegistration {
  id: string;
  title: string;
  extensions: string[];
  priority?: number;
  Component: ComponentType<ViewerProps>;
}

export interface InspectorPanelRegistration {
  id: string;
  title: string;
  order?: number;
  when?: (asset: AssetEntry | null, workspace: WorkspaceConfig | null) => boolean;
  Component: ComponentType<InspectorPanelProps>;
}

export interface CommandRegistration {
  id: string;
  title: string;
  category?: string;
  shortcut?: string;
  run: () => void | Promise<void>;
}

export interface HostServices {
  /** Dispatches a capability-checked backend call via Rust CapabilityGatekeeper. */
  call<T = unknown>(namespace: string, action: string, payload?: unknown): Promise<T>;
  toast(kind: "info" | "success" | "error", message: string): void;
  assetUrl(kind: "thumb" | "preview" | "raw", ref: AssetRef): string;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly host: HostServices;
  readonly subscriptions: Disposable[];

  registerActivityRail(item: ActivityRailRegistration): Disposable;
  registerViewer(viewer: ViewerRegistration): Disposable;
  registerCanvasTool(tool: CanvasToolRegistration): Disposable;
  registerInspectorPanel(panel: InspectorPanelRegistration): Disposable;
  registerCommand(cmd: CommandRegistration): Disposable;
}

export interface VexelPlugin {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
