import type { ComponentType, ReactNode } from "react";

export const VEXEL_PLUGIN_API_VERSION = "1.0" as const;

export type LocaleCode = string;
export type LocalePreference = "system" | LocaleCode;
export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type MessageCatalog = Record<string, unknown>;
/** Accepts either a static string (v1.0 legacy compatible) or a lazy evaluator for hot locale switching. */
export type LocalizedText = string | (() => string);

export interface SupportedLocaleInfo {
  code: LocaleCode;
  nativeName: string;
}

export interface PluginLocalesSpec {
  default?: LocaleCode;
  supported?: LocaleCode[];
  dir?: string;
}

export type ManifestL10nMap = Record<LocaleCode, Record<string, string>>;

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
  locales?: PluginLocalesSpec | null;
  manifestL10n?: ManifestL10nMap;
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
    dockPanels?: {
      id: string;
      title: string;
      category?: DockPanelCategory;
      order?: number;
    }[];
    menus?: {
      id: string;
      menu: TopMenuSlot;
      label: string;
      group?: string;
      shortcut?: string;
      order?: number;
    }[];
    contextMenus?: {
      id: string;
      scope: ContextMenuScope;
      label: string;
      group?: string;
      order?: number;
    }[];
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
  /** Unique dock panel id when hosted as an independent dockable tab. */
  panelId?: string;
  /** True when this dock panel currently holds workbench focus. */
  isFocused?: boolean;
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
  title: LocalizedText;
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

export type ViewRole =
  | "gallery"
  | "stage"
  | "timeline"
  | "review"
  | "agent"
  | "source-manager"
  | (string & {});

export type DockPanelCategory = "workspace" | "inspector" | "tool";

export type DockLocation = "center" | "right" | "left" | "bottom" | "floating";

export interface DockPanelHints {
  /** Preferred dock area when opening this panel for the first time. */
  defaultLocation?: DockLocation;
  /** Whether the panel opens automatically in the default workbench preset. */
  defaultOpen?: boolean;
  /** Minimum pixel width enforced when resizing this panel. */
  minWidth?: number;
  /** Minimum pixel height enforced when resizing this panel. */
  minHeight?: number;
  /** Preferred initial width in px when docked as a left/right split. */
  preferredWidth?: number;
  /** Preferred initial height in px when docked as a top/bottom split. */
  preferredHeight?: number;
}

export interface DockPanelProps {
  workspace: WorkspaceConfig | null;
  asset: AssetEntry | null;
  panelId: string;
  isFocused: boolean;
}

export interface DockPanelRegistration {
  id: string;
  title: LocalizedText;
  icon?: ReactNode;
  category?: DockPanelCategory;
  roles?: ViewRole[];
  handlesIntents?: string[];
  order?: number;
  dock?: DockPanelHints;
  /** Optional context predicate; when false, the docked tab stays intact with a context empty hint. */
  when?: (asset: AssetEntry | null, workspace: WorkspaceConfig | null) => boolean;
  /** Optional custom hint displayed when `when` evaluates to false. */
  emptyHint?: LocalizedText;
  render: ComponentType<DockPanelProps>;
}

export type TopMenuSlot = "file" | "view" | "window" | "layout" | "plugins" | "help";

export interface MenuItemRegistration {
  id: string;
  /** Target top-level menu bar slot (host owns top-level menu structure). */
  menu: TopMenuSlot;
  label: LocalizedText;
  icon?: ReactNode;
  shortcut?: string;
  /** Logical section group inside the menu; host inserts separators between groups. */
  group?: string;
  order?: number;
  danger?: boolean;
  checked?: () => boolean;
  disabled?: () => boolean;
  when?: () => boolean;
  run: () => void | Promise<void>;
}

export type ContextMenuScope =
  | "panel.tab"
  | "dock.empty"
  | "asset.item"
  | "stage.canvas"
  | "folder.node"
  | "revision.item"
  | (string & {});

