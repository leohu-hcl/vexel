import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import type {
  AssetRef,
  Capability,
  CasGcReport,
  CasStorageHealth,
  CasVerifyReport,
  Disposable,
  LargeCacheEvictReport,
  PluginManifest,
  StorageInfo,
  WorkspaceConfig,
} from "@vexel/sdk";
import { VEXEL_PLUGIN_API_VERSION } from "@vexel/sdk";

export type {
  CasGcReport,
  CasStorageHealth,
  CasVerifyReport,
  LargeCacheEvictReport,
  StorageInfo,
};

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
  tags: string[];
}

export interface MarketplaceIndex {
  name: string;
  updatedAt: string;
  plugins: MarketplacePluginItem[];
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

// Browser-only fallback state so `npm run v2:dev` works interactively outside Tauri too.
const mockKv = new Map<string, Map<string, unknown>>();
let mockWorkspaces: WorkspaceConfig[] = [];
let mockPlugins: InstalledPluginRecord[] = [
  {
    manifest: {
      id: "vexel.workspace.local",
      name: "本地目录与零配置启动台",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "免建库直连本地美术目录与临时拖入对比会话。",
      activationEvents: ["onStartup"],
      capabilities: ["assets:read", "fs:workspace-read", "storage:plugin-kv", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: ["assets:read", "fs:workspace-read", "storage:plugin-kv", "ui:toast"],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.viewer.image-diff",
      name: "图像画廊与 4 模式视觉 Diff",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "虚拟化资产网格、交互看图台与并排/卷帘/洋葱皮/像素差对比。",
      activationEvents: ["onStartup"],
      capabilities: ["assets:read", "fs:workspace-read", "image:primitives", "clipboard:write", "storage:plugin-kv", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: [
      "assets:read",
      "fs:workspace-read",
      "image:primitives",
      "clipboard:write",
      "storage:plugin-kv",
      "ui:toast",
    ],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.viewer.spine",
      name: "Spine 3.8–4.3 WebGL 骨骼动画播放器",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "自动识别骨骼版本并加载对应 WebGL 运行时，支持动作/皮肤/倍速/PMA/骨骼线框与抓帧。",
      activationEvents: ["onStartup"],
      capabilities: ["assets:read", "fs:workspace-read", "clipboard:write", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: ["assets:read", "fs:workspace-read", "clipboard:write", "ui:toast"],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.viewer.rich-formats",
      name: "多格式专业预览（PSD / 字体 / 序列帧 / 音视频 / 源码）",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "提供 PSD/PSB 图层检视面板、实时字体试排、序列帧与雪碧图播放器及音视频/文本预览。",
      activationEvents: ["onStartup"],
      capabilities: ["assets:read", "fs:workspace-read", "image:primitives", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: ["assets:read", "fs:workspace-read", "image:primitives", "ui:toast"],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.tools.canvas",
      name: "画布专业工具套件（九宫格 / 返修标注 / 本地 OCR）",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "交互式洋红九宫格切线与拉伸预览、红框/图钉/箭头返修标注导出与离线 PP-OCRv5 识字。",
      activationEvents: ["onStartup"],
      capabilities: [
        "assets:read",
        "image:primitives",
        "storage:plugin-kv",
        "clipboard:write",
        "http:fetch",
        "ui:toast",
      ],
    },
    enabled: true,
    approvedCapabilities: [
      "assets:read",
      "image:primitives",
      "storage:plugin-kv",
      "clipboard:write",
      "http:fetch",
      "ui:toast",
    ],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.workspace.nas",
      name: "NAS 共享目录同步源",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "支持 Windows UNC 长路径、断线与延迟探活、防半图稳定窗口、定时巡检通知与自动入库。",
      activationEvents: ["onStartup"],
      capabilities: ["assets:read", "fs:workspace-read", "storage:plugin-kv", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: ["assets:read", "fs:workspace-read", "storage:plugin-kv", "ui:toast"],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.versioning",
      name: "CAS 快照与版本时间轴",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "通用 SHA-256 CAS 去重快照、基线锁定、From→To 跨版本累积 Diff 与单文件演变历史。",
      activationEvents: ["onStartup"],
      capabilities: ["assets:read", "fs:workspace-read", "storage:plugin-kv", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: ["assets:read", "fs:workspace-read", "storage:plugin-kv", "ui:toast"],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.workflow.review",
      name: "审核门禁、切图体检与 Unity 同步",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "独立审核门禁、7 项切图 Lint 与资产治理、独立 HTML/MD 报告、Unity 同步管线与 Webhook。",
      activationEvents: ["onStartup"],
      capabilities: [
        "assets:read",
        "fs:workspace-read",
        "fs:workspace-write",
        "image:primitives",
        "http:fetch",
        "storage:plugin-kv",
        "clipboard:write",
        "ui:toast",
      ],
    },
    enabled: true,
    approvedCapabilities: [
      "assets:read",
      "fs:workspace-read",
      "fs:workspace-write",
      "image:primitives",
      "http:fetch",
      "storage:plugin-kv",
      "clipboard:write",
      "ui:toast",
    ],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.workflow.agent",
      name: "AI Agent 多 CLI 联合审图",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "自动探测并调度 OMP / Codex / Claude Code / Pi / agy 5 种本地 CLI，支持实时流监控与门禁回写。",
      activationEvents: ["onStartup"],
      capabilities: [
        "assets:read",
        "fs:workspace-read",
        "process:sidecar",
        "storage:plugin-kv",
        "ui:toast",
      ],
    },
    enabled: true,
    approvedCapabilities: [
      "assets:read",
      "fs:workspace-read",
      "process:sidecar",
      "storage:plugin-kv",
      "ui:toast",
    ],
    installedMs: Date.now(),
  },
  {
    manifest: {
      id: "vexel.tools.diagnostics",
      name: "L3 插件沙箱自检面板",
      version: "2.0.0",
      apiVersion: VEXEL_PLUGIN_API_VERSION,
      tier: "built_in",
      author: "Vexel Core",
      description: "用于验证 ErrorBoundary 局部容错降级与 Rust 权限网关拦截行为。",
      activationEvents: ["onStartup"],
      capabilities: ["storage:plugin-kv", "ui:toast"],
    },
    enabled: true,
    approvedCapabilities: ["storage:plugin-kv", "ui:toast"],
    installedMs: Date.now(),
  },
];

function mockRequireEnabled(pluginId: string): void {
  const rec = mockPlugins.find((p) => p.manifest.id === pluginId);
  if (!rec || !rec.enabled) {
    throw new Error(`plugin not registered or disabled: '${pluginId}'`);
  }
}

function mockCheckCap(pluginId: string, cap: Capability): void {
  const rec = mockPlugins.find((p) => p.manifest.id === pluginId);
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
    return structuredClone(mockPlugins);
  },

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<InstalledPluginRecord> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord>("host_set_plugin_enabled", { pluginId, enabled });
    }
    const target = mockPlugins.find((p) => p.manifest.id === pluginId);
    if (!target) throw new Error(`plugin not found: ${pluginId}`);
    target.enabled = enabled;
    return structuredClone(target);
  },

  async pickFolder(title = "选择目录"): Promise<string | null> {
    if (!isTauriEnv()) return null;
    const res = await open({
      title,
      directory: true,
      multiple: false,
    });
    return typeof res === "string" ? res : null;
  },

  async pickFiles(title = "选择文件", multiple = false): Promise<string[]> {
    if (!isTauriEnv()) return [];
    const res = await open({
      title,
      directory: false,
      multiple,
    });
    if (Array.isArray(res)) return res;
    return typeof res === "string" ? [res] : [];
  },

  async saveFile(title = "保存文件", defaultPath?: string): Promise<string | null> {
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

  async pickVpkgFile(): Promise<string | null> {
    if (!isTauriEnv()) return null;
    const res = await open({
      title: "选择要安装的 Vexel 插件包 (.vpkg)",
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
    mockPlugins = mockPlugins.filter((p) => p.manifest.id !== pluginId);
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

  async fetchMarketplaceIndex(indexUrl: string): Promise<MarketplaceIndex> {
    if (isTauriEnv()) {
      return invoke<MarketplaceIndex>("host_fetch_marketplace_index", { indexUrl });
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
  ): Promise<InstalledPluginRecord> {
    if (isTauriEnv()) {
      return invoke<InstalledPluginRecord>("host_install_vpkg_from_url", {
        sourceUrl,
        approvedCapabilities,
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
      casHealth: {
        referencedBlobs: 0,
        referencedBytes: 0,
        snapshotBlobs: 0,
        snapshotBytes: 0,
        diskFiles: 0,
        diskBytes: 0,
        orphanFiles: 0,
        orphanBytes: 0,
        missingBlobs: 0,
        largeCacheFiles: 0,
        largeCacheBytes: 0,
      },
      mediaCacheFiles: 0,
      mediaCacheBytes: 0,
      dbBytes: 0,
      totalDataBytes: 0,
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

  async verifyCas(fullHash: boolean): Promise<CasVerifyReport> {
    if (isTauriEnv()) {
      return invoke<CasVerifyReport>("host_verify_cas", { fullHash });
    }
    throw new Error("CAS 完整性校验需在 Tauri 桌面端中运行");
  },

  async gcCas(): Promise<CasGcReport> {
    if (isTauriEnv()) {
      return invoke<CasGcReport>("host_gc_cas");
    }
    throw new Error("CAS 孤立对象清理需在 Tauri 桌面端中运行");
  },

  async clearLargeCache(): Promise<LargeCacheEvictReport> {
    if (isTauriEnv()) {
      return invoke<LargeCacheEvictReport>("host_clear_large_cache");
    }
    return { evictedEntries: 0, removedBlobs: 0, reclaimedBytes: 0 };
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
    if (namespace === "ocr") {
      if (action === "downloadModels") {
        mockCheckCap(pluginId, "http:fetch");
        throw new Error("OCR 离线模型下载需在 Tauri 桌面端中运行");
      }
      mockCheckCap(pluginId, "image:primitives");
      if (action === "status") {
        return {
          variant: "mobile",
          engineKey: "pp-ocrv5-mobile",
          modelsDir: "(Tauri Desktop Only)",
          ready: false,
          files: [],
          missingFiles: ["pp-ocrv5_mobile_det.onnx", "pp-ocrv5_mobile_rec.onnx", "ppocrv5_dict.txt"],
        } as T;
      }
      throw new Error("本地 PP-OCRv5 推理需在 Tauri 桌面端中运行");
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
    if (namespace === "review") {
      mockRequireEnabled("vexel.workflow.review");
      mockCheckCap(pluginId, "assets:read");
      if (action === "set" || action === "batchSet" || action === "setConfig") {
        mockCheckCap(pluginId, "storage:plugin-kv");
      }
      if (action === "get") {
        return null as T;
      }
      if (action === "list") {
        return {
          workspaceId: ((payload as { workspaceId?: string })?.workspaceId) ?? "",
          scope: "mock",
          stats: { total: 0, pending: 0, approved: 0, rejected: 0, synced: 0, ignored: 0 },
          items: [],
        } as T;
      }
      if (action === "listSyncLogs") return [] as T;
      throw new Error("审核持久化、Lint 体检与 Unity 同步需在 Tauri 桌面端中运行");
    }
    if (namespace === "agent") {
      mockRequireEnabled("vexel.workflow.agent");
      mockCheckCap(
        pluginId,
        action === "listItemReviews" || action === "listDirectoryReviews" || action === "getConfig" || action === "setConfig"
          ? "assets:read"
          : "process:sidecar",
      );
      if (action === "setConfig") {
        mockCheckCap(pluginId, "storage:plugin-kv");
      }
      if (action === "detectTools") return [] as T;
      if (action === "listItemReviews" || action === "listDirectoryReviews") return [] as T;
      throw new Error("本地 AI Agent CLI 调度需在 Tauri 桌面端中运行");
    }
    if (namespace === "image") {
      mockCheckCap(pluginId, "image:primitives");
      return { width: 0, height: 0 } as T;
    }
    throw new Error(`unknown primitive '${namespace}.${action}'`);
  },
};
