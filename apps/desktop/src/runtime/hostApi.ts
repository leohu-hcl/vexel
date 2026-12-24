import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  detectBrowserLocale,
  normalizePreference,
  resolveEffectiveLocale,
  type LocaleCode,
  type LocalePreference,
} from "@vexel/i18n";
import type {
  AssetRef,
  Capability,
  Disposable,
  PluginManifest,
  StorageInfo,
  WorkspaceConfig,
} from "@vexel/sdk";

export type { StorageInfo };

export interface LocaleInfo {
  preference: LocalePreference;
  effectiveLocale: LocaleCode;
  envOverride?: string | null;
}

export interface MarketplacePluginI18n {
  name?: string;
  description?: string;
  tags?: string[];
}

export interface StorageActionResult {
  message?: string;
  tone?: "info" | "success" | "error";
  report?: unknown;
}

export interface InstalledPluginRecord {
  manifest: PluginManifest;
  enabled: boolean;
  approvedCapabilities: Capability[];
  installDir?: string | null;
  installedMs: number;
}

export interface SidecarRuntimeStatus {
  pluginId: string;
  protocol: string;
  running: boolean;
  pid?: number | null;
  idleSecs: number;
  idleTimeoutSec: number;
  totalCalls: number;
  recentCrashes: number;
  lastError?: string | null;
}

export interface MarketplacePlatformDownload {
  downloadUrl: string;
  sha256?: string | null;
}

export interface MarketplacePluginItem {
  id: string;
  name: string;
  version: string;
  tier: string;
  author: string;
  description: string;
  capabilities: Capability[];
  downloadUrl: string;
  sha256?: string | null;
  platformDownloads?: Record<string, MarketplacePlatformDownload> | null;
  tags: string[];
  i18n?: Record<string, MarketplacePluginI18n>;
  prerelease?: boolean;
  stableVersion?: string | null;
  availablePrereleaseVersion?: string | null;
  releaseNotes?: string | null;
  publishedAt?: string | null;
}

export interface MarketplaceIndex {
  name: string;
  updatedAt: string;
  plugins: MarketplacePluginItem[];
  includePrerelease?: boolean;
  prereleaseCount?: number;
}

export interface PluginInstallProgressEvent {
  installId: string;
  pluginId: string;
  phase: "downloading" | "verifying" | "extracting" | "activating" | "done" | "error";
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  message: string;
  messageKey?: string | null;
  messageParams?: Record<string, unknown> | null;
}

export interface SetDataDirResult {
  storageInfo: StorageInfo;
  copiedFiles: number;
  copiedBytes: number;
  skippedFiles: number;
  restartRequired: boolean;
}

export interface ClearCacheReport {
  removedFiles: number;
  reclaimedBytes: number;
}

export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  hasUpdate: boolean;
  prerelease: boolean;
  releaseName: string;
  releaseNotes: string;
  publishedAt: string;
  releaseUrl: string;
  assetName?: string | null;
  assetUrl?: string | null;
  assetSize: number;
  expectedSha256?: string | null;
  platform: string;
}

export interface AppUpdateProgressEvent {
  downloadId: string;
  phase: "downloading" | "verifying" | "ready" | "error";
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  message: string;
  messageKey?: string | null;
  messageParams?: Record<string, unknown> | null;
}

export interface DownloadedUpdateResult {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256Verified: boolean;
}

export function isTauriEnv(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const PROTOCOL_BASE =
  typeof navigator !== "undefined" && navigator.userAgent.includes("Windows")
    ? "http://vexel.localhost"
    : "vexel://localhost";

export function buildPluginAssetUrl(pluginId: string, relPath: string): string {
  const clean = relPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `${PROTOCOL_BASE}/plugin/${encodeURIComponent(pluginId)}/${clean}`;
}

export function buildAssetStreamUrl(
  kind: "thumb" | "preview" | "raw",
  ref: AssetRef,
): string {
  const clean = ref.relPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join("/");
  if (ref.locator.kind === "cas" && ref.locator.sha256 && !ref.locator.sha256.startsWith("meta:")) {
    return `${PROTOCOL_BASE}/asset/${kind}/__cas/${encodeURIComponent(ref.locator.sha256)}/${clean}`;
  }
  if (ref.locator.kind === "virtual" && ref.locator.pluginId && ref.locator.uri) {
    const cleanUri = ref.locator.uri
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean)
      .map((s) => encodeURIComponent(s))
      .join("/");
    return `${PROTOCOL_BASE}/asset/${kind}/__ext/${encodeURIComponent(ref.locator.pluginId)}/${cleanUri}`;
  }
  return `${PROTOCOL_BASE}/asset/${kind}/${encodeURIComponent(ref.workspaceId)}/${clean}`;
}