export interface ContextMenuItemRegistration<TTarget = unknown> {
  id: string;
  scope: ContextMenuScope;
  label: LocalizedText | ((target: TTarget) => string);
  icon?: ReactNode;
  shortcut?: string;
  /** Logical section group (e.g. "primary", "compare", "tools", "clipboard", "danger"). */
  group?: string;
  order?: number;
  danger?: boolean;
  checked?: (target: TTarget) => boolean;
  disabled?: (target: TTarget) => boolean;
  when?: (target: TTarget) => boolean;
  run: (target: TTarget) => void | Promise<void>;
}

export interface ActivityRailRegistration {
  id: string;
  title: LocalizedText;
  /** Compact 2-4 char label (retained for backward compatibility). */
  shortLabel?: LocalizedText;
  /** Keep view reachable via commands/focusView/Window menu without opening in default layout. */
  hiddenInRail?: boolean;
  /** Semantic roles satisfied by this view (e.g. "stage", "gallery", "timeline"). */
  roles?: ViewRole[];
  /** Semantic intents that resolve to focusing this view (e.g. "asset.openStage"). */
  handlesIntents?: string[];
  icon: ReactNode;
  order?: number;
  /** Optional dock layout hints for the unified panel workbench. */
  dock?: DockPanelHints;
  badge?: () => number | string | null;
  renderView: ComponentType<{
    workspace: WorkspaceConfig | null;
    panelId?: string;
    isFocused?: boolean;
  }>;
}

export interface ViewerRegistration {
  id: string;
  title: LocalizedText;
  extensions: string[];
  priority?: number;
  Component: ComponentType<ViewerProps>;
}

export interface InspectorPanelRegistration {
  id: string;
  title: LocalizedText;
  icon?: ReactNode;
  order?: number;
  dock?: DockPanelHints;
  when?: (asset: AssetEntry | null, workspace: WorkspaceConfig | null) => boolean;
  emptyHint?: LocalizedText;
  Component: ComponentType<InspectorPanelProps>;
}

export interface CommandRegistration {
  id: string;
  title: LocalizedText;
  category?: LocalizedText;
  shortcut?: string;
  run: () => void | Promise<void>;
}

export interface StorageMetricCard {
  id: string;
  label: string;
  bytes: number;
  subtitle: string;
  actionId?: string | null;
  actionLabel?: string | null;
  actionDisabled?: boolean;
}

export interface StorageContributorAction {
  id: string;
  label: string;
  danger?: boolean;
  confirmTitle?: string | null;
  confirmDescription?: string | null;
}

export interface StorageContributorReport {
  id: string;
  pluginId: string;
  label: string;
  diskBytes: number;
  dbBytes: number;
  hasResidualData: boolean;
  residualBytes: number;
  residualSummary: string;
  residualDetail: string;
  metrics: StorageMetricCard[];
  residualActions: StorageContributorAction[];
  details?: unknown;
}

export interface StorageInfo {
  currentDataDir: string;
  configuredDataDir?: string | null;
  defaultDataDir: string;
  envOverride?: string | null;
  restartRequired: boolean;
  mediaCacheFiles: number;
  mediaCacheBytes: number;
  dbBytes: number;
  totalDataBytes: number;
  contributors: StorageContributorReport[];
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
  title: LocalizedText;
  scope: SettingsSectionScope;
  order?: number;
  /** Optional host domain tags claimed by this section (e.g. ["cas-snapshots"]). */
  handles?: string[];
  when?: (storageInfo: StorageInfo | null) => boolean;
  Component: ComponentType<SettingsSectionProps>;
}

export interface WorkspaceActionRegistration {
  id: string;
  title: LocalizedText;
  icon?: ReactNode;
  order?: number;
  /** Mark true to surface as a quick primary action in the workspace switcher header. */
  primary?: boolean;
  when?: () => boolean;
  run: () => void | Promise<void>;
}

