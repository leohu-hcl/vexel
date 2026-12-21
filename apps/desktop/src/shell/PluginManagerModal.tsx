import { useCallback, useEffect, useRef, useState } from "react";
import {
  Blocks,
  Cpu,
  Download,
  FolderCode,
  Globe,
  Loader2,
  PackagePlus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  Button,
  ConfirmDialog,
  Input,
  PermissionDialog,
  SegmentedControl,
  StatusPill,
  type PermissionItem,
} from "@vexel/ui-kit";
import type { Capability, PluginManifest } from "@vexel/sdk";
import {
  hostApi,
  type MarketplaceIndex,
  type MarketplacePluginItem,
  type PluginInstallProgressEvent,
  type SidecarRuntimeStatus,
} from "../runtime/hostApi";
import { usePluginManager } from "../runtime/pluginLoader";
import { useToastStore } from "./toastStore";

const CAP_DESCRIPTIONS: Record<Capability, { desc: string; risk: PermissionItem["risk"] }> = {
  "assets:read": { desc: "流式读取当前已打开工作区内的资产与缩略图", risk: "low" },
  "fs:workspace-read": { desc: "遍历或读取已授权工作区目录内的文件", risk: "scoped" },
  "fs:workspace-write": { desc: "向工作区或用户指定目录写入导出文件", risk: "high" },
  "storage:plugin-kv": { desc: "读写插件自身隔离命名空间内的 SQLite KV 存储", risk: "low" },
  "image:primitives": { desc: "调用宿主 Rust 高速图像解析、哈希与缩放原语", risk: "low" },
  "clipboard:write": { desc: "向系统剪贴板写入文本或合成对比图片", risk: "low" },
  "http:fetch": { desc: "发起受控 HTTP 请求（如 Webhook / 远端索引）", risk: "scoped" },
  "process:sidecar": { desc: "拉起插件自带的 Tier 2 进程外后端 Sidecar", risk: "high" },
  "ui:toast": { desc: "在工作台右下角弹出非阻断提示通知", risk: "low" },
};

type PendingInstall =
  | { mode: "vpkg"; path: string; manifest: PluginManifest }
  | { mode: "url"; url: string; sha256?: string | null; manifest: PluginManifest }
  | { mode: "dev"; dirPath: string; manifest: PluginManifest };