import { BUILTIN_MANIFESTS } from "../builtins/m1Plugins";

// Browser-only fallback state so `npm run v2:dev` works interactively outside Tauri too.
const mockKv = new Map<string, Map<string, unknown>>();
let mockWorkspaces: WorkspaceConfig[] = [];
let mockPluginsCache: InstalledPluginRecord[] | null = null;

function getMockPlugins(): InstalledPluginRecord[] {
  if (!mockPluginsCache) {
    mockPluginsCache = BUILTIN_MANIFESTS.map((manifest) => ({
      manifest: structuredClone(manifest),
      enabled: true,
      approvedCapabilities: [...manifest.capabilities],
      installedMs: Date.now(),
    }));
  }
  return mockPluginsCache;
}

function mockRequireEnabled(pluginId: string): void {
  const rec = getMockPlugins().find((p) => p.manifest.id === pluginId);
  if (!rec || !rec.enabled) {
    throw new Error(`plugin not registered or disabled: '${pluginId}'`);
  }
}

function mockCheckCap(pluginId: string, cap: Capability): void {
  const rec = getMockPlugins().find((p) => p.manifest.id === pluginId);
  if (!rec || !rec.enabled) {
    throw new Error(`plugin not registered or disabled: '${pluginId}'`);
  }
  if (!rec.approvedCapabilities.includes(cap)) {
    throw new Error(`permission denied: plugin '${pluginId}' lacks capability '${cap}'`);
  }
}