export interface WorkspaceSourceMetaRegistration {
  kind: string;
  title?: LocalizedText;
  icon: ReactNode;
  /** Optional behavior triggered when the user selects a workspace of this sourceKind in the switcher. */
  onSelect?: (workspace: WorkspaceConfig) => void;
}

export interface WorkspaceBadgeRegistration {
  id: string;
  label: LocalizedText;
  tone?: "accent" | "ok" | "studio" | "muted";
  order?: number;
  when: (workspace: WorkspaceConfig) => boolean;
}

export type IntentHandler<TPayload = unknown, TResult = unknown> = (
  payload?: TPayload,
) => TResult | Promise<TResult>;

export interface IntentRequestResult<TResult = unknown> {
  handled: boolean;
  result?: TResult;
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
      checked?: boolean;
      submenu?: ContextMenuEntry[];
      group?: string;
      order?: number;
      onClick?: () => void;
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

export interface ScopedDirEntry {
  name: string;
  relPath: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedMs: number;
}

export interface StagePreviewOverride {
  workspaceId: string;
  relPath: string;
  revisionId?: string | null;
  url: string;
  label?: string;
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
  roles?: ViewRole[];
  handlesIntents?: string[];
}

export interface RegisteredWorkspaceSourceMeta {
  pluginId: string;
  source: WorkspaceSourceMetaRegistration;
}

export interface RegisteredWorkspaceBadge {
  pluginId: string;
  badge: WorkspaceBadgeRegistration;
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

export interface RegisteredDockPanel {
  pluginId: string;
  panel: DockPanelRegistration;
}

export interface RegisteredMenuItem {
  pluginId: string;
  item: MenuItemRegistration;
}

export interface RegisteredContextMenuItem {
  pluginId: string;
  item: ContextMenuItemRegistration;
}

export interface DockOpenOptions {
  location?: DockLocation;
  activate?: boolean;
}

export interface HostLayoutServices {
  getActivePanelId(): string | null;
  isPanelFocused(panelId: string): boolean;
  isPanelOpen(panelId: string): boolean;
  listOpenPanelIds(): string[];
  openPanel(panelId: string, opts?: DockOpenOptions): void;
  closePanel(panelId: string): void;
  focusPanel(panelId: string): void;
  subscribe(listener: () => void): Disposable;
}

export interface ContributionServices {
  hasView(viewId: string): boolean;
  hasRole(role: ViewRole): boolean;
  findViewByRole(role: ViewRole): RegisteredViewInfo | null;
  listViews(): RegisteredViewInfo[];
  listDockPanels(): RegisteredDockPanel[];
  listViewers(): RegisteredViewer[];
  matchViewers(asset: AssetEntry): RegisteredViewer[];
  listCanvasTools(): RegisteredCanvasTool[];
  listWorkspaceActions(): RegisteredWorkspaceAction[];
  listWorkspaceSources(): RegisteredWorkspaceSourceMeta[];
  listWorkspaceBadges(): RegisteredWorkspaceBadge[];
  listToolbarActions(scope: WorkspaceToolbarScope): RegisteredToolbarAction[];
  listAssetActions(): RegisteredAssetAction[];
  listMenuItems(menu?: TopMenuSlot): RegisteredMenuItem[];
  listContextMenuItems(scope?: ContextMenuScope): RegisteredContextMenuItem[];
  getActiveCanvasToolId(): string | null;
  setActiveCanvasToolId(toolId: string | null): void;
  subscribe(listener: () => void): Disposable;
}

export interface HostEventBus {
  emit<T = unknown>(topic: string, payload: T): void;
  on<T = unknown>(topic: string, listener: (payload: T) => void): Disposable;
}

export interface HostIntentRouter {
  canHandle(intent: string): boolean;
  invoke(intent: string, payload?: unknown): Promise<boolean>;
  /**
   * Invokes an intent and returns the handler's resolved value (if handled by an
   * explicit `registerIntent` handler) or `{ handled: true }` for view/panel intents.
   */
  request<TResult = unknown>(
    intent: string,
    payload?: unknown,
  ): Promise<IntentRequestResult<TResult>>;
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

export interface HostLocaleServices {
  get(): LocaleCode;
  getPreference(): LocalePreference;
  listSupported(): SupportedLocaleInfo[];
  subscribe(listener: (locale: LocaleCode) => void): Disposable;
  formatDate(input: Date | number | string, options?: Intl.DateTimeFormatOptions): string;
  formatNumber(value: number, options?: Intl.NumberFormatOptions): string;
  compareText(a: string, b: string): number;
}

export interface PluginTranslationHookResult {
  locale: LocaleCode;
  t: (key: string, params?: TranslationParams, fallback?: string) => string;
  formatDate: HostLocaleServices["formatDate"];
  formatNumber: HostLocaleServices["formatNumber"];
  compareText: HostLocaleServices["compareText"];
}

export interface PluginI18n {
  readonly locale: LocaleCode;
  t(key: string, params?: TranslationParams, fallback?: string): string;
  /** Returns a lazy evaluator `() => t(...)` for hot-switching registered extension titles. */
  bind(key: string, params?: TranslationParams, fallback?: string): () => string;
  /** Registers inline message bundles scoped to this plugin (auto-disposed on deactivation). */
  registerMessages(bundles: Record<LocaleCode, MessageCatalog>, defaultLocale?: LocaleCode): Disposable;
  /** React hook backed by useSyncExternalStore that re-renders when host locale or catalogs change. */
  useTranslation(): PluginTranslationHookResult;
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
  /** Displays a context menu for a named scope, merging local entries with plugin-contributed items. */
  showScopedContextMenu(
    scope: ContextMenuScope,
    target: unknown,
    x: number,
    y: number,
    localEntries?: ContextMenuEntry[],
  ): void;
  /** Returns true if a host modal, dialog, or context menu overlay is currently open. */
  isOverlayOpen(): boolean;
  /** Requests the host to disable a plugin (permitted for built-in slot hosts or self-disable). */
  disablePlugin(pluginId: string): Promise<void>;
  openStorageSettings(): void;
  openSettings(scope?: SettingsSectionScope): void;
  getStorageDir(): Promise<string | null>;
  readonly locale: HostLocaleServices;
  readonly workspaces: WorkspaceServices;
  readonly selection: SelectionServices;
  readonly contributions: ContributionServices;
  readonly layout: HostLayoutServices;
  readonly events: HostEventBus;
  readonly intents: HostIntentRouter;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly host: HostServices;
  readonly i18n: PluginI18n;
  readonly subscriptions: Disposable[];

