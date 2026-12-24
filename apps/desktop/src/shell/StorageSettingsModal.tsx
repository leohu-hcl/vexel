import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDownToLine,
  Blocks,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  ExternalLink,
  FolderOpen,
  Globe,
  Info,
  Keyboard,
  Loader2,
  RefreshCw,
  Rocket,
  RotateCcw,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Button, Checkbox, ConfirmDialog, Input, Kbd, Select, StatusPill } from "@vexel/ui-kit";
import type {
  StorageContributorAction,
  StorageContributorReport,
  TranslationParams,
} from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";
import { hostApi, isTauriEnv, type StorageInfo } from "../runtime/hostApi";
import { useHostI18n, useLocaleStore } from "../runtime/i18nStore";
import { PluginErrorBoundary } from "../runtime/PluginErrorBoundary";
import { usePluginManager } from "../runtime/pluginLoader";
import { useUpdateStore } from "../runtime/updateStore";
import { useWorkspaceStore, type SettingsTab } from "../runtime/workspaceStore";
import { useDockLayoutStore } from "./dock/dockLayoutStore";
import { useToastStore } from "./toastStore";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function isDirectInstaller(fileName?: string | null): boolean {
  if (!fileName) return false;
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith(".exe") ||
    lower.endsWith(".msi") ||
    lower.endsWith(".dmg") ||
    lower.endsWith(".deb")
  );
}

interface PendingContributorAction {
  contributor: StorageContributorReport;
  action: StorageContributorAction;
}

