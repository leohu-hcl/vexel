import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Blocks,
  ChevronDown,
  ChevronRight,
  Database,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { Button, Checkbox, ConfirmDialog, Input } from "@vexel/ui-kit";
import { useContributionRegistry } from "../runtime/contributionRegistry";
import { hostApi, type StorageInfo } from "../runtime/hostApi";
import { PluginErrorBoundary } from "../runtime/PluginErrorBoundary";
import { useToastStore } from "./toastStore";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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
  const pushToast = useToastStore((s) => s.push);
  const allSettingsSections = useContributionRegistry((s) => s.settingsSections);
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [targetDir, setTargetDir] = useState("");
  const [migrateExisting, setMigrateExisting] = useState(true);
  const [savingDir, setSavingDir] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [clearingLargeCache, setClearingLargeCache] = useState(false);
  const [busySectionKeys, setBusySectionKeys] = useState<string[]>([]);
  const [legacyExpanded, setLegacyExpanded] = useState(false);
  const [confirmLegacyGcOpen, setConfirmLegacyGcOpen] = useState(false);
  const [legacyGcRunning, setLegacyGcRunning] = useState(false);

  const visibleStorageSections = useMemo(
    () =>
      allSettingsSections.filter(
        (entry) =>
          entry.item.scope === "storage" &&
          (entry.item.when ? entry.item.when(info) : true),
      ),
    [allSettingsSections, info],
  );

  const hasCasSection = useMemo(
    () =>
      visibleStorageSections.some((entry) =>
        entry.item.handles?.includes("cas-snapshots"),
      ),
    [visibleStorageSections],
  );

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
      pushToast("error", `读取本地存储与缓存信息失败: ${String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    if (!open) return;
    setLegacyExpanded(false);
    void loadInfo();
  }, [open, loadInfo]);

  const pluginBusy = busySectionKeys.length > 0;
  const busy =
    savingDir ||
    clearingCache ||
    clearingLargeCache ||
    legacyGcRunning ||
    pluginBusy;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirmLegacyGcOpen || busy) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, confirmLegacyGcOpen, busy, onClose]);

  if (!open) return null;

  const handlePickDir = async () => {
    const picked = await hostApi.pickFolder("选择 Vexel 本地数据与缓存存储根目录（推荐 D 盘）");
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
        pushToast(
          "success",
          `已迁移 ${res.copiedFiles} 个文件（${formatBytes(res.copiedBytes)}）${
            res.skippedFiles > 0 ? `，复用已存在对象 ${res.skippedFiles} 个` : ""
          }；请重启应用生效`,
        );
      } else if (res.restartRequired) {
        pushToast("success", "已保存新的存储目录，重启应用后生效");
      } else {
        pushToast("info", "存储目录未变化");
      }
    } catch (err) {
      pushToast("error", `修改存储目录失败: ${String(err)}`);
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
        `已清理 ${rep.removedFiles} 个缩略图/预览缓存文件，释放 ${formatBytes(rep.reclaimedBytes)}`,
      );
      await loadInfo();
    } catch (err) {
      pushToast("error", `清理缩略图缓存失败: ${String(err)}`);
    } finally {
      setClearingCache(false);
    }
  };

  const handleClearLargeCache = async () => {
    setClearingLargeCache(true);
    try {
      const rep = await hostApi.clearLargeCache();
      pushToast(
        "success",
        `已清理 ${rep.evictedEntries} 项大文件本地缓存（删除 ${rep.removedBlobs} 个未引用对象，释放 ${formatBytes(rep.reclaimedBytes)}）`,
      );
      await loadInfo();
    } catch (err) {
      pushToast("error", `清理大文件缓存失败: ${String(err)}`);
    } finally {
      setClearingLargeCache(false);
    }
  };

  const handleLegacyGc = async () => {
    setConfirmLegacyGcOpen(false);
    setLegacyGcRunning(true);
    try {
      const rep = await hostApi.gcCas();
      if (rep.removedFiles > 0) {
        pushToast(
          "success",
          `已回收 ${rep.removedFiles} 个未引用历史对象，释放 ${formatBytes(rep.reclaimedBytes)}`,
        );
      } else {
        pushToast("info", "暂无可回收的孤立历史对象");
      }
      await loadInfo();
    } catch (err) {
      pushToast("error", `回收历史对象失败: ${String(err)}`);
    } finally {
      setLegacyGcRunning(false);
    }
  };

  const legacySnapshotBlobs = info?.casHealth.snapshotBlobs ?? 0;
  const legacySnapshotBytes = info?.casHealth.snapshotBytes ?? 0;
  const legacyOrphanFiles = info?.casHealth.orphanFiles ?? 0;
  const legacyOrphanBytes = info?.casHealth.orphanBytes ?? 0;
  const legacyTotalBytes = legacySnapshotBytes + legacyOrphanBytes;
  const showLegacyResidualNotice =
    Boolean(info) &&
    !hasCasSection &&
    (legacySnapshotBlobs > 0 || legacySnapshotBytes > 0 || legacyOrphanFiles > 0);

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
              <HardDrive className="w-4 h-4 text-vx-studio shrink-0" />
              <div className="min-w-0">
                <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                  存储与缓存设置
                </h2>
                <p className="text-[11px] text-vx-ink-muted">
                  自定义本地数据、缩略图与大文件缓存的磁盘目录，避免占用 C 盘
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                size="sm"
                variant="ghost"
                disabled={loading || busy}
                icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />}
                onClick={() => void loadInfo()}
              >
                刷新
              </Button>
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                aria-label="关闭存储与缓存设置"
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
            {info?.restartRequired && (
              <div className="rounded-[8px] border border-vx-warn/45 bg-vx-warn/12 px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-[12px] text-[#fde68a]">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-medium">新存储目录已保存，重启 Vexel 后正式切换生效</div>
                    <div className="vx-mono text-[11px] opacity-85 mt-0.5 break-all">
                      下次启动目录：{info.configuredDataDir ?? info.defaultDataDir}
                    </div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => void hostApi.relaunchApp()}
                >
                  立即重启生效
                </Button>
              </div>
            )}

            {info?.envOverride && (
              <div className="rounded-[8px] border border-vx-studio/40 bg-vx-studio/10 px-3.5 py-2.5 text-[11.5px] text-vx-ink-soft">
                当前检测到环境变量 <code className="vx-mono text-vx-ink">VEXEL_DATA_DIR</code> ={" "}
                <code className="vx-mono text-[#8fd3ff]">{info.envOverride}</code>
                ，其优先级高于界面配置。
              </div>
            )}

            {/* Host Base Section 1: Data directory & migration */}
            <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-[12.5px] font-semibold text-vx-ink">
                  本地数据根目录（配置、数据库与缓存）
                </div>
                {info && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<FolderOpen className="w-3.5 h-3.5 text-vx-studio" />}
                    onClick={() => void hostApi.revealPath(info.currentDataDir)}
                  >
                    打开当前目录
                  </Button>
                )}
              </div>

              {info && (
                <div className="text-[11px] vx-mono text-vx-ink-muted break-all">
                  当前运行目录：{info.currentDataDir}
                </div>
              )}

              <div className="flex items-center gap-2">
                <Input
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                  disabled={busy}
                  placeholder="例如：D:\Vexel-Data"
                  className="flex-1 vx-mono"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  icon={<FolderOpen className="w-3.5 h-3.5" />}
                  onClick={() => void handlePickDir()}
                >
                  选择目录
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || !info}
                  title={`恢复为系统默认目录：${info?.defaultDataDir ?? ""}`}
                  icon={<RotateCcw className="w-3.5 h-3.5" />}
                  onClick={() => {
                    if (info) setTargetDir(info.defaultDataDir);
                  }}
                >
                  默认
                </Button>
              </div>

              <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                <Checkbox
                  checked={migrateExisting}
                  onChange={setMigrateExisting}
                  disabled={busy}
                  label="保存时自动将现有本地配置与缓存数据平滑复制到新目录（保留旧目录不删除）"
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
                  {savingDir ? "正在迁移复制数据…" : migrateExisting ? "保存并迁移目录" : "仅保存目录"}
                </Button>
              </div>
            </div>

            {/* Host Base Section 2: General caches (Thumbnails & Large-file cache) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col justify-between gap-3">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-vx-ink-soft">
                      缩略图与预览缓存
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
                      {clearingCache ? "清理中…" : "清理缓存"}
                    </Button>
                  </div>
                  <div className="text-[18px] font-semibold vx-mono text-vx-ink mt-1">
                    {info ? formatBytes(info.mediaCacheBytes) : "—"}
                  </div>
                  <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                    {info
                      ? `${info.mediaCacheFiles} 个缓存文件 · 加速画廊与预览加载`
                      : "读取中…"}
                  </div>
                </div>
              </div>

              <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3.5 flex flex-col justify-between gap-3">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-vx-ink-soft">
                      大文件本地缓存
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy || (info?.casHealth.largeCacheFiles ?? 0) === 0}
                      icon={
                        clearingLargeCache ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Trash2 className="w-3 h-3" />
                        )
                      }
                      onClick={() => void handleClearLargeCache()}
                    >
                      {clearingLargeCache ? "清理中…" : "清理缓存"}
                    </Button>
                  </div>
                  <div className="text-[18px] font-semibold vx-mono text-vx-ink mt-1">
                    {info ? formatBytes(info.casHealth.largeCacheBytes) : "—"}
                  </div>
                  <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                    {info
                      ? `${info.casHealth.largeCacheFiles} 项单槽缓存 · 大 PSD / 远端大文件本地副本`
                      : "读取中…"}
                  </div>
                </div>
              </div>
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

            {/* Collapsed Legacy Residual Data Notice (only when no CAS plugin is active & historical files occupy disk) */}
            {showLegacyResidualNotice && info && (
              <div className="rounded-[8px] border border-vx-line bg-vx-surface/65 overflow-hidden">
                <button
                  type="button"
                  onClick={() => setLegacyExpanded((v) => !v)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03] cursor-pointer transition-colors"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Archive className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
                    <span className="text-[11.5px] text-vx-ink-soft truncate">
                      已停用版本插件的历史快照数据：
                      <span className="vx-mono text-vx-ink ml-1">
                        {formatBytes(legacyTotalBytes)}
                      </span>
                      <span className="vx-mono text-vx-ink-muted ml-1.5">
                        （{legacySnapshotBlobs} 个快照对象
                        {legacyOrphanFiles > 0 ? `，含 ${legacyOrphanFiles} 个孤立文件` : ""}）
                      </span>
                    </span>
                  </div>
                  <span className="text-[11px] text-vx-ink-muted inline-flex items-center gap-1 shrink-0">
                    {legacyExpanded ? "收起" : "展开管理"}
                    {legacyExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    )}
                  </span>
                </button>

                {legacyExpanded && (
                  <div className="px-3.5 pb-3 pt-2 border-t border-vx-line flex flex-col gap-2.5">
                    <p className="text-[11px] text-vx-ink-muted leading-relaxed">
                      检测到数据目录的 <code className="vx-mono text-vx-ink-soft">snapshots/objects</code>{" "}
                      中仍保留此前创建的历史快照文件。如需查看版本时间轴或执行完整校验，可在插件管理器重新启用版本插件。
                    </p>
                    <div className="flex items-center gap-2 flex-wrap">
                      {legacyOrphanFiles > 0 && (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          icon={
                            legacyGcRunning ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="w-3.5 h-3.5" />
                            )
                          }
                          onClick={() => setConfirmLegacyGcOpen(true)}
                        >
                          回收孤立历史对象 ({legacyOrphanFiles} · {formatBytes(legacyOrphanBytes)})
                        </Button>
                      )}
                      {onOpenPluginManager && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          icon={<Blocks className="w-3.5 h-3.5 text-vx-studio" />}
                          onClick={onOpenPluginManager}
                        >
                          前往插件管理器
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        icon={<FolderOpen className="w-3.5 h-3.5" />}
                        onClick={() => void hostApi.revealPath(info.currentDataDir)}
                      >
                        打开数据目录
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Compact Footer Summary */}
            <div className="flex items-center justify-between gap-2 flex-wrap px-1 pt-1 border-t border-vx-line text-[11px] vx-mono text-vx-ink-muted">
              <span>SQLite 元数据库：{info ? formatBytes(info.dbBytes) : "—"}</span>
              <span>当前数据目录总占用：{info ? formatBytes(info.totalDataBytes) : "—"}</span>
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmLegacyGcOpen}
        title="确认回收孤立历史对象"
        description={
          <span>
            即将删除 <strong className="text-vx-ink">{legacyOrphanFiles}</strong>{" "}
            个未被任何历史快照引用的孤立对象文件，预计释放{" "}
            <strong className="text-vx-ink">{formatBytes(legacyOrphanBytes)}</strong>
            。现有大文件本地缓存不受影响。
          </span>
        }
        confirmText="开始回收"
        danger
        busy={legacyGcRunning}
        onCancel={() => setConfirmLegacyGcOpen(false)}
        onConfirm={() => void handleLegacyGc()}
      />
    </>
  );
}