export const hostApi = {
  async listPlugins(): Promise<InstalledPluginRecord[]> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord[]>("host_list_plugins");
    }
    return structuredClone(getMockPlugins());
  },

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<InstalledPluginRecord> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord>("host_set_plugin_enabled", { pluginId, enabled });
    }
    const target = getMockPlugins().find((p) => p.manifest.id === pluginId);
    if (!target) throw new Error(`plugin not found: ${pluginId}`);
    target.enabled = enabled;
    return structuredClone(target);
  },

  async pickFolder(title?: string): Promise<string | null> {
    if (!isTauriEnv()) return null;
    const res = await open({
      title,
      directory: true,
      multiple: false,
    });
    return typeof res === "string" ? res : null;
  },

  async pickFiles(title?: string, multiple = false): Promise<string[]> {
    if (!isTauriEnv()) return [];
    const res = await open({
      title,
      directory: false,
      multiple,
    });
    if (Array.isArray(res)) return res;
    return typeof res === "string" ? [res] : [];
  },

  async saveFile(title?: string, defaultPath?: string): Promise<string | null> {
    if (!isTauriEnv()) return null;
    const res = await save({
      title,
      defaultPath,
    });
    return typeof res === "string" ? res : null;
  },

  onEvent<T = unknown>(eventName: string, listener: (payload: T) => void): Disposable {
    if (!isTauriEnv()) {
      return { dispose: () => {} };
    }
    let disposed = false;
    let unlistenFn: (() => void) | null = null;
    void listen<T>(eventName, (ev) => {
      if (!disposed) {
        listener(ev.payload);
      }
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenFn = unlisten;
      }
    });
    return {
      dispose: () => {
        disposed = true;
        unlistenFn?.();
        unlistenFn = null;
      },
    };
  },

  async pickVpkgFile(title = "Select Vexel Plugin Package (.vpkg)"): Promise<string | null> {
    if (!isTauriEnv()) return null;
    const res = await open({
      title,
      multiple: false,
      filters: [{ name: "Vexel Plugin Package", extensions: ["vpkg", "zip"] }],
    });
    return typeof res === "string" ? res : null;
  },

  async inspectVpkg(vpkgPath: string): Promise<PluginManifest> {
    if (isTauriEnv()) {
      return invoke<PluginManifest>("host_inspect_vpkg", { vpkgPath });
    }
    throw new Error("浏览器预览模式不支持读取本地 .vpkg，请在 Tauri 桌面端中安装");
  },

  async installVpkg(
    vpkgPath: string,
    approvedCapabilities: Capability[],
  ): Promise<InstalledPluginRecord> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord>("host_install_vpkg", {
        vpkgPath,
        approvedCapabilities,
      });
    }
    throw new Error("浏览器预览模式不支持安装 .vpkg");
  },

  async uninstallPlugin(pluginId: string): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_uninstall_plugin", { pluginId });
      return;
    }
    mockPluginsCache = getMockPlugins().filter((p) => p.manifest.id !== pluginId);
  },

  async inspectDevPlugin(dirPath: string): Promise<PluginManifest> {
    if (isTauriEnv()) {
      return invoke<PluginManifest>("host_inspect_dev_plugin", { dirPath });
    }
    throw new Error("本地开发目录插件热重载需在 Tauri 桌面端中运行");
  },

  async installDevPlugin(
    dirPath: string,
    approvedCapabilities: Capability[],
  ): Promise<InstalledPluginRecord> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord>("host_install_dev_plugin", {
        dirPath,
        approvedCapabilities,
      });
    }
    throw new Error("本地开发目录插件热重载需在 Tauri 桌面端中运行");
  },

  async listSidecars(): Promise<SidecarRuntimeStatus[]> {
    if (isTauriEnv()) {
      return invoke<SidecarRuntimeStatus[]>("host_list_sidecars");
    }
    return [];
  },

  async stopSidecar(pluginId: string): Promise<boolean> {
    if (isTauriEnv()) {
      return invoke<boolean>("host_stop_sidecar", { pluginId });
    }
    return false;
  },

  async fetchMarketplaceIndex(
    indexUrl: string,
    includePrerelease = false,
  ): Promise<MarketplaceIndex> {
    if (isTauriEnv()) {
      return invoke<MarketplaceIndex>("host_fetch_marketplace_index", {
        indexUrl,
        includePrerelease,
      });
    }
    throw new Error("拉取插件市场索引需在 Tauri 桌面端中运行");
  },

  async inspectVpkgFromUrl(sourceUrl: string): Promise<PluginManifest> {
    if (isTauriEnv()) {
      return invoke<PluginManifest>("host_inspect_vpkg_from_url", { sourceUrl });
    }
    throw new Error("检查远端 .vpkg 需在 Tauri 桌面端中运行");
  },

  async installVpkgFromUrl(
    sourceUrl: string,
    approvedCapabilities: Capability[],
    opts?: {
      installId?: string;
      pluginId?: string;
      expectedSha256?: string | null;
    },
  ): Promise<InstalledPluginRecord> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord>("host_install_vpkg_from_url", {
        sourceUrl,
        approvedCapabilities,
        installId: opts?.installId ?? null,
        pluginId: opts?.pluginId ?? null,
        expectedSha256: opts?.expectedSha256 ?? null,
      });
    }
    throw new Error("安装远端 .vpkg 需在 Tauri 桌面端中运行");
  },

  async listWorkspaces(): Promise<WorkspaceConfig[]> {
    if (isTauriEnv()) {
      return invoke<WorkspaceConfig[]>("host_list_workspaces");
    }
    return structuredClone(mockWorkspaces);
  },

  async getActiveWorkspace(): Promise<string | null> {
    if (isTauriEnv()) {
      return invoke<string | null>("host_get_active_workspace");
    }
    return null;
  },

  async setActiveWorkspace(workspaceId: string | null): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_set_active_workspace", { workspaceId });
    }
  },

  async registerWorkspace(workspace: WorkspaceConfig): Promise<WorkspaceConfig> {
    if (isTauriEnv()) {
      return invoke<WorkspaceConfig>("host_register_workspace", { workspace });
    }
    mockWorkspaces = [...mockWorkspaces.filter((w) => w.id !== workspace.id), workspace];
    return workspace;
  },

  async removeWorkspace(workspaceId: string): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_remove_workspace", { workspaceId });
      return;
    }
    mockWorkspaces = mockWorkspaces.filter((w) => w.id !== workspaceId);
  },

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceConfig> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("工作区名称不能为空");
    if (isTauriEnv()) {
      return invoke<WorkspaceConfig>("host_rename_workspace", { workspaceId, name: trimmed });
    }
    const target = mockWorkspaces.find((w) => w.id === workspaceId);
    if (!target) throw new Error(`workspace not found: ${workspaceId}`);
    target.name = trimmed;
    return structuredClone(target);
  },

  async getStorageInfo(): Promise<StorageInfo> {
    if (isTauriEnv()) {
      return invoke<StorageInfo>("host_get_storage_info");
    }
    return {
      currentDataDir: "(Browser Preview Mode)",
      configuredDataDir: null,
      defaultDataDir: "(Browser Preview Mode)",
      envOverride: null,
      restartRequired: false,
      mediaCacheFiles: 0,
      mediaCacheBytes: 0,
      dbBytes: 0,
      totalDataBytes: 0,
      contributors: [],
    };
  },

  async setDataDir(
    newDir: string | null,
    migrateExisting: boolean,
  ): Promise<SetDataDirResult> {
    if (isTauriEnv()) {
      return invoke<SetDataDirResult>("host_set_data_dir", { newDir, migrateExisting });
    }
    throw new Error("修改本地存储仓目录需在 Tauri 桌面端中运行");
  },

  async runStorageAction<T = StorageActionResult>(
    contributorId: string,
    action: string,
    payload?: unknown,
  ): Promise<T> {
    if (isTauriEnv()) {
      return invoke<T>("host_run_storage_action", {
        contributorId,
        action,
        payload: payload ?? null,
      });
    }
    throw new Error("存储贡献者维护操作需在 Tauri 桌面端中运行");
  },

  async clearMediaCache(): Promise<ClearCacheReport> {
    if (isTauriEnv()) {
      return invoke<ClearCacheReport>("host_clear_media_cache");
    }
    return { removedFiles: 0, reclaimedBytes: 0 };
  },

  async revealPath(path: string): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_reveal_path", { path });
    }
  },

  async relaunchApp(): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_relaunch_app");
    }
  },

  async quitApp(): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_quit_app");
    }
  },

  async getAppVersion(): Promise<string> {
    if (isTauriEnv()) {
      return invoke<string>("host_get_app_version");
    }
    return "2.2.0";
  },

  async checkAppUpdate(includePrerelease = false): Promise<AppUpdateInfo> {
    if (isTauriEnv()) {
      return invoke<AppUpdateInfo>("host_check_app_update", { includePrerelease });
    }
    return {
      currentVersion: "2.2.0",
      latestVersion: "2.2.0",
      tagName: "",
      hasUpdate: false,
      prerelease: false,
      releaseName: "",
      releaseNotes: "",
      publishedAt: "",
      releaseUrl: "https://github.com/leohu-hcl/vexel/releases",
      assetName: null,
      assetUrl: null,
      assetSize: 0,
      expectedSha256: null,
      platform: "browser",
    };
  },

  async downloadAppUpdate(
    downloadUrl: string,
    fileName: string,
    expectedSha256?: string | null,
    downloadId?: string,
  ): Promise<DownloadedUpdateResult> {
    if (isTauriEnv()) {
      return invoke<DownloadedUpdateResult>("host_download_app_update", {
        downloadUrl,
        fileName,
        expectedSha256: expectedSha256 ?? null,
        downloadId: downloadId ?? null,
      });
    }
    throw new Error("应用内下载更新安装包需在 Tauri 桌面端中运行");
  },

  async launchUpdateInstaller(filePath: string, exitApp = true): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_launch_update_installer", { filePath, exitApp });
      return;
    }
    throw new Error("启动安装程序需在 Tauri 桌面端中运行");
  },

  async getLocale(systemLocale?: string): Promise<LocaleInfo> {
    const sysHint = systemLocale ?? detectBrowserLocale();
    if (isTauriEnv()) {
      return invoke<LocaleInfo>("host_get_locale", { systemLocale: sysHint });
    }
    let saved: LocalePreference = "system";
    try {
      saved = normalizePreference(localStorage.getItem("vexel.ui.locale"));
    } catch {
      // ignore storage errors
    }
    return {
      preference: saved,
      effectiveLocale: resolveEffectiveLocale(saved, sysHint),
      envOverride: null,
    };
  },

  async setLocale(preference: LocalePreference, systemLocale?: string): Promise<LocaleInfo> {
    const norm = normalizePreference(preference);
    const sysHint = systemLocale ?? detectBrowserLocale();
    try {
      localStorage.setItem("vexel.ui.locale", norm);
    } catch {
      // ignore storage errors
    }
    if (isTauriEnv()) {
      return invoke<LocaleInfo>("host_set_locale", {
        preference: norm,
        systemLocale: sysHint,
      });
    }
    return {
      preference: norm,
      effectiveLocale: resolveEffectiveLocale(norm, sysHint),
      envOverride: null,
    };
  },

  async openExternalUrl(url: string): Promise<void> {
    if (isTauriEnv()) {
      await invoke("host_open_external_url", { url });
      return;
    }
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  },

  async dispatch<T = unknown>(
    pluginId: string,
    namespace: string,
    action: string,
    payload?: unknown,
  ): Promise<T> {
    if (isTauriEnv()) {
      return invoke<T>("plugin_dispatch", {
        pluginId,
        namespace,
        action,
        payload: payload ?? null,
      });
    }

    // Browser-mode capability gate simulation matching Rust CapabilityGatekeeper behavior
    if (namespace === "kv") {
      mockCheckCap(pluginId, "storage:plugin-kv");
      const bag = mockKv.get(pluginId) ?? new Map<string, unknown>();
      mockKv.set(pluginId, bag);
      const req = (payload ?? {}) as { key?: string; value?: unknown };
      if (action === "set" && req.key) {
        bag.set(req.key, req.value);
        return { ok: true } as T;
      }
      if (action === "get" && req.key) {
        return (bag.get(req.key) ?? null) as T;
      }
      if (action === "delete" && req.key) {
        return { deleted: bag.delete(req.key) } as T;
      }
      if (action === "listKeys") {
        return { keys: [...bag.keys()] } as T;
      }
    }
    if (namespace === "fs") {
      mockCheckCap(pluginId, "fs:workspace-read");
      return { entries: [], note: "mock browser fs" } as T;
    }
    if (namespace === "local") {
      mockCheckCap(pluginId, "fs:workspace-read");
      if (action === "scan") {
        return {
          workspaceId: ((payload as { workspaceId?: string })?.workspaceId) ?? "mock",
          rootPath: "",
          totalFiles: 0,
          totalBytes: 0,
          directories: [],
          entries: [],
        } as T;
      }
      throw new Error("本地目录读写需在 Tauri 桌面端（npm run v2:tauri:dev）中运行");
    }
    if (namespace === "asset") {
      mockCheckCap(pluginId, "assets:read");
      throw new Error("原文件导出与下载需在 Tauri 桌面端（npm run v2:tauri:dev）中运行");
    }
    if (namespace === "media") {
      mockCheckCap(pluginId, "image:primitives");
      throw new Error("Rust 媒体引擎需在 Tauri 桌面端（npm run v2:tauri:dev）中运行");
    }
    if (namespace === "snapshot") {
      mockRequireEnabled("vexel.versioning");
      mockCheckCap(
        pluginId,
        action === "create" ||
          action === "attach" ||
          action === "preview" ||
          action === "hydrate" ||
          action === "setBaseline" ||
          action === "gcCas"
          ? "fs:workspace-read"
          : "assets:read",
      );
      if (action === "listRevisions" || action === "listEntries" || action === "fileHistory") {
        return [] as T;
      }
      if (action === "getBaseline") {
        return { baselineRevId: null } as T;
      }
      if (action === "stats") {
        return {
          workspaceId: ((payload as { workspaceId?: string })?.workspaceId) ?? "",
          revisionCount: 0,
          baselineRevId: null,
          casBlobCount: 0,
          casTotalBytes: 0,
        } as T;
      }
      throw new Error("CAS 快照引擎需在 Tauri 桌面端（npm run v2:tauri:dev）中运行");
    }
    if (namespace === "nas") {
      mockRequireEnabled("vexel.workspace.nas");
      mockCheckCap(pluginId, "fs:workspace-read");
      if (action === "pollAll") return [] as T;
      throw new Error("NAS 共享目录探活与巡检需在 Tauri 桌面端中运行");
    }
    if (namespace === "image") {
      mockCheckCap(pluginId, "image:primitives");
      return { width: 0, height: 0 } as T;
    }
    throw new Error(`unknown primitive '${namespace}.${action}'`);
  },
};
