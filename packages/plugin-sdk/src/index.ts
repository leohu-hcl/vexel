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
    activityRail?: {
      id: string;
      title: string;
      shortLabel?: string;
      hiddenInRail?: boolean;
      icon?: string;
      order?: number;
    }[];
    workspaceSources?: { kind: string; title: string; supportsSnapshot?: boolean }[];
    versionProviders?: { id: string; title: string }[];
    assetViewers?: { id: string; title: string; extensions: string[]; priority?: number }[];
    canvasTools?: { id: string; title: string; shortcut?: string }[];
    inspectorPanels?: { id: string; title: string; when?: string; order?: number }[];
    commands?: { id: string; title: string; shortcut?: string }[];
    settingsSections?: { id: string; title: string; scope: SettingsSectionScope; order?: number }[];
    workspaceActions?: { id: string; title: string; order?: number }[];
    toolbarActions?: { id: string; scope: WorkspaceToolbarScope; order?: number }[];
    assetActions?: { id: string; title: string; order?: number }[];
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
  /** Visual accent tone for the HUD toggle button and artboard badge. Defaults to "default". */
  tone?: "default" | "guide";
  /** Set true if this tool handles Left/Right arrow keys while active so the stage skips asset stepping. */
  capturesArrowKeys?: boolean;
  when?: (asset: AssetEntry) => boolean;
  Overlay?: ComponentType<CanvasToolOverlayProps>;
  onToggle?: (active: boolean) => void;
}

export interface ActivityRailRegistration {
  id: string;
  title: string;
  /** Compact 2-4 char label shown under the icon in the left navigation rail. */
  shortLabel?: string;
  /** Keep view reachable via commands/focusView without pinning a button in the permanent left rail. */
  hiddenInRail?: boolean;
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

export interface CasStorageHealth {
  referencedBlobs: number;
  referencedBytes: number;
  snapshotBlobs: number;
  snapshotBytes: number;
  diskFiles: number;
  diskBytes: number;
  orphanFiles: number;
  orphanBytes: number;
  missingBlobs: number;
  largeCacheFiles: number;
  largeCacheBytes: number;
}

export interface CasVerifyReport {
  fullHash: boolean;
  checkedBlobs: number;
  okBlobs: number;
  missingBlobs: string[];
  corruptedBlobs: string[];
  orphanFiles: number;
  orphanBytes: number;
  durationMs: number;
}

export interface CasGcReport {
  removedFiles: number;
  reclaimedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
  durationMs: number;
}

export interface StorageInfo {
  currentDataDir: string;
  configuredDataDir?: string | null;
  defaultDataDir: string;
  envOverride?: string | null;
  restartRequired: boolean;
  casHealth: CasStorageHealth;
  mediaCacheFiles: number;
  mediaCacheBytes: number;
  dbBytes: number;
  totalDataBytes: number;
}

export type SettingsSectionScope = "storage" | "general";

export interface SettingsSectionProps {
  scope: SettingsSectionScope;
  storageInfo: StorageInfo | null;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  refreshStorageInfo: () => Promise<void>;
}

export interface SettingsSectionRegistration {
  id: string;
  title: string;
  scope: SettingsSectionScope;
  order?: number;
  /** Optional host domain tags claimed by this section (e.g. ["cas-snapshots"]). */
  handles?: string[];
  when?: (storageInfo: StorageInfo | null) => boolean;
  Component: ComponentType<SettingsSectionProps>;
}

export interface WorkspaceActionRegistration {
  id: string;
  title: string;
  icon?: ReactNode;
  order?: number;
  /** Mark true to surface as a quick primary action in the workspace switcher header. */
  primary?: boolean;
  when?: () => boolean;
  run: () => void | Promise<void>;
}

export type WorkspaceToolbarScope = "gallery";

export interface WorkspaceToolbarActionProps {
  workspace: WorkspaceConfig;
  refreshWorkspace: () => Promise<void>;
}

export interface WorkspaceToolbarActionRegistration {
  id: string;
  scope: WorkspaceToolbarScope;
  order?: number;
  when?: (workspace: WorkspaceConfig) => boolean;
  Component: ComponentType<WorkspaceToolbarActionProps>;
}

export interface AssetActionContext {
  workspace: WorkspaceConfig | null;
  asset: AssetEntry;
  updateAsset: (updated: AssetEntry) => void;
}

export interface AssetActionRegistration {
  id: string;
  label: string | ((ctx: AssetActionContext) => string);
  icon?: ReactNode;
  order?: number;
  danger?: boolean;
  when?: (asset: AssetEntry, workspace: WorkspaceConfig | null) => boolean;
  run: (ctx: AssetActionContext) => void | Promise<void>;
}

export type ContextMenuEntry =
  | { type: "header"; label: string }
  | { type: "separator" }
  | {
      type?: "item";
      label: string;
      shortcut?: string;
      icon?: ReactNode;
      danger?: boolean;
      disabled?: boolean;
      onClick: () => void;
    };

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
  /** Virtual ephemeral PNG asset reference streamed via `ctx.host.assetUrl("raw", diffAsset)`. */
  diffAsset: AssetRef;
}