export function StorageSettingsModal({
  open,
  onClose,
  onDisablePlugin,
  onOpenPluginManager,
}: {
  open: boolean;
  onClose: () => void;
  onDisablePlugin?: (pluginId: string) => void;
  onOpenPluginManager?: () => void;
}) {
  const { locale, preference, envOverride, supportedLocales, t, formatDate, formatError } =
    useHostI18n();
  const setLocalePreference = useLocaleStore((s) => s.setLocalePreference);
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);
  const scope = useWorkspaceStore((s) => s.settingsScope);
  const setScope = useWorkspaceStore((s) => s.setSettingsScope);
  const dockLocked = useDockLayoutStore((s) => s.locked);
  const setDockLocked = useDockLayoutStore((s) => s.setLocked);
  const resetDockLayout = useDockLayoutStore((s) => s.resetToDefault);
  const pushToast = useToastStore((s) => s.push);
  const allSettingsSections = useContributionRegistry((s) => s.settingsSections);

  const {
    currentVersion,
    checking: updateChecking,
    updateInfo,
    checkError: updateCheckError,
    skippedVersion,
    includePrerelease,
    includePluginPrerelease,
    autoCheckUpdates,
    lastCheckedAt,
    downloading: updateDownloading,
    progress: updateProgress,
    downloadedFile,
    downloadError: updateDownloadError,
    setIncludePrerelease,
    setIncludePluginPrerelease,
    setAutoCheckUpdates,
    checkForUpdates,
    skipVersion,
    clearSkippedVersion,
    startDownload,
    installDownloaded,
  } = useUpdateStore();

  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [targetDir, setTargetDir] = useState("");
  const [migrateExisting, setMigrateExisting] = useState(true);
  const [savingDir, setSavingDir] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [savingLocale, setSavingLocale] = useState(false);
  const [runningActionKey, setRunningActionKey] = useState<string | null>(null);
  const [busySectionKeys, setBusySectionKeys] = useState<string[]>([]);
  const [expandedResiduals, setExpandedResiduals] = useState<Record<string, boolean>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingContributorAction | null>(null);

  const activePluginCount = useMemo(
    () => Object.values(pluginStatuses).filter((st) => st === "active").length,
    [pluginStatuses],
  );

  const visibleGeneralSections = useMemo(
    () =>
      allSettingsSections.filter(
        (entry) =>
          entry.item.scope === "general" &&
          (entry.item.when ? entry.item.when(info) : true),
      ),
    [allSettingsSections, info],
  );

  const visibleStorageSections = useMemo(
    () =>
      allSettingsSections.filter(
        (entry) =>
          entry.item.scope === "storage" &&
          (entry.item.when ? entry.item.when(info) : true),
      ),
    [allSettingsSections, info],
  );

  const claimedContributorIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of visibleStorageSections) {
      for (const tag of entry.item.handles ?? []) {
        ids.add(tag);
      }
    }
    return ids;
  }, [visibleStorageSections]);

  const contributorMetrics = useMemo(() => {
    if (!info) return [];
    return info.contributors.flatMap((contributor) =>
      (contributor.metrics ?? []).map((metric) => ({ contributor, metric })),
    );
  }, [info]);

  const unclaimedResiduals = useMemo(() => {
    if (!info) return [];
    return info.contributors.filter(
      (c) => c.hasResidualData && !claimedContributorIds.has(c.id),
    );
  }, [info, claimedContributorIds]);

  const updatePluginBusy = useCallback((sectionKey: string, nextBusy: boolean) => {
    setBusySectionKeys((prev) => {
      const exists = prev.includes(sectionKey);
      if (nextBusy && !exists) return [...prev, sectionKey];
      if (!nextBusy && exists) return prev.filter((k) => k !== sectionKey);
      return prev;
    });
  }, []);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hostApi.getStorageInfo();
      setInfo(res);
      setTargetDir(res.configuredDataDir ?? res.currentDataDir);
    } catch (err) {
      pushToast("error", t("settings.loadInfoFailed", { error: formatError(err) }));
    } finally {
      setLoading(false);
    }
  }, [pushToast, t, formatError]);

  useEffect(() => {
    if (!open) return;
    setExpandedResiduals({});
    setPendingConfirm(null);
    void loadInfo();
  }, [open, loadInfo]);

  const pluginBusy = busySectionKeys.length > 0;
  const busy =
    savingDir ||
    clearingCache ||
    savingLocale ||
    updateDownloading ||
    runningActionKey !== null ||
    pluginBusy;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (pendingConfirm || busy) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pendingConfirm, busy, onClose]);

  if (!open) return null;

  const activeManifests = pluginRecords
    .filter((rec) => rec.enabled && pluginStatuses[rec.manifest.id] === "active")
    .map((rec) => rec.manifest);

  const currentLocaleLabel =
    supportedLocales.find((l) => l.code === locale)?.nativeName ?? locale;

  const hasUpdate = Boolean(updateInfo?.hasUpdate);
  const hasVisibleUpdate = Boolean(
    updateInfo?.hasUpdate && updateInfo.latestVersion !== skippedVersion,
  );
  const canDownloadInApp = Boolean(updateInfo?.assetUrl && updateInfo?.assetName);
  const directInstaller = isDirectInstaller(downloadedFile?.fileName ?? updateInfo?.assetName);

  const fmtDate = (iso?: string | null) =>
    iso
      ? formatDate(iso, {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "";

  const progressText = updateProgress?.messageKey
    ? t(
        updateProgress.messageKey,
        (updateProgress.messageParams ?? undefined) as TranslationParams | undefined,
        updateProgress.message,
      )
    : updateProgress?.message || t("updater.downloadingDefault");

  const handleChangeLanguage = async (nextPref: string) => {
    setSavingLocale(true);
    try {
      await setLocalePreference(nextPref, activeManifests);
      const nextLabel =
        nextPref === "system"
          ? t("settings.languageSystem", { locale: currentLocaleLabel })
          : (supportedLocales.find((l) => l.code === nextPref)?.nativeName ?? nextPref);
      pushToast("success", t("settings.languageChangedToast", { label: nextLabel }));
    } catch (err) {
      pushToast("error", t("settings.languageChangeFailed", { error: formatError(err) }));
    } finally {
      setSavingLocale(false);
    }
  };

  const handlePickDir = async () => {
    const picked = await hostApi.pickFolder(t("dialog.pickDataDir"));
    if (picked) {
      setTargetDir(picked);
    }
  };

  const handleSaveDataDir = async (overridePath?: string | null) => {
    const nextPath = overridePath !== undefined ? overridePath : targetDir.trim() || null;
    setSavingDir(true);
    try {
      const res = await hostApi.setDataDir(nextPath, migrateExisting);
      setInfo(res.storageInfo);
      setTargetDir(res.storageInfo.configuredDataDir ?? res.storageInfo.currentDataDir);
      if (res.copiedFiles > 0 || res.skippedFiles > 0) {
        const skippedPart =
          res.skippedFiles > 0
            ? t("settings.migratedSkippedPart", { skippedFiles: res.skippedFiles })
            : "";
        pushToast(
          "success",
          t("settings.migratedToast", {
            copiedFiles: res.copiedFiles,
            copiedSize: formatBytes(res.copiedBytes),
            skippedPart,
          }),
        );
      } else if (res.restartRequired) {
        pushToast("success", t("settings.savedDirRestartToast"));
      } else {
        pushToast("info", t("settings.dirUnchangedToast"));
      }
    } catch (err) {
      pushToast("error", t("settings.saveDirFailed", { error: formatError(err) }));
    } finally {
      setSavingDir(false);
    }
  };

  const handleClearMediaCache = async () => {
    setClearingCache(true);
    try {
      const rep = await hostApi.clearMediaCache();
      pushToast(
        "success",
        t("settings.clearedCacheToast", {
          count: rep.removedFiles,
          size: formatBytes(rep.reclaimedBytes),
        }),
      );
      await loadInfo();
    } catch (err) {
      pushToast("error", t("settings.clearCacheFailed", { error: formatError(err) }));
    } finally {
      setClearingCache(false);
    }
  };

  const executeContributorAction = async (contributorId: string, actionId: string) => {
    const key = `${contributorId}:${actionId}`;
    setPendingConfirm(null);
    setRunningActionKey(key);
    try {
      const res = await hostApi.runStorageAction(contributorId, actionId);
      const tone = res?.tone ?? "success";
      pushToast(tone, res?.message ?? t("settings.storageActionDone"));
      await loadInfo();
    } catch (err) {
      pushToast("error", t("settings.storageActionFailed", { error: formatError(err) }));
    } finally {
      setRunningActionKey(null);
    }
  };

  const handleOpenReleasePage = () => {
    const url = updateInfo?.releaseUrl || "https://github.com/leohu-hcl/vexel/releases";
    void hostApi.openExternalUrl(url).catch((err) => {
      pushToast("error", t("updater.openReleaseFailed", { error: formatError(err) }));
    });
  };

  const handleInstallUpdate = async () => {
    try {
      await installDownloaded();
      if (directInstaller) {
        pushToast("success", t("updater.installerStartedToast"));
      } else {
        pushToast("info", t("updater.packageRevealedToast"));
      }
    } catch (err) {
      pushToast("error", t("updater.launchInstallerFailed", { error: formatError(err) }));
    }
  };

  const handleRevealDownloaded = async () => {
    if (!downloadedFile) return;
    try {
      await hostApi.revealPath(downloadedFile.filePath);
    } catch (err) {
      pushToast("error", t("updater.revealFileFailed", { error: formatError(err) }));
    }
  };

  const navItems: {
    id: SettingsTab;
    label: string;
    icon: typeof SlidersHorizontal;
    dot?: "warn" | "ok";
  }[] = [
    { id: "general", label: t("settings.tabGeneral"), icon: SlidersHorizontal },
    {
      id: "storage",
      label: t("settings.tabStorage"),
      icon: Database,
      dot: info?.restartRequired ? "warn" : undefined,
    },
    {
      id: "about",
      label: t("settings.tabAbout"),
      icon: Sparkles,
      dot: hasVisibleUpdate ? "ok" : undefined,
    },
  ];

  const shortcutItems = [
    { keys: ["Ctrl", "K"], label: t("settings.shortcutPalette") },
    { keys: ["Shift", "Space"], label: t("settings.shortcutMaximizePanel") },
    { keys: ["Ctrl", "\\"], label: t("settings.shortcutInspector") },
    { keys: ["Ctrl", "O"], label: t("settings.shortcutOpenFolder") },
    { keys: ["←", "→"], label: t("settings.shortcutStepAsset") },
    { keys: ["Esc"], label: t("settings.shortcutDismiss") },
  ];

  const displayVersion = currentVersion || "2.2.0";

  return (
    <>
      <div
        className="fixed inset-0 z-[82] bg-black/65 flex items-center justify-center p-4"
        onPointerDown={() => {
          if (!busy) onClose();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("settings.title")}
          onPointerDown={(e) => e.stopPropagation()}
          className="w-full max-w-[820px] h-[min(660px,84vh)] flex flex-col rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_64px_rgba(0,0,0,0.62)] overflow-hidden"
        >
          {/* Header */}
          <div className="h-[54px] px-5 border-b border-vx-line flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <Settings className="w-4 h-4 text-vx-studio shrink-0" />
              <div className="min-w-0">
                <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                  {t("settings.title")}
                </h2>
                <p className="text-[11px] text-vx-ink-muted truncate">
                  {t("settings.subtitle")}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {scope === "storage" && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={loading || busy}
                  icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />}
                  onClick={() => void loadInfo()}
                >
                  {t("common.refresh")}
                </Button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                aria-label={t("settings.closeAria")}
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Fixed-Size 2-Column Body */}
          <div className="flex-1 min-h-0 flex">
            {/* Left Navigation Sidebar */}
            <aside className="w-[192px] shrink-0 border-r border-vx-line bg-vx-ground/45 p-2.5 flex flex-col justify-between gap-3">
              <nav className="flex flex-col gap-1">
                {navItems.map((item) => {
                  const Icon = item.icon;
                  const active = scope === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setScope(item.id)}
                      className={`w-full h-9 px-2.5 rounded-[7px] flex items-center justify-between gap-2 text-[12px] cursor-pointer transition-colors duration-120 ${
                        active
                          ? "bg-white/[0.08] text-vx-ink font-medium shadow-[inset_2px_0_0_var(--vx-studio)]"
                          : "text-vx-ink-soft hover:bg-white/[0.04] hover:text-vx-ink"
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <Icon
                          className={`w-3.5 h-3.5 shrink-0 ${
                            active ? "text-vx-studio" : "text-vx-ink-muted"
                          }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      {item.dot === "ok" && (
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                      )}
                      {item.dot === "warn" && (
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </nav>

              <div className="pt-2.5 border-t border-vx-line flex flex-col gap-2 px-1">
                <div className="flex items-center justify-between text-[11px] vx-mono text-vx-ink-muted">
                  <span>Vexel</span>
                  <span>v{displayVersion}</span>
                </div>
                {onOpenPluginManager && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onOpenPluginManager}
                    className="w-full h-7 px-2 rounded-[6px] border border-vx-line bg-vx-surface hover:bg-vx-elevated text-[11px] text-vx-ink-soft hover:text-vx-ink inline-flex items-center justify-between gap-1.5 cursor-pointer transition-colors disabled:opacity-40"
                  >
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <Blocks className="w-3 h-3 text-vx-studio shrink-0" />
                      <span className="truncate">{t("settings.sidebarPluginsLink")}</span>
                    </span>
                    <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                      {activePluginCount}/{pluginRecords.length}
                    </span>
                  </button>
                )}
              </div>
            </aside>

            {/* Right Scrollable Content Area */}
            <div className="flex-1 min-w-0 overflow-y-auto p-5 flex flex-col gap-4">
              {scope === "general" && (
                <>
                  <div>
                    <h3 className="text-[13px] font-semibold text-vx-ink">
                      {t("settings.generalHeading")}
                    </h3>
                    <p className="text-[11px] text-vx-ink-muted mt-0.5">
                      {t("settings.generalSubheading")}
                    </p>
                  </div>

                  {envOverride && (
                    <div className="rounded-[8px] border border-vx-studio/40 bg-vx-studio/10 px-3.5 py-2.5 text-[11.5px] text-vx-ink-soft">
                      {t("settings.languageEnvOverride", { value: envOverride })}
                    </div>
                  )}

                  {/* Card 1: Display Language */}
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-4 flex-wrap">
                      <div className="flex items-start gap-2.5 min-w-0 flex-1">
                        <Globe className="w-4 h-4 text-vx-studio shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-semibold text-vx-ink">
                            {t("settings.languageTitle")}
                          </div>
                          <p className="text-[11px] text-vx-ink-muted mt-0.5 leading-relaxed">
                            {t("settings.languageDesc")}
                          </p>
                        </div>
                      </div>
                      <div className="w-[230px] shrink-0">
                        <Select
                          value={preference}
                          disabled={busy || Boolean(envOverride)}
                          onChange={(e) => void handleChangeLanguage(e.target.value)}
                        >
                          <option value="system">
                            {t("settings.languageSystem", { locale: currentLocaleLabel })}
                          </option>
                          {supportedLocales.map((item) => (
                            <option key={item.code} value={item.code}>
                              {item.nativeName} ({item.code})
                            </option>
                          ))}
                        </Select>
                      </div>
                    </div>
                  </div>

                  {/* Card 2: Workbench Interface & Behavior */}
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface divide-y divide-vx-line">
                    <div className="px-4 py-3 flex items-center gap-2">
                      <SlidersHorizontal className="w-3.5 h-3.5 text-vx-studio shrink-0" />
                      <span className="text-[12.5px] font-semibold text-vx-ink">
                        {t("settings.interfaceCardTitle")}
                      </span>
                    </div>

                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-vx-ink">
                          {t("settings.layoutLockTitle")}
                        </div>
                        <p className="text-[11px] text-vx-ink-muted mt-0.5">
                          {t("settings.layoutLockDesc")}
                        </p>
                      </div>
                      <Checkbox checked={dockLocked} onChange={setDockLocked} />
                    </div>

                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-vx-ink">
                          {t("settings.layoutResetTitle")}
                        </div>
                        <p className="text-[11px] text-vx-ink-muted mt-0.5">
                          {t("settings.layoutResetDesc")}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RotateCcw className="w-3.5 h-3.5" />}
                        onClick={() => {
                          resetDockLayout();
                          pushToast("info", t("layout.toast.resetDone"));
                        }}
                      >
                        {t("settings.layoutResetBtn")}
                      </Button>
                    </div>

                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-vx-ink">
                          {t("settings.autoCheckUpdateTitle")}
                        </div>
                        <p className="text-[11px] text-vx-ink-muted mt-0.5">
                          {t("settings.autoCheckUpdateDesc")}
                        </p>
                      </div>
                      <Checkbox
                        checked={autoCheckUpdates}
                        onChange={setAutoCheckUpdates}
                      />
                    </div>

                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-vx-ink">
                          {t("settings.prereleaseToggleTitle")}
                        </div>
                        <p className="text-[11px] text-vx-ink-muted mt-0.5">
                          {t("settings.prereleaseToggleDesc")}
                        </p>
                      </div>
                      <Checkbox
                        checked={includePrerelease}
                        disabled={updateChecking || updateDownloading}
                        onChange={setIncludePrerelease}
                      />
                    </div>

                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-vx-ink">
                          {t("settings.pluginPrereleaseToggleTitle")}
                        </div>
                        <p className="text-[11px] text-vx-ink-muted mt-0.5">
                          {t("settings.pluginPrereleaseToggleDesc")}
                        </p>
                      </div>
                      <Checkbox
                        checked={includePluginPrerelease}
                        onChange={setIncludePluginPrerelease}
                      />
                    </div>
                  </div>

                  {/* Card 3: Keyboard Shortcuts Cheatsheet */}
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
                    <div className="flex items-center gap-2">
                      <Keyboard className="w-3.5 h-3.5 text-vx-studio shrink-0" />
                      <span className="text-[12.5px] font-semibold text-vx-ink">
                        {t("settings.shortcutsCardTitle")}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-2">
                      {shortcutItems.map((sc) => (
                        <div
                          key={sc.label}
                          className="flex items-center justify-between gap-2 py-1 border-b border-white/[0.04] last:border-b-0 text-[11.5px]"
                        >
                          <span className="text-vx-ink-soft truncate">{sc.label}</span>
                          <span className="inline-flex items-center gap-1 shrink-0">
                            {sc.keys.map((k) => (
                              <Kbd key={k}>{k}</Kbd>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Plugin Extension Slot: SettingsSection (scope: "general") */}
                  {visibleGeneralSections.map((entry) => {
                    const sectionKey = `${entry.pluginId}:${entry.item.id}`;
                    return (
                      <PluginErrorBoundary
                        key={sectionKey}
                        pluginId={entry.pluginId}
                        slotName={`settings:general:${entry.item.id}`}
                        onDisablePlugin={onDisablePlugin}
                      >
                        <entry.item.Component
                          scope="general"
                          storageInfo={info}
                          busy={busy}
                          setBusy={(nextBusy) => updatePluginBusy(sectionKey, nextBusy)}
                          refreshStorageInfo={loadInfo}
                        />
                      </PluginErrorBoundary>
                    );
                  })}
                </>
              )}

              {scope === "storage" && (
                <>
                  <div>
                    <h3 className="text-[13px] font-semibold text-vx-ink">
                      {t("settings.storageHeading")}
                    </h3>
                    <p className="text-[11px] text-vx-ink-muted mt-0.5">
                      {t("settings.storageSubheading")}
                    </p>
                  </div>

                  {info?.restartRequired && (
                    <div className="rounded-[8px] border border-vx-warn/45 bg-vx-warn/12 px-4 py-3 flex items-center justify-between gap-3">
                      <div className="flex items-start gap-2.5 text-[12px] text-[#fde68a]">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-medium">{t("settings.restartBannerTitle")}</div>
                          <div className="vx-mono text-[11px] opacity-85 mt-0.5 break-all">
                            {t("settings.restartNextDir", {
                              dir: info.configuredDataDir ?? info.defaultDataDir,
                            })}
                          </div>
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void hostApi.relaunchApp()}
                      >
                        {t("settings.restartNow")}
                      </Button>
                    </div>
                  )}

                  {info?.envOverride && (
                    <div className="rounded-[8px] border border-vx-studio/40 bg-vx-studio/10 px-3.5 py-2.5 text-[11.5px] text-vx-ink-soft">
                      {t("settings.envDataDirOverride", { value: info.envOverride })}
                    </div>
                  )}

                  {/* Host Base Section 1: Data directory & migration */}
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-[12.5px] font-semibold text-vx-ink">
                        {t("settings.dataDirTitle")}
                      </div>
                      {info && (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<FolderOpen className="w-3.5 h-3.5 text-vx-studio" />}
                          onClick={() => void hostApi.revealPath(info.currentDataDir)}
                        >
                          {t("settings.openCurrentDir")}
                        </Button>
                      )}
                    </div>

                    {info && (
                      <div className="text-[11px] vx-mono text-vx-ink-muted break-all">
                        {t("settings.currentRunningDir", { dir: info.currentDataDir })}
                      </div>
                    )}

                    <div className="flex items-center gap-2">
                      <Input
                        value={targetDir}
                        onChange={(e) => setTargetDir(e.target.value)}
                        disabled={busy}
                        placeholder={t("settings.dataDirPlaceholder")}
                        className="flex-1 vx-mono"
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        icon={<FolderOpen className="w-3.5 h-3.5" />}
                        onClick={() => void handlePickDir()}
                      >
                        {t("settings.chooseDir")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || !info}
                        title={t("settings.resetDefaultTitle", { dir: info?.defaultDataDir ?? "" })}
                        icon={<RotateCcw className="w-3.5 h-3.5" />}
                        onClick={() => {
                          if (info) setTargetDir(info.defaultDataDir);
                        }}
                      >
                        {t("common.default")}
                      </Button>
                    </div>

                    <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                      <Checkbox
                        checked={migrateExisting}
                        onChange={setMigrateExisting}
                        disabled={busy}
                        label={t("settings.migrateCheckbox")}
                      />
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy || !targetDir.trim()}
                        icon={
                          savingDir ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Database className="w-3.5 h-3.5" />
                          )
                        }
                        onClick={() => void handleSaveDataDir()}
                      >
                        {savingDir
                          ? t("settings.migratingBtn")
                          : migrateExisting
                            ? t("settings.saveAndMigrateBtn")
                            : t("settings.saveDirOnlyBtn")}
                      </Button>
                    </div>
                  </div>

                  {/* Host Base Section 2: Media cache + generic plugin-contributed cache metrics */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col justify-between gap-3">
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11.5px] font-medium text-vx-ink-soft">
                            {t("settings.mediaCacheTitle")}
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy || (info?.mediaCacheFiles ?? 0) === 0}
                            icon={
                              clearingCache ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Trash2 className="w-3 h-3" />
                              )
                            }
                            onClick={() => void handleClearMediaCache()}
                          >
                            {clearingCache ? t("settings.clearingBtn") : t("settings.clearCacheBtn")}
                          </Button>
                        </div>
                        <div className="text-[18px] font-semibold vx-mono text-vx-ink mt-1">
                          {info ? formatBytes(info.mediaCacheBytes) : "—"}
                        </div>
                        <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                          {info
                            ? t("settings.mediaCacheSub", { count: info.mediaCacheFiles })
                            : t("common.loading")}
                        </div>
                      </div>
                    </div>

                    {contributorMetrics.map(({ contributor, metric }) => {
                      const actionKey = metric.actionId
                        ? `${contributor.id}:${metric.actionId}`
                        : null;
                      const isRunning = actionKey !== null && runningActionKey === actionKey;
                      return (
                        <div
                          key={`${contributor.id}:${metric.id}`}
                          className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col justify-between gap-3"
                        >
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11.5px] font-medium text-vx-ink-soft">
                                {metric.label}
                              </span>
                              {metric.actionId && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy || Boolean(metric.actionDisabled)}
                                  icon={
                                    isRunning ? (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    ) : (
                                      <Trash2 className="w-3 h-3" />
                                    )
                                  }
                                  onClick={() =>
                                    void executeContributorAction(contributor.id, metric.actionId!)
                                  }
                                >
                                  {isRunning
                                    ? t("settings.clearingBtn")
                                    : metric.actionLabel || t("settings.clearShortBtn")}
                                </Button>
                              )}
                            </div>
                            <div className="text-[18px] font-semibold vx-mono text-vx-ink mt-1">
                              {formatBytes(metric.bytes)}
                            </div>
                            <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                              {metric.subtitle}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Plugin Extension Slot: SettingsSection (scope: "storage") */}
                  {visibleStorageSections.map((entry) => {
                    const sectionKey = `${entry.pluginId}:${entry.item.id}`;
                    return (
                      <PluginErrorBoundary
                        key={sectionKey}
                        pluginId={entry.pluginId}
                        slotName={`settings:storage:${entry.item.id}`}
                        onDisablePlugin={onDisablePlugin}
                      >
                        <entry.item.Component
                          scope="storage"
                          storageInfo={info}
                          busy={busy}
                          setBusy={(nextBusy) => updatePluginBusy(sectionKey, nextBusy)}
                          refreshStorageInfo={loadInfo}
                        />
                      </PluginErrorBoundary>
                    );
                  })}

                  {/* Generic Unclaimed Residual Data Notices */}
                  {info &&
                    unclaimedResiduals.map((contributor) => {
                      const expanded = Boolean(expandedResiduals[contributor.id]);
                      return (
                        <div
                          key={contributor.id}
                          className="rounded-[8px] border border-vx-line bg-vx-surface/65 overflow-hidden"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedResiduals((prev) => ({
                                ...prev,
                                [contributor.id]: !prev[contributor.id],
                              }))
                            }
                            className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03] cursor-pointer transition-colors"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <Archive className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
                              <span className="text-[11.5px] text-vx-ink-soft truncate">
                                {contributor.label}:
                                <span className="vx-mono text-vx-ink ml-1">
                                  {formatBytes(contributor.residualBytes)}
                                </span>
                                {contributor.residualSummary && (
                                  <span className="vx-mono text-vx-ink-muted ml-1.5">
                                    ({contributor.residualSummary})
                                  </span>
                                )}
                              </span>
                            </div>
                            <span className="text-[11px] text-vx-ink-muted inline-flex items-center gap-1 shrink-0">
                              {expanded ? t("settings.collapse") : t("settings.expandManage")}
                              {expanded ? (
                                <ChevronDown className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                            </span>
                          </button>

                          {expanded && (
                            <div className="px-3.5 pb-3 pt-2 border-t border-vx-line flex flex-col gap-2.5">
                              {contributor.residualDetail && (
                                <p className="text-[11px] text-vx-ink-muted leading-relaxed">
                                  {contributor.residualDetail}
                                </p>
                              )}
                              <div className="flex items-center gap-2 flex-wrap">
                                {contributor.residualActions.map((act) => {
                                  const key = `${contributor.id}:${act.id}`;
                                  const isRunning = runningActionKey === key;
                                  return (
                                    <Button
                                      key={act.id}
                                      size="sm"
                                      variant={act.danger ? "danger" : "secondary"}
                                      disabled={busy}
                                      icon={
                                        isRunning ? (
                                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                        ) : (
                                          <Trash2 className="w-3.5 h-3.5" />
                                        )
                                      }
                                      onClick={() => {
                                        if (act.confirmTitle) {
                                          setPendingConfirm({ contributor, action: act });
                                        } else {
                                          void executeContributorAction(contributor.id, act.id);
                                        }
                                      }}
                                    >
                                      {act.label}
                                    </Button>
                                  );
                                })}
                                {onOpenPluginManager && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={busy}
                                    icon={<Blocks className="w-3.5 h-3.5 text-vx-studio" />}
                                    onClick={onOpenPluginManager}
                                  >
                                    {t("settings.goToPluginManager")}
                                  </Button>
                                )}
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  icon={<FolderOpen className="w-3.5 h-3.5" />}
                                  onClick={() => void hostApi.revealPath(info.currentDataDir)}
                                >
                                  {t("settings.openDataDir")}
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}

                  {/* Compact Footer Summary */}
                  <div className="flex items-center justify-between gap-2 flex-wrap px-1 pt-2 border-t border-vx-line text-[11px] vx-mono text-vx-ink-muted mt-auto">
                    <span>
                      {t("settings.dbSizeLabel", {
                        size: info ? formatBytes(info.dbBytes) : "—",
                      })}
                    </span>
                    <span>
                      {t("settings.totalSizeLabel", {
                        size: info ? formatBytes(info.totalDataBytes) : "—",
                      })}
                    </span>
                  </div>
                </>
              )}

              {scope === "about" && (
                <>
                  <div>
                    <h3 className="text-[13px] font-semibold text-vx-ink">
                      {t("settings.aboutHeading")}
                    </h3>
                    <p className="text-[11px] text-vx-ink-muted mt-0.5">
                      {t("settings.aboutSubheading")}
                    </p>
                  </div>

                  {/* Card 1: App Identity & Quick Links */}
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex items-center justify-between gap-4 flex-wrap">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-[9px] border border-vx-studio/35 bg-vx-studio/15 flex items-center justify-center vx-mono font-bold text-[14px] tracking-[0.06em] text-vx-studio shrink-0">
                        VX
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[14px] font-semibold text-vx-ink">Vexel</span>
                          <span className="vx-mono text-[11px] px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-soft leading-none">
                            v{displayVersion}
                          </span>
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded-[4px] border border-white/[0.08] bg-white/[0.04] text-vx-ink-muted leading-none">
                            {isTauriEnv()
                              ? t("settings.runtimeDesktop")
                              : t("settings.runtimeBrowser")}
                          </span>
                        </div>
                        <p className="text-[11.5px] text-vx-ink-muted mt-1 truncate">
                          {t("app.title")}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<ExternalLink className="w-3.5 h-3.5" />}
                        onClick={handleOpenReleasePage}
                      >
                        GitHub Releases
                      </Button>
                    </div>
                  </div>

                  {/* Card 2: Software Update Checker (Unified inline experience) */}
                  <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3.5">
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div className="w-7 h-7 rounded-[7px] bg-vx-studio/15 border border-vx-studio/30 text-[#67c2ff] flex items-center justify-center shrink-0 mt-0.5">
                          {hasUpdate ? (
                            <Sparkles className="w-3.5 h-3.5" />
                          ) : (
                            <ArrowDownToLine className="w-3.5 h-3.5" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-semibold text-vx-ink">
                            {hasUpdate ? t("updater.foundTitle") : t("updater.checkTitle")}
                          </div>
                          <div className="text-[11px] text-vx-ink-muted vx-mono mt-0.5">
                            {t("updater.currentVersion", { version: displayVersion })}
                            {lastCheckedAt
                              ? t("updater.lastChecked", { time: fmtDate(lastCheckedAt) })
                              : ""}
                          </div>
                        </div>
                      </div>

                      <Button
                        size="sm"
                        variant={hasUpdate ? "secondary" : "primary"}
                        disabled={updateChecking || updateDownloading}
                        icon={
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${updateChecking ? "animate-spin" : ""}`}
                          />
                        }
                        onClick={() =>
                          void checkForUpdates({ silent: false, openModal: false })
                        }
                      >
                        {updateChecking
                          ? t("shell.checkingUpdate")
                          : t("settings.checkUpdateNow")}
                      </Button>
                    </div>

                    {/* Update Status Body */}
                    {updateChecking ? (
                      <div className="rounded-[8px] border border-vx-line bg-vx-ground/50 py-6 flex flex-col items-center justify-center gap-2 text-vx-ink-soft">
                        <Loader2 className="w-4 h-4 animate-spin text-[#67c2ff]" />
                        <span className="text-[12px]">{t("updater.checking")}</span>
                      </div>
                    ) : updateCheckError ? (
                      <div className="rounded-[8px] border border-red-500/30 bg-red-500/10 p-3 space-y-2">
                        <div className="flex items-center gap-2 text-red-300 text-[12px] font-medium">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>{t("updater.checkFailed")}</span>
                        </div>
                        <p className="text-[11.5px] text-red-200/85 break-all leading-relaxed">
                          {updateCheckError}
                        </p>
                        <div className="pt-0.5 flex items-center gap-2">
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={<RefreshCw className="w-3.5 h-3.5" />}
                            onClick={() =>
                              void checkForUpdates({ silent: false, openModal: false })
                            }
                          >
                            {t("updater.retryCheck")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<ExternalLink className="w-3.5 h-3.5" />}
                            onClick={handleOpenReleasePage}
                          >
                            {t("updater.openReleasesManual")}
                          </Button>
                        </div>
                      </div>
                    ) : hasUpdate && updateInfo ? (
                      <div className="flex flex-col gap-3">
                        <div className="rounded-[8px] border border-vx-studio/30 bg-vx-studio/10 p-3 flex flex-col gap-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="vx-mono text-[13px] font-semibold text-vx-ink">
                              v{updateInfo.currentVersion} → v{updateInfo.latestVersion}
                            </span>
                            {updateInfo.prerelease ? (
                              <StatusPill tone="pending">
                                {t("updater.prereleaseBadge")}
                              </StatusPill>
                            ) : (
                              <StatusPill tone="approved">
                                {t("updater.stableBadge")}
                              </StatusPill>
                            )}
                            {updateInfo.expectedSha256 && (
                              <StatusPill tone="synced">
                                <ShieldCheck className="w-3 h-3 mr-1 inline" />
                                {t("updater.sha256Badge")}
                              </StatusPill>
                            )}
                          </div>
                          <div className="text-[11px] text-vx-ink-muted truncate">
                            {updateInfo.assetName
                              ? `${updateInfo.assetName} (${formatBytes(updateInfo.assetSize)})`
                              : t("updater.manualPlatformDownload", {
                                  platform: updateInfo.platform,
                                })}
                            {updateInfo.publishedAt
                              ? t("updater.publishedAt", {
                                  time: fmtDate(updateInfo.publishedAt),
                                })
                              : ""}
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="text-[10.5px] font-medium text-vx-ink-soft uppercase tracking-[0.04em]">
                            {t("updater.releaseNotesHeader", {
                              name: updateInfo.releaseName || updateInfo.tagName,
                            })}
                          </div>
                          <div className="rounded-[8px] border border-vx-line bg-vx-ground/60 p-3 max-h-[140px] overflow-y-auto text-[11.5px] text-vx-ink-soft leading-relaxed whitespace-pre-wrap break-words select-text">
                            {updateInfo.releaseNotes.trim() || t("updater.noReleaseNotes")}
                          </div>
                        </div>

                        {(updateDownloading ||
                          updateProgress ||
                          downloadedFile ||
                          updateDownloadError) && (
                          <div className="rounded-[8px] border border-vx-line-strong bg-vx-ground/60 p-3 space-y-2">
                            {updateDownloadError ? (
                              <div className="flex items-start gap-2 text-[11.5px] text-red-300">
                                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                                <span className="break-all">{updateDownloadError}</span>
                              </div>
                            ) : (
                              <>
                                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                                  <span className="text-vx-ink font-medium truncate">
                                    {downloadedFile
                                      ? downloadedFile.sha256Verified
                                        ? t("updater.readyVerifiedBanner")
                                        : t("updater.readyBanner")
                                      : progressText}
                                  </span>
                                  <span className="vx-mono text-vx-ink-muted shrink-0">
                                    {downloadedFile
                                      ? formatBytes(downloadedFile.sizeBytes)
                                      : updateProgress && updateProgress.totalBytes > 0
                                        ? `${updateProgress.percent.toFixed(1)}% · ${formatBytes(updateProgress.downloadedBytes)} / ${formatBytes(updateProgress.totalBytes)}`
                                        : updateProgress && updateProgress.downloadedBytes > 0
                                          ? formatBytes(updateProgress.downloadedBytes)
                                          : t("common.connecting")}
                                  </span>
                                </div>
                                <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                                  <div
                                    className={`h-full rounded-full transition-all duration-150 ${
                                      downloadedFile
                                        ? "bg-emerald-400"
                                        : updateProgress?.phase === "verifying"
                                          ? "bg-amber-400"
                                          : "bg-vx-studio"
                                    }`}
                                    style={{
                                      width: `${
                                        downloadedFile
                                          ? 100
                                          : updateProgress && updateProgress.totalBytes > 0
                                            ? Math.min(100, Math.max(2, updateProgress.percent))
                                            : updateDownloading
                                              ? 20
                                              : 0
                                      }%`,
                                    }}
                                  />
                                </div>
                                {updateProgress &&
                                  updateProgress.bytesPerSec > 0 &&
                                  updateDownloading && (
                                    <div className="text-[10.5px] text-vx-ink-muted vx-mono text-right">
                                      {formatBytes(updateProgress.bytesPerSec)}/s
                                    </div>
                                  )}
                              </>
                            )}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                          <div className="flex items-center gap-1.5">
                            {!updateDownloading &&
                              skippedVersion !== updateInfo.latestVersion && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => {
                                    skipVersion(updateInfo.latestVersion);
                                    pushToast(
                                      "info",
                                      t("updater.skippedToast", {
                                        version: updateInfo.latestVersion,
                                      }),
                                    );
                                  }}
                                >
                                  {t("updater.skipVersion")}
                                </Button>
                              )}
                            {downloadedFile && !updateDownloading && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<FolderOpen className="w-3.5 h-3.5" />}
                                onClick={() => void handleRevealDownloaded()}
                              >
                                {t("updater.revealFile")}
                              </Button>
                            )}
                          </div>

                          <div className="flex items-center gap-2">
                            {downloadedFile ? (
                              <Button
                                size="sm"
                                variant="primary"
                                icon={<Rocket className="w-3.5 h-3.5" />}
                                onClick={() => void handleInstallUpdate()}
                              >
                                {directInstaller
                                  ? t("updater.installNow")
                                  : t("updater.openPackage")}
                              </Button>
                            ) : canDownloadInApp ? (
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={updateDownloading}
                                icon={
                                  updateDownloading ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <ArrowDownToLine className="w-3.5 h-3.5" />
                                  )
                                }
                                onClick={() => void startDownload()}
                              >
                                {updateDownloading
                                  ? t("updater.downloadingBtn")
                                  : t("updater.downloadAndUpdate")}
                              </Button>
                            ) : (
                              <Button
                                size="sm"
                                variant="primary"
                                icon={<ExternalLink className="w-3.5 h-3.5" />}
                                onClick={handleOpenReleasePage}
                              >
                                {t("updater.goToDownloadPage")}
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : updateInfo ? (
                      <div className="rounded-[8px] border border-emerald-500/25 bg-emerald-500/8 px-3.5 py-3 flex items-center gap-3">
                        <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0" />
                        <div className="text-[12px] text-vx-ink-soft">
                          <span className="font-medium text-vx-ink mr-1.5">
                            {t("updater.latestTitle")}
                          </span>
                          <span className="text-[11.5px] text-vx-ink-muted">
                            {t("updater.runningVersion")}
                            <span className="vx-mono text-vx-ink-soft">v{displayVersion}</span>
                            {updateInfo.latestVersion
                              ? t("updater.onlineLatest", { version: updateInfo.latestVersion })
                              : t("updater.noHigherRelease")}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-[8px] border border-vx-line bg-vx-ground/45 px-3.5 py-3 flex items-center gap-2.5 text-[11.5px] text-vx-ink-muted">
                        <Info className="w-3.5 h-3.5 text-vx-studio shrink-0" />
                        <span>{t("settings.updateIdleHint")}</span>
                      </div>
                    )}

                    {skippedVersion && (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-vx-ink-muted px-2.5 py-1.5 rounded-[6px] border border-vx-line bg-vx-ground/50">
                        <span>{t("settings.skippedVersionBanner", { version: skippedVersion })}</span>
                        <button
                          type="button"
                          onClick={clearSkippedVersion}
                          className="text-[#67c2ff] hover:underline cursor-pointer shrink-0"
                        >
                          {t("settings.restoreSkippedVersion")}
                        </button>
                      </div>
                    )}

                    <div className="pt-2 border-t border-vx-line flex items-center justify-between gap-2 flex-wrap">
                      <Checkbox
                        checked={includePrerelease}
                        disabled={updateChecking || updateDownloading}
                        label={t("updater.includePrerelease")}
                        onChange={(checked) => {
                          setIncludePrerelease(checked);
                          void checkForUpdates({ silent: false, openModal: false });
                        }}
                      />
                    </div>
                  </div>

                  {/* Card 3: Runtime Summary */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="rounded-[8px] border border-vx-line bg-vx-surface px-3.5 py-3">
                      <div className="text-[10.5px] text-vx-ink-muted">
                        {t("settings.summaryLanguage")}
                      </div>
                      <div className="text-[12.5px] font-medium text-vx-ink mt-1 truncate">
                        {currentLocaleLabel}
                      </div>
                      <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                        {locale}
                      </div>
                    </div>

                    <div className="rounded-[8px] border border-vx-line bg-vx-surface px-3.5 py-3">
                      <div className="text-[10.5px] text-vx-ink-muted">
                        {t("settings.summaryPlugins")}
                      </div>
                      <div className="text-[12.5px] font-medium vx-mono text-vx-ink mt-1">
                        {activePluginCount} / {pluginRecords.length}
                      </div>
                      <div className="text-[10.5px] text-vx-ink-muted mt-0.5">
                        {t("settings.summaryPluginsSub")}
                      </div>
                    </div>

                    <div className="rounded-[8px] border border-vx-line bg-vx-surface px-3.5 py-3">
                      <div className="text-[10.5px] text-vx-ink-muted">
                        {t("settings.summaryStorage")}
                      </div>
                      <div className="text-[12.5px] font-medium vx-mono text-vx-ink mt-1">
                        {info ? formatBytes(info.totalDataBytes) : "—"}
                      </div>
                      <div className="text-[10.5px] text-vx-ink-muted mt-0.5">
                        {t("settings.summaryStorageSub")}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.action.confirmTitle ?? t("settings.confirmActionTitle")}
        description={
          pendingConfirm?.action.confirmDescription ? (
            <span>{pendingConfirm.action.confirmDescription}</span>
          ) : null
        }
        confirmText={t("settings.confirmActionBtn")}
        danger={Boolean(pendingConfirm?.action.danger)}
        busy={runningActionKey !== null}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => {
          if (!pendingConfirm) return;
          void executeContributorAction(
            pendingConfirm.contributor.id,
            pendingConfirm.action.id,
          );
        }}
      />
    </>
  );
}

export { StorageSettingsModal as SettingsModal };