type ActiveInstallProgress = PluginInstallProgressEvent & {
  pluginName: string;
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function phaseShortLabel(phase: PluginInstallProgressEvent["phase"]): string {
  switch (phase) {
    case "downloading":
      return "下载中";
    case "verifying":
      return "校验中";
    case "extracting":
      return "解压安装";
    case "activating":
      return "激活中";
    case "done":
      return "已完成";
    case "error":
      return "失败";
  }
}

export function PluginManagerModal({
  open,
  onClose,
  droppedVpkgPath,
  onConsumedDrop,
}: {
  open: boolean;
  onClose: () => void;
  droppedVpkgPath?: string | null;
  onConsumedDrop?: () => void;
}) {
  const {
    records,
    statuses,
    errors,
    togglePlugin,
    installVpkg,
    installVpkgFromUrl,
    installDevPlugin,
    reloadPlugin,
    uninstallPlugin,
  } = usePluginManager();
  const pushToast = useToastStore((s) => s.push);

  const [tab, setTab] = useState<"installed" | "marketplace" | "dev">("installed");
  const [pendingInstall, setPendingInstall] = useState<PendingInstall | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [installProgress, setInstallProgress] = useState<ActiveInstallProgress | null>(null);
  const activeInstallIdRef = useRef<string | null>(null);
  const activeInstallNameRef = useRef<string>("");
  const [sidecars, setSidecars] = useState<SidecarRuntimeStatus[]>([]);
  const DEFAULT_MARKETPLACE_INDEX_URL =
    "https://leohu-hcl.github.io/vexel-plugins/marketplace-index.json";
  const [indexUrl, setIndexUrl] = useState(
    () => localStorage.getItem("vexel.marketplace.indexUrl") || DEFAULT_MARKETPLACE_INDEX_URL,
  );
  const [marketplace, setMarketplace] = useState<MarketplaceIndex | null>(null);
  const [loadingMarket, setLoadingMarket] = useState(false);
  const autoFetchedRef = useRef(false);

  const refreshSidecars = useCallback(async () => {
    try {
      const list = await hostApi.listSidecars();
      setSidecars(list);
    } catch {
      setSidecars([]);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshSidecars();
  }, [open, refreshSidecars]);

  useEffect(() => {
    const sub = hostApi.onEvent<PluginInstallProgressEvent>(
      "vexel:plugin-install-progress",
      (ev) => {
        if (!activeInstallIdRef.current || ev.installId !== activeInstallIdRef.current) return;
        setInstallProgress({
          ...ev,
          pluginName: activeInstallNameRef.current || ev.pluginId,
        });
      },
    );
    return () => sub.dispose();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (pendingUninstall) return; // ConfirmDialog handles its own Escape
      e.preventDefault();
      if (pendingInstall) {
        setPendingInstall(null);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pendingInstall, pendingUninstall, onClose]);

  useEffect(() => {
    if (!open || !droppedVpkgPath) return;
    onConsumedDrop?.();
    void hostApi
      .inspectVpkg(droppedVpkgPath)
      .then((manifest) => setPendingInstall({ mode: "vpkg", path: droppedVpkgPath, manifest }))
      .catch((err) => pushToast("error", `解析拖入的 .vpkg 失败: ${String(err)}`));
  }, [open, droppedVpkgPath, onConsumedDrop, pushToast]);

  const handleFetchMarketplace = useCallback(
    async (overrideUrl?: string, quiet = false) => {
      const target = (overrideUrl ?? indexUrl).trim();
      if (!target) {
        if (!quiet) pushToast("error", "请输入 HTTP/HTTPS 或本地 marketplace-index.json 路径");
        return;
      }
      setLoadingMarket(true);
      try {
        localStorage.setItem("vexel.marketplace.indexUrl", target);
        const data = await hostApi.fetchMarketplaceIndex(target);
        setMarketplace(data);
        if (!quiet) {
          pushToast("success", `已拉取索引：${data.name}（${data.plugins.length} 个插件）`);
        }
      } catch (err) {
        pushToast("error", String(err));
      } finally {
        setLoadingMarket(false);
      }
    },
    [indexUrl, pushToast],
  );

  useEffect(() => {
    if (!open) {
      autoFetchedRef.current = false;
      return;
    }
    if (tab !== "marketplace" || marketplace || loadingMarket || autoFetchedRef.current) return;
    if (indexUrl.trim()) {
      autoFetchedRef.current = true;
      void handleFetchMarketplace(undefined, true);
    }
  }, [open, tab, marketplace, loadingMarket, indexUrl, handleFetchMarketplace]);

  if (!open) return null;

  const handlePickVpkg = async () => {
    try {
      const path = await hostApi.pickVpkgFile();
      if (!path) return;
      const manifest = await hostApi.inspectVpkg(path);
      setPendingInstall({ mode: "vpkg", path, manifest });
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handlePickDevDir = async () => {
    try {
      const dir = await hostApi.pickFolder("选择包含 manifest.json 的插件开发目录");
      if (!dir) return;
      const manifest = await hostApi.inspectDevPlugin(dir);
      setPendingInstall({ mode: "dev", dirPath: dir, manifest });
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handlePickLocalIndex = async () => {
    const files = await hostApi.pickFiles("选择本地 marketplace-index.json", false);
    if (files[0]) {
      setIndexUrl(files[0]);
      void handleFetchMarketplace(files[0]);
    }
  };

  const handleInspectMarketItem = (item: MarketplacePluginItem) => {
    const tier: PluginManifest["tier"] =
      item.tier === "external_bridge"
        ? "external_bridge"
        : item.tier === "built_in"
          ? "built_in"
          : "external_esm";
    const manifest: PluginManifest = {
      id: item.id,
      name: item.name,
      version: item.version,
      apiVersion: "1.0",
      tier,
      author: item.author,
      description: item.description,
      capabilities: item.capabilities ?? [],
    };
    setPendingInstall({
      mode: "url",
      url: item.downloadUrl,
      sha256: item.sha256 ?? null,
      manifest,
    });
  };

  const handleApproveInstall = async () => {
    if (!pendingInstall) return;
    const job = pendingInstall;
    setPendingInstall(null);

    const installId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    activeInstallIdRef.current = installId;
    activeInstallNameRef.current = job.manifest.name;

    const initialPhase: PluginInstallProgressEvent["phase"] =
      job.mode === "url" ? "downloading" : "extracting";
    setInstallProgress({
      installId,
      pluginId: job.manifest.id,
      pluginName: job.manifest.name,
      phase: initialPhase,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      bytesPerSec: 0,
      message:
        job.mode === "url"
          ? "正在连接并下载插件包…"
          : job.mode === "vpkg"
            ? "正在解压并安装本地插件包…"
            : "正在挂载本地开发目录…",
    });

    try {
      if (job.mode === "vpkg") {
        await installVpkg(job.path, job.manifest.capabilities);
        setTab("installed");
      } else if (job.mode === "url") {
        await installVpkgFromUrl(job.url, job.manifest.capabilities, {
          installId,
          pluginId: job.manifest.id,
          expectedSha256: job.sha256 ?? null,
          onActivating: () => {
            if (activeInstallIdRef.current !== installId) return;
            setInstallProgress((prev) =>
              prev
                ? {
                    ...prev,
                    phase: "activating",
                    percent: 100,
                    message: `正在激活插件 ${job.manifest.name}…`,
                  }
                : prev,
            );
          },
        });
      } else {
        await installDevPlugin(job.dirPath, job.manifest.capabilities);
        setTab("installed");
      }
      await refreshSidecars();
    } catch (err) {
      pushToast("error", `安装失败: ${String(err)}`);
    } finally {
      if (activeInstallIdRef.current === installId) {
        activeInstallIdRef.current = null;
        activeInstallNameRef.current = "";
        setInstallProgress(null);
      }
    }
  };

  const sidecarByPlugin = new Map(sidecars.map((s) => [s.pluginId, s]));

  return (
    <>
      <div
        className="fixed inset-0 z-[80] bg-black/65 flex items-center justify-center p-4"
        onPointerDown={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          onPointerDown={(e) => e.stopPropagation()}
          className="w-full max-w-[820px] h-[min(680px,84vh)] flex flex-col rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_64px_rgba(0,0,0,0.62)] overflow-hidden"
        >
          {/* Header */}
          <div className="px-5 py-3.5 border-b border-vx-line flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Blocks className="w-4 h-4 text-vx-studio" />
              <div>
                <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                  L3 插件管理器 · Plugin Ecosystem
                </h2>
                <p className="text-[11px] text-vx-ink-muted">
                  支持拖入 .vpkg 零编译热安装、静态市场索引源、本地开发目录热重载与 Tier 2 Sidecar 生命周期管理
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <SegmentedControl
                value={tab}
                onChange={setTab}
                options={[
                  { value: "installed", label: `已安装 (${records.length})` },
                  { value: "marketplace", label: "插件市场索引" },
                  { value: "dev", label: "安装 / 热重载" },
                ]}
              />
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭插件管理器"
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Live Install Progress Banner */}
          {installProgress && (
            <div className="px-5 py-2.5 border-b border-vx-line bg-vx-surface/90 flex flex-col gap-1.5 shrink-0">
              <div className="flex items-center justify-between gap-3 text-[11.5px]">
                <div className="flex items-center gap-2 min-w-0">
                  {installProgress.phase === "downloading" ? (
                    <Download className="w-3.5 h-3.5 text-vx-studio shrink-0 animate-pulse" />
                  ) : (
                    <Loader2 className="w-3.5 h-3.5 text-vx-studio shrink-0 animate-spin" />
                  )}
                  <span className="font-medium text-vx-ink truncate">
                    {installProgress.pluginName}
                  </span>
                  <span className="text-vx-ink-soft truncate">{installProgress.message}</span>
                </div>
                <div className="vx-mono text-[10.5px] text-vx-ink-muted shrink-0 flex items-center gap-2">
                  {installProgress.phase === "downloading" &&
                    installProgress.downloadedBytes > 0 && (
                      <span>
                        {formatBytes(installProgress.downloadedBytes)}
                        {installProgress.totalBytes > 0
                          ? ` / ${formatBytes(installProgress.totalBytes)}`
                          : ""}
                      </span>
                    )}
                  {installProgress.phase === "downloading" && installProgress.bytesPerSec > 0 && (
                    <span>{formatBytes(installProgress.bytesPerSec)}/s</span>
                  )}
                  {installProgress.phase === "downloading" && installProgress.totalBytes > 0 ? (
                    <span className="text-vx-studio font-semibold">
                      {installProgress.percent.toFixed(0)}%
                    </span>
                  ) : (
                    <span className="text-vx-studio font-semibold">
                      {phaseShortLabel(installProgress.phase)}
                    </span>
                  )}
                </div>
              </div>
              <div className="h-1.5 w-full rounded-full bg-vx-ground overflow-hidden">
                {installProgress.phase === "downloading" && installProgress.totalBytes === 0 ? (
                  <div className="h-full w-1/3 rounded-full bg-vx-studio animate-pulse" />
                ) : (
                  <div
                    className="h-full rounded-full bg-vx-studio transition-[width] duration-150 ease-out"
                    style={{
                      width: `${Math.max(
                        4,
                        Math.min(
                          100,
                          installProgress.phase === "downloading"
                            ? installProgress.percent
                            : installProgress.phase === "verifying"
                              ? 90
                              : installProgress.phase === "extracting"
                                ? 95
                                : 100,
                        ),
                      )}%`,
                    }}
                  />
                )}
              </div>
            </div>
          )}

          {/* Tab 1: Installed */}
          {tab === "installed" && (
            <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable] p-4 flex flex-col gap-2.5">
              {records.map((rec) => {
                const id = rec.manifest.id;
                const status = statuses[id] ?? "inactive";
                const errMsg = errors[id];
                const isBusy = busyId === id;
                const sc = sidecarByPlugin.get(id);
                const tierLabel =
                  rec.manifest.tier === "built_in"
                    ? "Tier 0 内置"
                    : rec.manifest.tier === "external_esm"
                      ? "Tier 1 ESM"
                      : "Tier 2 Bridge";

                return (
                  <div
                    key={id}
                    className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col gap-2.5"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-semibold text-vx-ink">
                            {rec.manifest.name}
                          </span>
                          <span className="vx-mono text-[10.5px] px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-soft">
                            {tierLabel}
                          </span>
                          <span className="vx-mono text-[10.5px] text-vx-ink-muted">
                            v{rec.manifest.version} · {id}
                          </span>
                        </div>
                        {rec.manifest.description && (
                          <p className="text-[11.5px] text-vx-ink-soft mt-1">
                            {rec.manifest.description}
                          </p>
                        )}
                        {sc && (
                          <div className="mt-1.5 inline-flex items-center gap-2 text-[10.5px] vx-mono text-[#6ee7b7]">
                            <Cpu className="w-3 h-3" />
                            <span>
                              Sidecar PID {sc.pid} · {sc.protocol} · 调用 {sc.totalCalls} 次 · 空闲{" "}
                              {sc.idleSecs}s/{sc.idleTimeoutSec}s
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                await hostApi.stopSidecar(id);
                                await refreshSidecars();
                                pushToast("info", `已手动休眠 ${id} 后端进程`);
                              }}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] bg-white/[0.06] text-vx-ink-soft hover:text-vx-ink cursor-pointer transition-colors duration-120"
                            >
                              <Square className="w-2.5 h-2.5" /> 停止进程
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <StatusPill
                          tone={
                            status === "active"
                              ? "approved"
                              : status === "error"
                                ? "rejected"
                                : status === "lazy"
                                  ? "pending"
                                  : "neutral"
                          }
                        >
                          {status === "active"
                            ? "已激活"
                            : status === "error"
                              ? "异常"
                              : status === "lazy"
                                ? "懒加载"
                                : "已停用"}
                        </StatusPill>

                        {rec.manifest.tier !== "built_in" && rec.enabled && (
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<RefreshCw className="w-3 h-3" />}
                            onClick={() => void reloadPlugin(id)}
                          >
                            热重载
                          </Button>
                        )}

                        <Button
                          variant={rec.enabled ? "secondary" : "primary"}
                          size="sm"
                          disabled={isBusy}
                          onClick={async () => {
                            setBusyId(id);
                            try {
                              await togglePlugin(id, !rec.enabled);
                              await refreshSidecars();
                            } finally {
                              setBusyId(null);
                            }
                          }}
                        >
                          {rec.enabled ? "停用" : "启用"}
                        </Button>

                        {rec.manifest.tier !== "built_in" && (
                          <Button
                            variant="danger"
                            size="sm"
                            icon={<Trash2 className="w-3 h-3" />}
                            onClick={() =>
                              setPendingUninstall({ id, name: rec.manifest.name })
                            }
                          >
                            卸载
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-vx-line">
                      <ShieldCheck className="w-3.5 h-3.5 text-vx-ink-muted mr-0.5" />
                      {rec.manifest.capabilities.length === 0 ? (
                        <span className="text-[11px] text-vx-ink-muted">无系统权限要求</span>
                      ) : (
                        rec.manifest.capabilities.map((cap) => (
                          <span
                            key={cap}
                            className="vx-mono text-[10px] px-1.5 py-0.5 rounded-[4px] bg-vx-ground border border-vx-line text-vx-ink-soft"
                          >
                            {cap}
                          </span>
                        ))
                      )}
                    </div>

                    {errMsg && (
                      <div className="vx-mono text-[11px] text-[#fca5a5] bg-vx-danger/10 border border-vx-danger/30 rounded-[6px] px-2.5 py-1.5">
                        {errMsg}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Tab 2: Marketplace static JSON index */}
          {tab === "marketplace" && (
            <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable] p-4 flex flex-col gap-3">
              <div className="flex items-center gap-2 shrink-0">
                <Globe className="w-4 h-4 text-vx-studio shrink-0" />
                <Input
                  value={indexUrl}
                  onChange={(e) => setIndexUrl(e.target.value)}
                  placeholder={DEFAULT_MARKETPLACE_INDEX_URL}
                  className="flex-1 vx-mono"
                />
                {indexUrl.trim() !== DEFAULT_MARKETPLACE_INDEX_URL && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setIndexUrl(DEFAULT_MARKETPLACE_INDEX_URL)}
                  >
                    默认源
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={() => void handlePickLocalIndex()}>
                  选本地索引
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={loadingMarket}
                  onClick={() => void handleFetchMarketplace()}
                >
                  {loadingMarket ? "拉取中…" : "拉取索引"}
                </Button>
              </div>

              {!marketplace ? (
                <div className="rounded-[8px] border border-dashed border-vx-line p-8 text-center text-[12px] text-vx-ink-muted">
                  已预填默认插件源（GitHub Pages），点击「拉取索引」即可查看可安装插件；也可替换为团队内网 HTTP 索引或本地{" "}
                  <code className="vx-mono text-vx-ink">examples/dist/marketplace-index.json</code>。
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  <div className="text-[11.5px] text-vx-ink-soft flex items-center justify-between">
                    <span>{marketplace.name}</span>
                    <span className="vx-mono text-vx-ink-muted">{marketplace.updatedAt}</span>
                  </div>
                  {marketplace.plugins.map((item) => {
                    const installedRec = records.find((r) => r.manifest.id === item.id);
                    const hasUpdate = Boolean(
                      installedRec && installedRec.manifest.version !== item.version,
                    );
                    const isUpToDate = Boolean(
                      installedRec && installedRec.manifest.version === item.version,
                    );
                    const isInstallingThis = Boolean(
                      installProgress && installProgress.pluginId === item.id,
                    );
                    const isInstallingAny = Boolean(installProgress);
                    return (
                      <div
                        key={item.id}
                        className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col gap-2.5"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-[13px] font-semibold text-vx-ink">
                                {item.name}
                              </span>
                              <span className="vx-mono text-[10.5px] text-vx-ink-muted">
                                v{item.version} · {item.id}
                              </span>
                              {hasUpdate && installedRec && (
                                <StatusPill tone="pending">
                                  已装 v{installedRec.manifest.version} → 可升级
                                </StatusPill>
                              )}
                              {isUpToDate && <StatusPill tone="approved">已是最新</StatusPill>}
                              {item.tags.map((t) => (
                                <StatusPill key={t} tone="neutral">
                                  {t}
                                </StatusPill>
                              ))}
                            </div>
                            <p className="text-[11.5px] text-vx-ink-soft mt-1">{item.description}</p>
                          </div>
                          <Button
                            size="sm"
                            variant={hasUpdate ? "studio" : isUpToDate ? "secondary" : "primary"}
                            disabled={isInstallingAny}
                            icon={
                              isInstallingThis ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : undefined
                            }
                            onClick={() => handleInspectMarketItem(item)}
                          >
                            {isInstallingThis && installProgress
                              ? installProgress.phase === "downloading" &&
                                installProgress.totalBytes > 0
                                ? `下载中 ${installProgress.percent.toFixed(0)}%`
                                : `${phaseShortLabel(installProgress.phase)}…`
                              : hasUpdate
                                ? `升级到 v${item.version}`
                                : isUpToDate
                                  ? "重装"
                                  : "审阅并安装"}
                          </Button>
                        </div>

                        {isInstallingThis && installProgress && (
                          <div className="flex flex-col gap-1 pt-1 border-t border-vx-line">
                            <div className="flex items-center justify-between text-[10.5px] vx-mono text-vx-ink-muted">
                              <span>{installProgress.message}</span>
                              <span>
                                {installProgress.phase === "downloading" &&
                                installProgress.downloadedBytes > 0
                                  ? `${formatBytes(installProgress.downloadedBytes)}${
                                      installProgress.totalBytes > 0
                                        ? ` / ${formatBytes(installProgress.totalBytes)}`
                                        : ""
                                    }${
                                      installProgress.bytesPerSec > 0
                                        ? ` · ${formatBytes(installProgress.bytesPerSec)}/s`
                                        : ""
                                    }`
                                  : phaseShortLabel(installProgress.phase)}
                              </span>
                            </div>
                            <div className="h-1 w-full rounded-full bg-vx-ground overflow-hidden">
                              {installProgress.phase === "downloading" &&
                              installProgress.totalBytes === 0 ? (
                                <div className="h-full w-1/3 rounded-full bg-vx-studio animate-pulse" />
                              ) : (
                                <div
                                  className="h-full rounded-full bg-vx-studio transition-[width] duration-150 ease-out"
                                  style={{
                                    width: `${Math.max(
                                      4,
                                      Math.min(
                                        100,
                                        installProgress.phase === "downloading"
                                          ? installProgress.percent
                                          : installProgress.phase === "verifying"
                                            ? 90
                                            : installProgress.phase === "extracting"
                                              ? 95
                                              : 100,
                                      ),
                                    )}%`,
                                  }}
                                />
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Tab 3: Local install & Dev Hot-Reload */}
          {tab === "dev" && (
            <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable] p-5 flex flex-col gap-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2.5">
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-vx-ink">
                    <PackagePlus className="w-4 h-4 text-vx-studio" />
                    安装本地 .vpkg 插件包
                  </div>
                  <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                    支持将任意 <code className="vx-mono text-vx-ink">.vpkg</code>{" "}
                    文件直接拖放至 Vexel 主窗口任意区域，或点击下方选择文件进行零编译热安装。
                  </p>
                  <Button variant="primary" size="sm" onClick={() => void handlePickVpkg()}>
                    选择 .vpkg 文件安装
                  </Button>
                </div>

                <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2.5">
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-vx-ink">
                    <FolderCode className="w-4 h-4 text-vx-studio" />
                    本地开发目录直连（热重载）
                  </div>
                  <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                    直接挂载含 <code className="vx-mono text-vx-ink">manifest.json</code>{" "}
                    的插件源码目录（不复制文件，卸载时绝不删源码），修改代码后点击「热重载」立即生效。
                  </p>
                  <Button variant="secondary" size="sm" onClick={() => void handlePickDevDir()}>
                    选择插件开发目录
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {pendingInstall && (
        <PermissionDialog
          open
          pluginName={pendingInstall.manifest.name}
          pluginId={pendingInstall.manifest.id}
          tierLabel={
            pendingInstall.manifest.tier === "external_bridge"
              ? "Tier 2 Sidecar Bridge (.vpkg)"
              : "Tier 1 ESM (.vpkg)"
          }
          apiVersion={pendingInstall.manifest.apiVersion}
          permissions={pendingInstall.manifest.capabilities.map((cap) => ({
            capability: cap,
            description: CAP_DESCRIPTIONS[cap]?.desc ?? "插件声明的系统能力",
            risk: CAP_DESCRIPTIONS[cap]?.risk ?? "scoped",
          }))}
          onCancel={() => setPendingInstall(null)}
          onApprove={() => void handleApproveInstall()}
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingUninstall)}
        title="确认卸载外部插件"
        description={
          pendingUninstall ? (
            <span>
              即将停用并卸载插件 <strong className="text-vx-ink">{pendingUninstall.name}</strong>
              （<code className="vx-mono text-vx-ink">{pendingUninstall.id}</code>
              ）。本地源码开发目录不会被删除，但已安装缓存与运行槽位将被清理。
            </span>
          ) : null
        }
        confirmText="确认卸载"
        danger
        busy={Boolean(pendingUninstall && busyId === pendingUninstall.id)}
        onCancel={() => setPendingUninstall(null)}
        onConfirm={async () => {
          if (!pendingUninstall) return;
          const targetId = pendingUninstall.id;
          setBusyId(targetId);
          try {
            await uninstallPlugin(targetId);
            await refreshSidecars();
            setPendingUninstall(null);
          } finally {
            setBusyId(null);
          }
        }}
      />
    </>
  );
}
