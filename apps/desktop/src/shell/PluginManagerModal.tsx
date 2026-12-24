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
  Checkbox,
  ConfirmDialog,
  Input,
  PermissionDialog,
  SegmentedControl,
  StatusPill,
  type PermissionItem,
} from "@vexel/ui-kit";
import type { Capability, PluginManifest, TranslationParams } from "@vexel/sdk";
import {
  hostApi,
  type MarketplaceIndex,
  type MarketplacePluginItem,
  type PluginInstallProgressEvent,
  type SidecarRuntimeStatus,
} from "../runtime/hostApi";
import { useHostI18n } from "../runtime/i18nStore";
import { usePluginManager } from "../runtime/pluginLoader";
import { useUpdateStore } from "../runtime/updateStore";
import { useToastStore } from "./toastStore";

const CAP_RISK: Record<Capability, PermissionItem["risk"]> = {
  "assets:read": "low",
  "fs:workspace-read": "scoped",
  "fs:workspace-write": "high",
  "storage:plugin-kv": "low",
  "image:primitives": "low",
  "clipboard:write": "low",
  "http:fetch": "scoped",
  "process:sidecar": "high",
  "ui:toast": "low",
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

function isPrereleaseVersion(raw: string): boolean {
  const clean = raw.trim().replace(/^[vV]/, "").split("+")[0] ?? "";
  const idx = clean.indexOf("-");
  return idx >= 0 && clean.slice(idx + 1).trim().length > 0;
}

function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^[vV]/, "").split("+")[0] ?? "";
    if (!clean) return null;
    const dash = clean.indexOf("-");
    const core = dash >= 0 ? clean.slice(0, dash) : clean;
    const preRaw = dash >= 0 ? clean.slice(dash + 1) : "";
    const parts = core.split(".");
    const major = Number(parts[0]);
    const minor = Number(parts[1] ?? "0");
    const patch = Number(parts[2] ?? "0");
    if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
      return null;
    }
    const pre = preRaw ? preRaw.split(".").filter(Boolean) : [];
    return { major, minor, patch, pre };
  };
  const va = parse(a);
  const vb = parse(b);
  if (!va || !vb) return a.localeCompare(b);
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  if (va.pre.length === 0 && vb.pre.length === 0) return 0;
  if (va.pre.length === 0) return 1;
  if (vb.pre.length === 0) return -1;
  const len = Math.min(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = va.pre[i];
    const ib = vb.pre[i];
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return va.pre.length - vb.pre.length;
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
  const { locale, t, formatError, resolveManifest } = useHostI18n();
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
  const includePluginPrerelease = useUpdateStore((s) => s.includePluginPrerelease);
  const setIncludePluginPrerelease = useUpdateStore((s) => s.setIncludePluginPrerelease);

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

  const phaseShortLabel = (phase: PluginInstallProgressEvent["phase"]): string =>
    t(`plugins.phase.${phase}`, undefined, phase);

  const resolveProgressMessage = (prog: PluginInstallProgressEvent): string =>
    prog.messageKey
      ? t(
          prog.messageKey,
          (prog.messageParams ?? undefined) as TranslationParams | undefined,
          prog.message,
        )
      : prog.message;

  const resolveMarketItem = (item: MarketplacePluginItem) => {
    const localized = item.i18n?.[locale];
    return {
      name: localized?.name || item.name,
      description: localized?.description || item.description,
      tags: localized?.tags ?? item.tags,
    };
  };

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
      if (pendingUninstall) return;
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
      .catch((err) =>
        pushToast("error", t("plugins.dropParseFailed", { error: formatError(err) })),
      );
  }, [open, droppedVpkgPath, onConsumedDrop, pushToast, t, formatError]);

  const handleFetchMarketplace = useCallback(
    async (overrideUrl?: string, quiet = false, overrideIncludePre?: boolean) => {
      const target = (overrideUrl ?? indexUrl).trim();
      const withPre = overrideIncludePre ?? includePluginPrerelease;
      if (!target) {
        if (!quiet) pushToast("error", t("plugins.indexUrlRequired"));
        return;
      }
      setLoadingMarket(true);
      try {
        localStorage.setItem("vexel.marketplace.indexUrl", target);
        const data = await hostApi.fetchMarketplaceIndex(target, withPre);
        setMarketplace(data);
        if (!quiet) {
          pushToast(
            "success",
            t("plugins.indexFetchedToast", { name: data.name, count: data.plugins.length }),
          );
        }
      } catch (err) {
        pushToast("error", formatError(err));
      } finally {
        setLoadingMarket(false);
      }
    },
    [indexUrl, includePluginPrerelease, pushToast, t, formatError],
  );

  useEffect(() => {
    if (!open) {
      autoFetchedRef.current = false;
      return;
    }
    if (tab !== "marketplace" || loadingMarket) return;
    if (
      marketplace &&
      marketplace.includePrerelease !== undefined &&
      marketplace.includePrerelease !== includePluginPrerelease
    ) {
      void handleFetchMarketplace(undefined, true, includePluginPrerelease);
      return;
    }
    if (marketplace || autoFetchedRef.current) return;
    if (indexUrl.trim()) {
      autoFetchedRef.current = true;
      void handleFetchMarketplace(undefined, true, includePluginPrerelease);
    }
  }, [
    open,
    tab,
    marketplace,
    loadingMarket,
    indexUrl,
    includePluginPrerelease,
    handleFetchMarketplace,
  ]);

  if (!open) return null;

  const handlePickVpkg = async () => {
    try {
      const path = await hostApi.pickVpkgFile(t("dialog.pickVpkg"));
      if (!path) return;
      const manifest = await hostApi.inspectVpkg(path);
      setPendingInstall({ mode: "vpkg", path, manifest });
    } catch (err) {
      pushToast("error", formatError(err));
    }
  };

  const handlePickDevDir = async () => {
    try {
      const dir = await hostApi.pickFolder(t("dialog.pickDevPluginDir"));
      if (!dir) return;
      const manifest = await hostApi.inspectDevPlugin(dir);
      setPendingInstall({ mode: "dev", dirPath: dir, manifest });
    } catch (err) {
      pushToast("error", formatError(err));
    }
  };

  const handlePickLocalIndex = async () => {
    const files = await hostApi.pickFiles(t("dialog.pickLocalIndex"), false);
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
    const loc = resolveMarketItem(item);
    const manifest: PluginManifest = {
      id: item.id,
      name: loc.name,
      version: item.version,
      apiVersion: "1.0",
      tier,
      author: item.author,
      description: loc.description,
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

    const displayName = resolveManifest(job.manifest, "name", job.manifest.name);
    const installId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    activeInstallIdRef.current = installId;
    activeInstallNameRef.current = displayName;

    const initialPhase: PluginInstallProgressEvent["phase"] =
      job.mode === "url" ? "downloading" : "extracting";
    const initialKey =
      job.mode === "url"
        ? "pluginInstall.connecting"
        : job.mode === "vpkg"
          ? "pluginInstall.extractingLocal"
          : "pluginInstall.mountingDev";
    setInstallProgress({
      installId,
      pluginId: job.manifest.id,
      pluginName: displayName,
      phase: initialPhase,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      bytesPerSec: 0,
      message: t(initialKey),
      messageKey: initialKey,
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
                    message: t("pluginInstall.activating", { name: displayName }),
                    messageKey: "pluginInstall.activating",
                    messageParams: { name: displayName },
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
      pushToast("error", t("plugins.installFailed", { error: formatError(err) }));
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
            <div className="flex items-center gap-2.5 min-w-0">
              <Blocks className="w-4 h-4 text-vx-studio shrink-0" />
              <div className="min-w-0">
                <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                  {t("plugins.title")}
                </h2>
                <p className="text-[11px] text-vx-ink-muted truncate">
                  {t("plugins.subtitle")}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <SegmentedControl
                value={tab}
                onChange={setTab}
                options={[
                  { value: "installed", label: t("plugins.tabInstalled", { count: records.length }) },
                  { value: "marketplace", label: t("plugins.tabMarketplace") },
                  { value: "dev", label: t("plugins.tabDev") },
                ]}
              />
              <button
                type="button"
                onClick={onClose}
                aria-label={t("plugins.closeAria")}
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
                  <span className="text-vx-ink-soft truncate">
                    {resolveProgressMessage(installProgress)}
                  </span>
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
                const pluginName = resolveManifest(rec.manifest, "name", rec.manifest.name);
                const pluginDesc = resolveManifest(
                  rec.manifest,
                  "description",
                  rec.manifest.description ?? "",
                );
                const tierLabel =
                  rec.manifest.tier === "built_in"
                    ? t("plugins.tierBuiltIn")
                    : rec.manifest.tier === "external_esm"
                      ? t("plugins.tierEsm")
                      : t("plugins.tierBridge");

                return (
                  <div
                    key={id}
                    className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col gap-2.5"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-semibold text-vx-ink">
                            {pluginName}
                          </span>
                          <span className="vx-mono text-[10.5px] px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-soft">
                            {tierLabel}
                          </span>
                          <span className="vx-mono text-[10.5px] text-vx-ink-muted">
                            v{rec.manifest.version} · {id}
                          </span>
                          {isPrereleaseVersion(rec.manifest.version) && (
                            <StatusPill tone="pending">{t("updater.prereleaseBadge")}</StatusPill>
                          )}
                        </div>
                        {pluginDesc && (
                          <p className="text-[11.5px] text-vx-ink-soft mt-1">{pluginDesc}</p>
                        )}
                        {sc && (
                          <div className="mt-1.5 inline-flex items-center gap-2 text-[10.5px] vx-mono text-[#6ee7b7]">
                            <Cpu className="w-3 h-3" />
                            <span>
                              {t("plugins.sidecarStatus", {
                                pid: sc.pid ?? "-",
                                protocol: sc.protocol,
                                calls: sc.totalCalls,
                                idle: sc.idleSecs,
                                timeout: sc.idleTimeoutSec,
                              })}
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                await hostApi.stopSidecar(id);
                                await refreshSidecars();
                                pushToast("info", t("plugins.stoppedSidecarToast", { id }));
                              }}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] bg-white/[0.06] text-vx-ink-soft hover:text-vx-ink cursor-pointer transition-colors duration-120"
                            >
                              <Square className="w-2.5 h-2.5" /> {t("plugins.stopSidecar")}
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
                            ? t("plugins.statusActive")
                            : status === "error"
                              ? t("plugins.statusError")
                              : status === "lazy"
                                ? t("plugins.statusLazy")
                                : t("plugins.statusInactive")}
                        </StatusPill>

                        {rec.manifest.tier !== "built_in" && rec.enabled && (
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<RefreshCw className="w-3 h-3" />}
                            onClick={() => void reloadPlugin(id)}
                          >
                            {t("plugins.hotReload")}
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
                          {rec.enabled ? t("plugins.disable") : t("plugins.enable")}
                        </Button>

                        {rec.manifest.tier !== "built_in" && (
                          <Button
                            variant="danger"
                            size="sm"
                            icon={<Trash2 className="w-3 h-3" />}
                            onClick={() =>
                              setPendingUninstall({ id, name: pluginName })
                            }
                          >
                            {t("plugins.uninstall")}
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-vx-line">
                      <ShieldCheck className="w-3.5 h-3.5 text-vx-ink-muted mr-0.5" />
                      {rec.manifest.capabilities.length === 0 ? (
                        <span className="text-[11px] text-vx-ink-muted">
                          {t("plugins.noCapabilities")}
                        </span>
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
                    {t("plugins.defaultSource")}
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={() => void handlePickLocalIndex()}>
                  {t("plugins.pickLocalIndex")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={loadingMarket}
                  onClick={() => void handleFetchMarketplace()}
                >
                  {loadingMarket ? t("plugins.fetchingIndex") : t("plugins.fetchIndex")}
                </Button>
              </div>

              <div className="flex items-center justify-between gap-3 flex-wrap shrink-0 rounded-[7px] border border-vx-line bg-vx-surface/65 px-3 py-2">
                <Checkbox
                  checked={includePluginPrerelease}
                  disabled={loadingMarket}
                  label={t("plugins.includePrerelease")}
                  onChange={(checked) => {
                    setIncludePluginPrerelease(checked);
                    if (indexUrl.trim()) {
                      void handleFetchMarketplace(indexUrl, true, checked);
                    }
                  }}
                />
                {marketplace && (marketplace.prereleaseCount ?? 0) > 0 ? (
                  <StatusPill tone={includePluginPrerelease ? "pending" : "neutral"}>
                    {t("plugins.prereleaseCountBadge", {
                      count: marketplace.prereleaseCount ?? 0,
                    })}
                  </StatusPill>
                ) : (
                  marketplace &&
                  includePluginPrerelease && (
                    <span className="text-[11px] text-vx-ink-muted">
                      {t("plugins.noPrereleasesInIndex")}
                    </span>
                  )
                )}
              </div>

              {!marketplace ? (
                <div className="rounded-[8px] border border-dashed border-vx-line p-8 text-center text-[12px] text-vx-ink-muted">
                  {t("plugins.marketHintBefore")}
                  <code className="vx-mono text-vx-ink">examples/dist/marketplace-index.json</code>
                  {t("plugins.marketHintAfter")}
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  <div className="text-[11.5px] text-vx-ink-soft flex items-center justify-between">
                    <span>{marketplace.name}</span>
                    <span className="vx-mono text-vx-ink-muted">{marketplace.updatedAt}</span>
                  </div>
                  {marketplace.plugins.map((item) => {
                    const loc = resolveMarketItem(item);
                    const isPre = Boolean(item.prerelease || isPrereleaseVersion(item.version));
                    const installedRec = records.find((r) => r.manifest.id === item.id);
                    const verCmp = installedRec
                      ? compareSemver(item.version, installedRec.manifest.version)
                      : 0;
                    const hasUpdate = Boolean(installedRec && verCmp > 0);
                    const isUpToDate = Boolean(installedRec && verCmp === 0);
                    const isDowngrade = Boolean(installedRec && verCmp < 0);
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
                                {loc.name}
                              </span>
                              <span className="vx-mono text-[10.5px] text-vx-ink-muted">
                                v{item.version} · {item.id}
                              </span>
                              {isPre && (
                                <StatusPill tone="pending">{t("updater.prereleaseBadge")}</StatusPill>
                              )}
                              {isPre && item.stableVersion && (
                                <span className="vx-mono text-[10px] text-vx-ink-muted">
                                  {t("plugins.stableVersionHint", { version: item.stableVersion })}
                                </span>
                              )}
                              {!includePluginPrerelease && item.availablePrereleaseVersion && (
                                <StatusPill tone="neutral">
                                  {t("plugins.prereleaseAvailableHint", {
                                    version: item.availablePrereleaseVersion,
                                  })}
                                </StatusPill>
                              )}
                              {hasUpdate && installedRec && (
                                <StatusPill tone="pending">
                                  {t("plugins.installedUpgradable", {
                                    version: installedRec.manifest.version,
                                  })}
                                </StatusPill>
                              )}
                              {isDowngrade && installedRec && (
                                <StatusPill tone="neutral">
                                  {t("plugins.installedNewer", {
                                    version: installedRec.manifest.version,
                                  })}
                                </StatusPill>
                              )}
                              {isUpToDate && (
                                <StatusPill tone="approved">{t("plugins.upToDate")}</StatusPill>
                              )}
                              {loc.tags.map((tag) => (
                                <StatusPill key={tag} tone="neutral">
                                  {tag}
                                </StatusPill>
                              ))}
                            </div>
                            <p className="text-[11.5px] text-vx-ink-soft mt-1">{loc.description}</p>
                            {item.releaseNotes && (
                              <p className="text-[11px] text-vx-ink-muted mt-1 vx-mono">
                                {item.releaseNotes}
                              </p>
                            )}
                          </div>
                          <Button
                            size="sm"
                            variant={
                              hasUpdate
                                ? "studio"
                                : isUpToDate || isDowngrade
                                  ? "secondary"
                                  : "primary"
                            }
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
                                ? t("plugins.downloadingPct", {
                                    percent: installProgress.percent.toFixed(0),
                                  })
                                : t("plugins.phaseWithEllipsis", {
                                    phase: phaseShortLabel(installProgress.phase),
                                  })
                              : hasUpdate
                                ? t("plugins.upgradeTo", { version: item.version })
                                : isDowngrade
                                  ? t("plugins.switchToVersion", { version: item.version })
                                  : isUpToDate
                                    ? t("plugins.reinstall")
                                    : t("plugins.reviewAndInstall")}
                          </Button>
                        </div>

                        {isInstallingThis && installProgress && (
                          <div className="flex flex-col gap-1 pt-1 border-t border-vx-line">
                            <div className="flex items-center justify-between text-[10.5px] vx-mono text-vx-ink-muted">
                              <span>{resolveProgressMessage(installProgress)}</span>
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
                    {t("plugins.localVpkgTitle")}
                  </div>
                  <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                    {t("plugins.localVpkgDescBefore")}
                    <code className="vx-mono text-vx-ink">.vpkg</code>
                    {t("plugins.localVpkgDescAfter")}
                  </p>
                  <Button variant="primary" size="sm" onClick={() => void handlePickVpkg()}>
                    {t("plugins.pickVpkgBtn")}
                  </Button>
                </div>

                <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-2.5">
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-vx-ink">
                    <FolderCode className="w-4 h-4 text-vx-studio" />
                    {t("plugins.devDirTitle")}
                  </div>
                  <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">
                    {t("plugins.devDirDescBefore")}
                    <code className="vx-mono text-vx-ink">manifest.json</code>
                    {t("plugins.devDirDescAfter")}
                  </p>
                  <Button variant="secondary" size="sm" onClick={() => void handlePickDevDir()}>
                    {t("plugins.pickDevDirBtn")}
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
          pluginName={resolveManifest(
            pendingInstall.manifest,
            "name",
            pendingInstall.manifest.name,
          )}
          pluginId={pendingInstall.manifest.id}
          tierLabel={
            pendingInstall.manifest.tier === "external_bridge"
              ? t("plugins.tierBridgeDialog")
              : t("plugins.tierEsmDialog")
          }
          apiVersion={pendingInstall.manifest.apiVersion}
          permissions={pendingInstall.manifest.capabilities.map((cap) => ({
            capability: cap,
            description: t(`plugins.caps.${cap}`, undefined, t("plugins.capFallback")),
            risk: CAP_RISK[cap] ?? "scoped",
          }))}
          onCancel={() => setPendingInstall(null)}
          onApprove={() => void handleApproveInstall()}
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingUninstall)}
        title={t("plugins.confirmUninstallTitle")}
        description={
          pendingUninstall ? (
            <span>
              {t("plugins.confirmUninstallBefore")}
              <strong className="text-vx-ink">{pendingUninstall.name}</strong> (
              <code className="vx-mono text-vx-ink">{pendingUninstall.id}</code>)
              {t("plugins.confirmUninstallAfter")}
            </span>
          ) : null
        }
        confirmText={t("plugins.confirmUninstallBtn")}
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
