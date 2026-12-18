import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { Button, Checkbox, ConfirmDialog, Input, StatusPill } from "@vexel/ui-kit";
import {
  hostApi,
  type CasGcReport,
  type CasVerifyReport,
  type StorageInfo,
} from "../runtime/hostApi";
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
}: {
  open: boolean;
  onClose: () => void;
}) {
  const pushToast = useToastStore((s) => s.push);
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [targetDir, setTargetDir] = useState("");
  const [migrateExisting, setMigrateExisting] = useState(true);
  const [savingDir, setSavingDir] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyReport, setVerifyReport] = useState<CasVerifyReport | null>(null);
  const [gcRunning, setGcRunning] = useState(false);
  const [gcReport, setGcReport] = useState<CasGcReport | null>(null);
  const [confirmGcOpen, setConfirmGcOpen] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [clearingLargeCache, setClearingLargeCache] = useState(false);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hostApi.getStorageInfo();
      setInfo(res);
      setTargetDir(res.configuredDataDir ?? res.currentDataDir);
    } catch (err) {
      pushToast("error", `读取本地存储仓信息失败: ${String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    if (!open) return;
    setVerifyReport(null);
    setGcReport(null);
    void loadInfo();
  }, [open, loadInfo]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirmGcOpen) return;
      if (savingDir || verifying || gcRunning) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, confirmGcOpen, savingDir, verifying, gcRunning, onClose]);

  if (!open) return null;

  const busy = savingDir || verifying || gcRunning || clearingCache || clearingLargeCache;

  const handlePickDir = async () => {
    const picked = await hostApi.pickFolder("选择 Vexel 本地快照与数据存储根目录（推荐 D 盘）");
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
        pushToast("success", "已保存新的存储仓路径，重启应用后生效");
      } else {
        pushToast("info", "存储仓目录未变化");
      }
    } catch (err) {
      pushToast("error", `修改存储仓目录失败: ${String(err)}`);
    } finally {
      setSavingDir(false);
    }
  };

  const handleVerify = async (fullHash: boolean) => {
    setVerifying(true);
    try {
      const rep = await hostApi.verifyCas(fullHash);
      setVerifyReport(rep);
      const bad = rep.missingBlobs.length + rep.corruptedBlobs.length;
      if (bad === 0) {
        pushToast(
          "success",
          `${fullHash ? "全量哈希" : "快速"}校验通过：${rep.okBlobs}/${rep.checkedBlobs} 个 CAS 对象完整 (${rep.durationMs}ms)`,
        );
      } else {
        pushToast(
          "error",
          `校验发现异常：缺失 ${rep.missingBlobs.length} 个 · 损坏 ${rep.corruptedBlobs.length} 个`,
        );
      }
      await loadInfo();
    } catch (err) {
      pushToast("error", `CAS 校验失败: ${String(err)}`);
    } finally {
      setVerifying(false);
    }
  };

  const handleRunGc = async () => {
    setConfirmGcOpen(false);
    setGcRunning(true);
    try {
      const rep = await hostApi.gcCas();
      setGcReport(rep);
      if (rep.removedFiles > 0) {
        pushToast(
          "success",
          `GC 完成：已清理 ${rep.removedFiles} 个孤立对象，释放 ${formatBytes(rep.reclaimedBytes)}`,
        );
      } else {
        pushToast("info", "CAS 仓库很干净，暂无孤立对象需要清理");
      }
      await loadInfo();
    } catch (err) {
      pushToast("error", `CAS 清理失败: ${String(err)}`);
    } finally {
      setGcRunning(false);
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
      pushToast("error", `清理缓存失败: ${String(err)}`);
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
        `已清理 ${rep.evictedEntries} 项大文件单槽缓存（删除 ${rep.removedBlobs} 个未引用对象，释放 ${formatBytes(rep.reclaimedBytes)}）`,
      );
      await loadInfo();
    } catch (err) {
      pushToast("error", `清理大文件缓存失败: ${String(err)}`);
    } finally {
      setClearingLargeCache(false);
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
              <HardDrive className="w-4 h-4 text-vx-studio shrink-0" />
              <div className="min-w-0">
                <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
                  本地存储仓与 CAS 空间治理
                </h2>
                <p className="text-[11px] text-vx-ink-muted">
                  自定义快照对象仓（objects/）、SQLite 数据库与缩略图缓存的磁盘目录，避免占用 C 盘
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
                aria-label="关闭存储仓设置"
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

            {/* Section 1: Data dir path & migration */}
            <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-[12.5px] font-semibold text-vx-ink">
                  本地仓库根目录（CAS 实体仓 + SQLite 数据库 + 缓存）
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
                  placeholder="例如：D:\Vexel-NAS-Data"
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
                  label="保存时自动将现有快照、审核与配置平滑复制到新目录（保留旧目录不删除）"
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

            {/* Section 2: Storage metrics */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
              <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3">
                <div className="text-[11px] text-vx-ink-muted">CAS 快照实体仓</div>
                <div className="text-[17px] font-semibold vx-mono text-vx-ink mt-1">
                  {info ? formatBytes(info.casHealth.diskBytes) : "—"}
                </div>
                <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                  {info
                    ? `${info.casHealth.referencedBlobs} 有效 / 含大文件缓存 ${info.casHealth.largeCacheFiles} 项 (${formatBytes(info.casHealth.largeCacheBytes)})`
                    : "读取中…"}
                </div>
              </div>

              <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3">
                <div className="text-[11px] text-vx-ink-muted">孤立可回收对象</div>
                <div
                  className={`text-[17px] font-semibold vx-mono mt-1 ${
                    (info?.casHealth.orphanFiles ?? 0) > 0 ? "text-vx-warn" : "text-vx-ok"
                  }`}
                >
                  {info ? formatBytes(info.casHealth.orphanBytes) : "—"}
                </div>
                <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                  {info ? `${info.casHealth.orphanFiles} 个孤立文件` : "读取中…"}
                </div>
              </div>

              <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3">
                <div className="text-[11px] text-vx-ink-muted">缩略图与预览缓存</div>
                <div className="text-[17px] font-semibold vx-mono text-vx-ink mt-1">
                  {info ? formatBytes(info.mediaCacheBytes) : "—"}
                </div>
                <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                  {info ? `${info.mediaCacheFiles} 个缓存文件` : "读取中…"}
                </div>
              </div>

              <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3">
                <div className="text-[11px] text-vx-ink-muted">SQLite 数据库</div>
                <div className="text-[17px] font-semibold vx-mono text-vx-ink mt-1">
                  {info ? formatBytes(info.dbBytes) : "—"}
                </div>
                <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
                  {info ? `总占用 ${formatBytes(info.totalDataBytes)}` : "读取中…"}
                </div>
              </div>
            </div>

            {/* Section 3: CAS Verify & GC Maintenance */}
            <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <div className="text-[12.5px] font-semibold text-vx-ink flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-vx-studio" />
                    <span>CAS 完整性校验与空间清理（GC）</span>
                  </div>
                  <p className="text-[11px] text-vx-ink-muted mt-0.5">
                    删除工作区或多次重扫留下的未引用对象可通过 GC 安全回收，绝不删除任何有效快照引用的文件
                  </p>
                </div>
                {info && (
                  <StatusPill tone={info.casHealth.missingBlobs > 0 ? "rejected" : "approved"}>
                    {info.casHealth.missingBlobs > 0
                      ? `缺失 ${info.casHealth.missingBlobs} 个对象`
                      : "对象索引正常"}
                  </StatusPill>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  icon={
                    verifying ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5 text-vx-ok" />
                    )
                  }
                  onClick={() => void handleVerify(false)}
                >
                  快速校验（存在与体积）
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  icon={<ShieldCheck className="w-3.5 h-3.5 text-vx-studio" />}
                  onClick={() => void handleVerify(true)}
                >
                  全量 SHA-256 校验
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy || (info?.casHealth.orphanFiles ?? 0) === 0}
                  icon={
                    gcRunning ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )
                  }
                  onClick={() => setConfirmGcOpen(true)}
                >
                  清理孤立 CAS 对象 ({info?.casHealth.orphanFiles ?? 0})
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || (info?.casHealth.largeCacheFiles ?? 0) === 0}
                  onClick={() => void handleClearLargeCache()}
                >
                  {clearingLargeCache
                    ? "清理大文件缓存中…"
                    : `清理大文件缓存 (${info?.casHealth.largeCacheFiles ?? 0})`}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || (info?.mediaCacheFiles ?? 0) === 0}
                  onClick={() => void handleClearMediaCache()}
                >
                  清理缩略图缓存
                </Button>
              </div>

              {verifyReport && (
                <div className="rounded-[6px] border border-vx-line bg-vx-ground px-3 py-2 text-[11.5px] vx-mono flex flex-col gap-1">
                  <div className="flex items-center justify-between">
                    <span
                      className={
                        verifyReport.missingBlobs.length === 0 &&
                        verifyReport.corruptedBlobs.length === 0
                          ? "text-[#6ee7b7]"
                          : "text-[#fca5a5]"
                      }
                    >
                      {verifyReport.fullHash ? "全量 SHA-256 校验" : "快速校验"}完成：完整{" "}
                      {verifyReport.okBlobs}/{verifyReport.checkedBlobs} · 缺失{" "}
                      {verifyReport.missingBlobs.length} · 损坏 {verifyReport.corruptedBlobs.length}{" "}
                      · 孤立 {verifyReport.orphanFiles} ({formatBytes(verifyReport.orphanBytes)})
                    </span>
                    <span className="text-vx-ink-muted">{verifyReport.durationMs}ms</span>
                  </div>
                  {verifyReport.missingBlobs.length > 0 && (
                    <div className="text-[10.5px] text-[#fca5a5] break-all">
                      缺失示例：{verifyReport.missingBlobs.slice(0, 3).join(", ")}
                    </div>
                  )}
                  {verifyReport.corruptedBlobs.length > 0 && (
                    <div className="text-[10.5px] text-[#fca5a5] break-all">
                      损坏示例：{verifyReport.corruptedBlobs.slice(0, 3).join(", ")}
                    </div>
                  )}
                </div>
              )}

              {gcReport && (
                <div className="rounded-[6px] border border-vx-ok/35 bg-vx-ok/10 px-3 py-2 text-[11.5px] vx-mono text-[#6ee7b7] flex items-center justify-between">
                  <span>
                    GC 完成：清理 {gcReport.removedFiles} 个孤立文件，释放{" "}
                    {formatBytes(gcReport.reclaimedBytes)}；剩余 {gcReport.remainingFiles} 个有效对象
                    （{formatBytes(gcReport.remainingBytes)}）
                  </span>
                  <span className="text-vx-ink-muted">{gcReport.durationMs}ms</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmGcOpen}
        title="确认清理孤立 CAS 对象"
        description={
          <span>
            即将永久删除 <strong className="text-vx-ink">{info?.casHealth.orphanFiles ?? 0}</strong>{" "}
            个未被任何现有工作区快照引用的孤立对象文件，预计释放{" "}
            <strong className="text-vx-ink">
              {formatBytes(info?.casHealth.orphanBytes ?? 0)}
            </strong>
            。所有当前有效快照版本不受影响。
          </span>
        }
        confirmText="开始 GC 清理"
        danger
        busy={gcRunning}
        onCancel={() => setConfirmGcOpen(false)}
        onConfirm={() => void handleRunGc()}
      />
    </>
  );
}