  registerActivityRail(item: ActivityRailRegistration): Disposable;
  registerDockPanel(panel: DockPanelRegistration): Disposable;
  registerViewer(viewer: ViewerRegistration): Disposable;
  registerCanvasTool(tool: CanvasToolRegistration): Disposable;
  registerInspectorPanel(panel: InspectorPanelRegistration): Disposable;
  registerCommand(cmd: CommandRegistration): Disposable;
  registerSettingsSection(section: SettingsSectionRegistration): Disposable;
  registerWorkspaceAction(action: WorkspaceActionRegistration): Disposable;
  registerWorkspaceSourceMeta(meta: WorkspaceSourceMetaRegistration): Disposable;
  registerWorkspaceBadge(badge: WorkspaceBadgeRegistration): Disposable;
  registerToolbarAction(action: WorkspaceToolbarActionRegistration): Disposable;
  registerAssetAction(action: AssetActionRegistration): Disposable;
  registerMenuItem(item: MenuItemRegistration): Disposable;
  registerContextMenuItem<TTarget = unknown>(
    item: ContextMenuItemRegistration<TTarget>,
  ): Disposable;
  registerIntent<TPayload = unknown, TResult = unknown>(
    intent: string,
    handler: IntentHandler<TPayload, TResult>,
  ): Disposable;
}

export interface VexelPlugin {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
