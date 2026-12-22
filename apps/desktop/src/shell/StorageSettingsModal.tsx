import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Blocks,
  ChevronDown,
  ChevronRight,
  Database,
  FolderOpen,
  Globe,
  Loader2,
  RefreshCw,
  RotateCcw,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { Button, Checkbox, ConfirmDialog, Input, SegmentedControl, Select } from "@vexel/ui-kit";
import type {
  SettingsSectionScope,
  StorageContributorAction,
  StorageContributorReport,
} from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";
import { hostApi, type StorageInfo } from "../runtime/hostApi";
import { useHostI18n, useLocaleStore } from "../runtime/i18nStore";
import { PluginErrorBoundary } from "../runtime/PluginErrorBoundary";
import { usePluginManager } from "../runtime/pluginLoader";
import { useWorkspaceStore } from "../runtime/workspaceStore";
import { useToastStore } from "./toastStore";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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
  const { locale, preference, envOverride, supportedLocales, t, formatError } = useHostI18n();
  const setLocalePreference = useLocaleStore((s) => s.setLocalePreference);
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);
  const scope = useWorkspaceStore((s) => s.settingsScope);
  const setScope = useWorkspaceStore((s) => s.setSettingsScope);
  const pushToast = useToastStore((s) => s.push);
  const allSettingsSections = useContributionRegistry((s) => s.settingsSections);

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
    savingDir || clearingCache || savingLocale || runningActionKey !== null || pluginBusy;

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
          onPointerDown={(e) => e.stopPropagation()}
          className="w-full max-w-[740px] max-h-[86vh] flex flex-col rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_64px_rgba(0,0,0,0.62)] overflow-hidden"
        >
          {/* Header */}
          <div className="px-5 py-3.5 border-b border-vx-line flex items-center justify-between gap-3 shrink-0">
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
              <SegmentedControl<SettingsSectionScope>
                value={scope}
                onChange={setScope}
                options={[
                  { value: "general", label: t("settings.tabGeneral") },
                  { value: "storage", label: t("settings.tabStorage") },
                ]}
              />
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

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
            {scope === "general" && (
              <>
                {envOverride && (
                  <div className="rounded-[8px] border border-vx-studio/40 bg-vx-studio/10 px-3.5 py-2.5 text-[11.5px] text-vx-ink-soft">
                    {t("settings.languageEnvOverride", { value: envOverride })}
                  </div>
                )}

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
                    <div className="w-[240px] shrink-0">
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

                {/* Generic Unclaimed Residual Data Notices (driven entirely by StorageContributor reports) */}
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
                <div className="flex items-center justify-between gap-2 flex-wrap px-1 pt-1 border-t border-vx-line text-[11px] vx-mono text-vx-ink-muted">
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