export interface ScopedDirEntry {
  name: string;
  relPath: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedMs: number;
}

export type LargeCacheState = "cached" | "stale" | "uncached";

export interface LargeCacheProgressEvent {
  transferId: string;
  workspaceId: string;
  relPath: string;
  copiedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  phase: "copying" | "finalizing" | "done" | "up_to_date" | "error" | string;
}

export interface LargeFileCacheResult {
  status: "downloaded" | "updated" | "up_to_date" | string;
  entry: AssetEntry;
  oldShaRemoved: boolean;
  freedBytes: number;
  durationMs: number;
}

export interface LargeCacheEvictReport {
  evictedEntries: number;
  removedBlobs: number;
  reclaimedBytes: number;
}

export interface StagePreviewOverride {
  workspaceId: string;
  relPath: string;
  revisionId?: string | null;
  url: string;
  label?: string;
}

export interface PsdLayerInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  visible: boolean;
  selfVisible?: boolean;
  opacity: number;
  blendMode?: string;
  groupPath?: string[];
  clippingMask?: boolean;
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
  layersParsed?: boolean;
  canToggleLayers?: boolean;
  layersTruncated?: boolean;
}

export interface PsdRenderLayersResult {
  width: number;
  height: number;
  renderedLayerCount: number;
  durationMs: number;
  /** Virtual ephemeral PNG asset reference streamed via `ctx.host.assetUrl("raw", renderedAsset)`. */
  renderedAsset: AssetRef;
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

// ===================== M5 Review Gate, Lint, Sync & Webhook =====================

export type ReviewStatus = "pending" | "approved" | "rejected" | "synced" | "ignored";

export interface ReviewQueueItem {
  relPath: string;
  prevRelPath?: string | null;
  change: string;
  contentHash: string;
  asset: AssetEntry;
  oldAsset?: AssetEntry | null;
  status: ReviewStatus;
  humanNote: string;
  consumerNote: string;
  actor: string;
  updatedMs: number;
}

export interface ReviewListStats {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  synced: number;
  ignored: number;
}

export interface ReviewListResult {
  workspaceId: string;
  scope: string;
  stats: ReviewListStats;
  items: ReviewQueueItem[];
}

export interface ReviewRecordView {
  workspaceId: string;
  relPath: string;
  contentHash: string;
  status: ReviewStatus;
  humanNote: string;
  consumerNote: string;
  actor: string;
  updatedMs: number;
}

export type LintSeverity = "error" | "warning" | "info";

export interface LintRules {
  maxFileSizeKb: number;
  requireEvenDimensions: boolean;
  requireMultipleOf4: boolean;
  maxResolution: number;
  maxTransparentMarginPct: number;
  forbidNonAsciiFilename: boolean;
  forbidSpacesOrSpecialChars: boolean;
  skipLintGlobs: string[];
  alignExemptGlobs: string[];
}

export interface LintIssue {
  relPath: string;
  ruleCode: string;
  severity: LintSeverity;
  message: string;
  detail: string;
}

export interface FormatBucket {
  ext: string;
  count: number;
  totalBytes: number;
}

export interface HeavyAssetItem {
  relPath: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  ext: string;
}

export interface DuplicateGroup {
  contentHash: string;
  sizeBytes: number;
  wastedBytes: number;
  paths: string[];
}

export interface AssetGovernanceSummary {
  totalFiles: number;
  totalBytes: number;
  checkedFiles: number;
  skippedFiles: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  healthScore: number;
  duplicateGroupCount: number;
  duplicateWastedBytes: number;
  formatBreakdown: FormatBucket[];
  largestFiles: HeavyAssetItem[];
  duplicateGroups: DuplicateGroup[];
}

export interface LintGovernanceReport {
  workspaceId: string;
  rules: LintRules;
  summary: AssetGovernanceSummary;
  issues: LintIssue[];
}

export interface PathMappingRule {
  sourcePrefix: string;
  targetPrefix: string;
}

export interface ExportSyncConfig {
  targetRoot: string;
  mappings: PathMappingRule[];
  flat: boolean;
  trimTransparent: boolean;
  alignMultipleOf4: boolean;
  writeUnityMeta: boolean;
  backupBeforeOverwrite: boolean;
  autoMarkSynced: boolean;
}

export interface SyncPreviewItem {
  relPath: string;
  targetRelPath: string;
  targetAbsPath: string;
  targetExists: boolean;
  willProcessPng: boolean;
  hasUnityMeta: boolean;
  nineSlice?: [number, number, number, number] | null;
}

export interface SyncPreviewResult {
  workspaceId: string;
  targetRoot: string;
  totalItems: number;
  overwriteCount: number;
  newCount: number;
  metaPatchCount: number;
  items: SyncPreviewItem[];
}

export interface SyncItemOutcome {
  relPath: string;
  targetAbsPath: string;
  status: string;
  unityMetaUpdated: boolean;
  trimmedOrPadded: boolean;
  error?: string | null;
}

export interface SyncExecutionResult {
  workspaceId: string;
  targetRoot: string;
  exportedCount: number;
  overwrittenCount: number;
  skippedIdenticalCount: number;
  failedCount: number;
  unityMetaUpdatedCount: number;
  backupDir?: string | null;
  markedSyncedPaths: string[];
  items: SyncItemOutcome[];
}

export interface SyncHistoryEntry {
  id: string;
  workspaceId: string;
  targetRoot: string;
  exportedCount: number;
  overwrittenCount: number;
  skippedIdenticalCount: number;
  failedCount: number;
  unityMetaUpdatedCount: number;
  backupDir?: string | null;
  createdMs: number;
}

export type WebhookKind = "feishu" | "we_com" | "ding_talk" | "generic";

export interface WebhookConfig {
  enabled: boolean;
  kind: WebhookKind;
  url: string;
}

export interface WebhookSendResult {
  ok: boolean;
  statusCode: number;
  responseBody: string;
  error?: string | null;
}

export interface WorkspaceReviewConfig {
  lintRules: LintRules;
  exportSync: ExportSyncConfig;
  webhook: WebhookConfig;
}

export interface ReportGenerateResult {
  format: string;
  title: string;
  itemCount: number;
  savedPath?: string | null;
  content: string;
}

// ===================== M5 AI Agent Multi-CLI =====================

export type AgentToolKind = "agy" | "codex" | "claude" | "omp" | "pi";
export type AgentVerdict = "approve" | "needs_review" | "reject";
export type AgentRiskLevel = "low" | "medium" | "high";

export interface AgentProfileConfig {
  executablePath: string;
  model: string;
  reasoningEffort: string;
  extraArgs: string;
}

export interface AgentGlobalConfig {
  activeTool: AgentToolKind;
  timeoutSecs: number;
  writebackMode: "advisory" | "mark_rejected" | "auto_approve_low_risk" | string;
  customPrompt: string;
  profiles: Record<string, AgentProfileConfig>;
}

export interface AgentToolStatus {
  tool: AgentToolKind;
  displayName: string;
  installed: boolean;
  resolvedPath?: string | null;
  supportsWorkspaceMode: boolean;
}

export interface AgentModelOption {
  id: string;
  label: string;
  reasoningLevels: string[];
  defaultReasoningLevel?: string | null;
}

export interface AgentTestResult {
  ok: boolean;
  tool: string;
  model: string;
  durationMs: number;
  output: string;
  error?: string | null;
}

export interface AgentStreamEvent {
  runId: string;
  kind: string;
  text: string;
  toolName?: string | null;
  tokens?: number | null;
  timestampMs: number;
}

export interface AgentItemReviewRecord {
  id: string;
  workspaceId: string;
  relPath: string;
  contentHash: string;
  tool: string;
  model: string;
  verdict: AgentVerdict;
  risk: AgentRiskLevel;
  summary: string;
  findings: string[];
  suggestedNote: string;
  rawOutput: string;
  trace: string;
  durationMs: number;
  createdMs: number;
}

export interface DirectoryReviewIssue {
  relPath: string;
  severity: string;
  category: string;
  message: string;
  suggestion: string;
}

export interface DirectoryItemVerdict {
  relPath: string;
  verdict: AgentVerdict;
  summary: string;
}

export interface AgentDirectoryReviewRecord {
  id: string;
  workspaceId: string;
  dirPrefix: string;
  assetCount: number;
  tool: string;
  model: string;
  verdict: AgentVerdict;
  risk: AgentRiskLevel;
  summary: string;
  issues: DirectoryReviewIssue[];
  itemVerdicts: DirectoryItemVerdict[];
  rawOutput: string;
  trace: string;
  durationMs: number;
  createdMs: number;
}

export interface RegisteredViewer {
  pluginId: string;
  viewer: ViewerRegistration;
}

export interface RegisteredCanvasTool {
  pluginId: string;
  tool: CanvasToolRegistration;
}

export interface RegisteredViewInfo {
  pluginId: string;
  id: string;
  title: string;
  shortLabel?: string;
}

export interface RegisteredWorkspaceAction {
  pluginId: string;
  action: WorkspaceActionRegistration;
}

export interface RegisteredToolbarAction {
  pluginId: string;
  action: WorkspaceToolbarActionRegistration;
}

export interface RegisteredAssetAction {
  pluginId: string;
  action: AssetActionRegistration;
}

export interface ContributionServices {
  hasView(viewId: string): boolean;
  listViews(): RegisteredViewInfo[];
  listViewers(): RegisteredViewer[];
  matchViewers(asset: AssetEntry): RegisteredViewer[];
  listCanvasTools(): RegisteredCanvasTool[];
  listWorkspaceActions(): RegisteredWorkspaceAction[];
  listToolbarActions(scope: WorkspaceToolbarScope): RegisteredToolbarAction[];
  listAssetActions(): RegisteredAssetAction[];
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
  rename(id: string, name: string): Promise<WorkspaceConfig>;
  subscribe(listener: () => void): Disposable;
}

export interface SelectionServices {
  getAsset(): AssetEntry | null;
  setAsset(asset: AssetEntry | null): void;
  getCompare(): ComparePair | null;
  setCompare(pair: ComparePair | null): void;
  openInspect(asset: AssetEntry, list?: AssetEntry[]): void;
  openCompare(pair: ComparePair): void;
  getInspectList(): AssetEntry[];
  stepInspect(delta: -1 | 1): boolean;
  getPreviewOverride(): StagePreviewOverride | null;
  setPreviewOverride(override: StagePreviewOverride | null): void;
  subscribe(listener: () => void): Disposable;
}

export interface HostServices {
  /** Dispatches a capability-checked backend call via Rust CapabilityGatekeeper. */
  call<T = unknown>(namespace: string, action: string, payload?: unknown): Promise<T>;
  toast(kind: "info" | "success" | "error", message: string): void;
  assetUrl(kind: "thumb" | "preview" | "raw", ref: AssetRef): string;
  pickFolder(title?: string): Promise<string | null>;
  pickFiles(title?: string, multiple?: boolean): Promise<string[]>;
  saveFile(title?: string, defaultPath?: string): Promise<string | null>;
  onEvent<T = unknown>(eventName: string, listener: (payload: T) => void): Disposable;
  focusView(viewId: string): void;
  goBack(): void;
  getPreviousViewId(): string | null;
  showContextMenu(x: number, y: number, entries: ContextMenuEntry[]): void;
  /** Returns true if a host modal, dialog, or context menu overlay is currently open. */
  isOverlayOpen(): boolean;
  /** Requests the host to disable a plugin (permitted for built-in slot hosts or self-disable). */
  disablePlugin(pluginId: string): Promise<void>;
  openStorageSettings(): void;
  getStorageDir(): Promise<string | null>;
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
  registerSettingsSection(section: SettingsSectionRegistration): Disposable;
  registerWorkspaceAction(action: WorkspaceActionRegistration): Disposable;
  registerToolbarAction(action: WorkspaceToolbarActionRegistration): Disposable;
  registerAssetAction(action: AssetActionRegistration): Disposable;
}

export interface VexelPlugin {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
