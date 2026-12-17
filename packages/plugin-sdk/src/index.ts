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

export interface CanvasToolOverlayProps {
  asset: AssetEntry;
  zoom: number;
  active: boolean;
  naturalWidth: number;
  naturalHeight: number;
  imageEl: HTMLImageElement | null;
  streamUrl: (kind: "thumb" | "preview" | "raw", ref: AssetRef) => string;
  onClose?: () => void;
}

export interface CanvasToolRegistration {
  id: string;
  title: string;
  shortcut?: string;
  icon?: ReactNode;
  order?: number;
  layer?: "image" | "stage";
  when?: (asset: AssetEntry) => boolean;
  Overlay?: ComponentType<CanvasToolOverlayProps>;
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

export interface ComparePair {
  left: AssetEntry | null;
  right: AssetEntry | null;
  leftLabel?: string;
  rightLabel?: string;
  title?: string;
}

export interface DiffEntry {
  relPath: string;
  prevRelPath?: string | null;
  change: "added" | "modified" | "deleted" | "renamed";
  oldAsset?: AssetEntry | null;
  newAsset?: AssetEntry | null;
}

export interface LocalScanResult {
  workspaceId: string;
  rootPath: string;
  totalFiles: number;
  totalBytes: number;
  directories: string[];
  entries: AssetEntry[];
}

export interface AdhocDiffSummary {
  workspaceId: string;
  mode: "files" | "folders";
  leftLabel: string;
  rightLabel: string;
  items: DiffEntry[];
}

export interface PixelDiffOutput {
  widthA: number;
  heightA: number;
  widthB: number;
  heightB: number;
  dimensionChanged: boolean;
  totalPixels: number;
  changedPixels: number;
  changedPct: number;
  maxChannelDelta: number;
  diffDataUrl: string;
}

export interface ScopedDirEntry {
  name: string;
  relPath: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedMs: number;
}

export interface PsdLayerInfo {
  name: string;
  width: number;
  height: number;
  visible: boolean;
  opacity: number;
}

export interface PsdInspectResult {
  width: number;
  height: number;
  version: number;
  channels: number;
  depth: number;
  colorMode: string;
  hasAlpha: boolean;
  fileSizeBytes: number;
  layerCount: number;
  layers: PsdLayerInfo[];
  previewSource: "composite" | "embedded_thumb" | "none" | string;
}

export type OcrModelVariant = "mobile" | "server";

export interface OcrModelFileStatus {
  name: string;
  role: string;
  path: string;
  exists: boolean;
  sizeBytes: number;
  expectedBytes: number;
}

export interface OcrStatus {
  variant: OcrModelVariant;
  engineKey: string;
  modelsDir: string;
  ready: boolean;
  files: OcrModelFileStatus[];
  missingFiles: string[];
}

export interface OcrTextLine {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
  pxBox: [number, number, number, number];
}

export interface OcrImageResult {
  sha256: string;
  engineKey: string;
  imageWidth: number;
  imageHeight: number;
  tiled: boolean;
  lines: OcrTextLine[];
  durationMs: number;
  createdAt: number;
}

export interface SnapshotConfig {
  workspaceId: string;
  largeFileThresholdMb: number;
  stabilityWindowSecs: number;
  ignoreGlobs: string[];
  baselineRevId?: string | null;
}

export interface RevisionSummary {
  id: string;
  workspaceId: string;
  seqNo: number;
  label: string;
  note: string;
  triggerKind: string;
  createdMs: number;
  isBaseline: boolean;
  totalFiles: number;
  totalBytes: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
}

export interface SnapshotScanPreview {
  workspaceId: string;
  hasChanges: boolean;
  totalFiles: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  skippedUnstable: number;
  skippedIgnored: number;
  estimatedIngestBytes: number;
  durationMs: number;
  items: DiffEntry[];
}

export interface SnapshotCreateResult {
  created: boolean;
  revision?: RevisionSummary | null;
  skippedUnstable: number;
  skippedIgnored: number;
  newBlobs: number;
  dedupBlobs: number;
  durationMs: number;
}

export interface SnapshotDiffStats {
  total: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  dimensionChanged: number;
}

export interface SnapshotDiffResult {
  workspaceId: string;
  fromRev?: RevisionSummary | null;
  toRev: RevisionSummary;
  stats: SnapshotDiffStats;
  items: DiffEntry[];
}

export interface FileHistoryPoint {
  revisionId: string;
  seqNo: number;
  label: string;
  note: string;
  createdMs: number;
  change: "added" | "modified" | "deleted" | "renamed";
  asset: AssetEntry;
}

export interface SnapshotStats {
  workspaceId: string;
  revisionCount: number;
  baselineRevId?: string | null;
  casBlobCount: number;
  casTotalBytes: number;
}

export type NasTriggerMode = "manual" | "watch_notify" | "auto_ingest";

export interface NasWorkspaceSettings {
  rootPath: string;
  triggerMode: NasTriggerMode;
  pollIntervalMinutes: number;
  stabilityWindowSecs: number;
  largeFileThresholdMb: number;
  ignoreGlobs?: string[];
}

export interface NasHealthResult {
  online: boolean;
  isDir: boolean;
  latencyMs: number;
  normalizedPath: string;
  sampleEntries: number;
  error?: string | null;
}

export interface NasPollResult {
  workspaceId: string;
  workspaceName: string;
  online: boolean;
  triggerMode: NasTriggerMode;
  hasChanges: boolean;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  skippedUnstable: number;
  autoIngestedRevision?: RevisionSummary | null;
  checkedMs: number;
  error?: string | null;
}

export interface RegisteredViewer {
  pluginId: string;
  viewer: ViewerRegistration;
}

export interface RegisteredCanvasTool {
  pluginId: string;
  tool: CanvasToolRegistration;
}

export interface ContributionServices {
  listViewers(): RegisteredViewer[];
  matchViewers(asset: AssetEntry): RegisteredViewer[];
  listCanvasTools(): RegisteredCanvasTool[];
  getActiveCanvasToolId(): string | null;
  setActiveCanvasToolId(toolId: string | null): void;
  subscribe(listener: () => void): Disposable;
}

export interface WorkspaceServices {
  list(): WorkspaceConfig[];
  activeId(): string | null;
  setActive(id: string | null): void;
  refresh(): Promise<WorkspaceConfig[]>;
  remove(id: string): Promise<void>;
  subscribe(listener: () => void): Disposable;
}

export interface SelectionServices {
  getAsset(): AssetEntry | null;
  setAsset(asset: AssetEntry | null): void;
  getCompare(): ComparePair | null;
  setCompare(pair: ComparePair | null): void;
  openInspect(asset: AssetEntry): void;
  openCompare(pair: ComparePair): void;
  subscribe(listener: () => void): Disposable;
}

export interface HostServices {
  /** Dispatches a capability-checked backend call via Rust CapabilityGatekeeper. */
  call<T = unknown>(namespace: string, action: string, payload?: unknown): Promise<T>;
  toast(kind: "info" | "success" | "error", message: string): void;
  assetUrl(kind: "thumb" | "preview" | "raw", ref: AssetRef): string;
  pickFolder(title?: string): Promise<string | null>;
  pickFiles(title?: string, multiple?: boolean): Promise<string[]>;
  focusView(viewId: string): void;
  readonly workspaces: WorkspaceServices;
  readonly selection: SelectionServices;
  readonly contributions: ContributionServices;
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
