import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { Button, ConfirmDialog, StatusPill } from "@vexel/ui-kit";
import type { PluginContext, SettingsSectionProps } from "@vexel/sdk";
import type { CasGcReport, CasStorageHealth, CasVerifyReport } from "@vexel/contracts/versioning";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function CasStorageSettingsSection({
  ctx,
  storageInfo,
  busy,
  setBusy,
  refreshStorageInfo,
}: SettingsSectionProps & { ctx: PluginContext }) {
  const [verifying, setVerifying] = useState(false);
  const [verifyReport, setVerifyReport] = useState<CasVerifyReport | null>(null);
  const [gcRunning, setGcRunning] = useState(false);
  const [gcReport, setGcReport] = useState<CasGcReport | null>(null);
  const [confirmGcOpen, setConfirmGcOpen] = useState(false);

  const setBusyRef = useRef(setBusy);
  setBusyRef.current = setBusy;
  useEffect(() => {
    return () => {
      setBusyRef.current(false);
    };
  }, []);

  const health = (storageInfo?.contributors.find((c) => c.id === "cas-snapshots")?.details ??
    null) as CasStorageHealth | null;
  const orphanFiles = health?.orphanFiles ?? 0;
  const orphanBytes = health?.orphanBytes ?? 0;
  const missingBlobs = health?.missingBlobs ?? 0;
  const snapshotBlobs = health?.snapshotBlobs ?? 0;
  const snapshotBytes = health?.snapshotBytes ?? 0;

  const handleVerify = async (fullHash: boolean) => {
    setVerifying(true);
    setBusy(true);
    try {
      const rep = await ctx.host.call<CasVerifyReport>("snapshot", "verifyCas", { fullHash });
      setVerifyReport(rep);
      const bad = rep.missingBlobs.length + rep.corruptedBlobs.length;
      if (bad === 0) {
        ctx.host.toast(
          "success",
          `${fullHash ? "全量哈希" : "快速"}校验通过：${rep.okBlobs}/${rep.checkedBlobs} 个 CAS 对象完整 (${rep.durationMs}ms)`,
        );
      } else {
        ctx.host.toast(
          "error",
          `校验发现异常：缺失 ${rep.missingBlobs.length} 个 · 损坏 ${rep.corruptedBlobs.length} 个`,
        );
      }
      await refreshStorageInfo();
    } catch (err) {
      ctx.host.toast("error", `CAS 校验失败: ${String(err)}`);
    } finally {
      setVerifying(false);
      setBusy(false);
    }
  };

  const handleRunGc = async () => {
    setConfirmGcOpen(false);
    setGcRunning(true);
    setBusy(true);
    try {
      const rep = await ctx.host.call<CasGcReport>("snapshot", "gcCas", {});
      setGcReport(rep);
      if (rep.removedFiles > 0) {
        ctx.host.toast(
          "success",
          `GC 完成：已清理 ${rep.removedFiles} 个孤立对象，释放 ${formatBytes(rep.reclaimedBytes)}`,
        );
      } else {
        ctx.host.toast("info", "CAS 仓库很干净，暂无孤立对象需要清理");
      }
      await refreshStorageInfo();
    } catch (err) {
      ctx.host.toast("error", `CAS 清理失败: ${String(err)}`);
    } finally {
      setGcRunning(false);
      setBusy(false);
    }
  };

  return (
    <>
      <div className="rounded-[8px] border border-vx-line bg-vx-surface p-4 flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div>
            <div className="text-[12.5px] font-semibold text-vx-ink flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-vx-studio shrink-0" />
              <span>CAS 快照实体仓与空间治理</span>
              <span className="vx-mono text-[10px] font-normal px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-muted">
                版本插件
              </span>
            </div>
            <p className="text-[11px] text-vx-ink-muted mt-0.5">
              去重存储历史快照对象（objects/）；删除工作区或多次重扫留下的未引用对象可通过 GC 安全回收，绝不影响有效快照
            </p>
          </div>
          {health && (
            <StatusPill tone={missingBlobs > 0 ? "rejected" : "approved"}>
              {missingBlobs > 0 ? `缺失 ${missingBlobs} 个对象` : "对象索引正常"}
            </StatusPill>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-[6px] border border-vx-line bg-vx-ground/70 p-3">
            <div className="text-[11px] text-vx-ink-muted">CAS 快照对象</div>
            <div className="text-[16px] font-semibold vx-mono text-vx-ink mt-1">
              {health ? formatBytes(snapshotBytes) : "—"}
            </div>
            <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
              {health ? `${snapshotBlobs} 个去重快照对象` : "读取中…"}
            </div>
          </div>

          <div className="rounded-[6px] border border-vx-line bg-vx-ground/70 p-3">
            <div className="text-[11px] text-vx-ink-muted">孤立可回收对象</div>
            <div
              className={`text-[16px] font-semibold vx-mono mt-1 ${
                orphanFiles > 0 ? "text-vx-warn" : "text-vx-ok"
              }`}
            >
              {health ? formatBytes(orphanBytes) : "—"}
            </div>
            <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
              {health ? `${orphanFiles} 个孤立文件` : "读取中…"}
            </div>
          </div>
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
            disabled={busy || orphanFiles === 0}
            icon={
              gcRunning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Trash2 className="w-3.5 h-3.5" />
              )
            }
            onClick={() => setConfirmGcOpen(true)}
          >
            清理孤立 CAS 对象 ({orphanFiles})
          </Button>
        </div>

        {verifyReport && (
          <div className="rounded-[6px] border border-vx-line bg-vx-ground px-3 py-2 text-[11.5px] vx-mono flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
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
                {verifyReport.missingBlobs.length} · 损坏 {verifyReport.corruptedBlobs.length} ·
                孤立 {verifyReport.orphanFiles} ({formatBytes(verifyReport.orphanBytes)})
              </span>
              <span className="text-vx-ink-muted shrink-0">{verifyReport.durationMs}ms</span>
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
          <div className="rounded-[6px] border border-vx-ok/35 bg-vx-ok/10 px-3 py-2 text-[11.5px] vx-mono text-[#6ee7b7] flex items-center justify-between gap-2">
            <span>
              GC 完成：清理 {gcReport.removedFiles} 个孤立文件，释放{" "}
              {formatBytes(gcReport.reclaimedBytes)}；剩余 {gcReport.remainingFiles} 个有效对象
              （{formatBytes(gcReport.remainingBytes)}）
            </span>
            <span className="text-vx-ink-muted shrink-0">{gcReport.durationMs}ms</span>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmGcOpen}
        title="确认清理孤立 CAS 对象"
        description={
          <span>
            即将永久删除 <strong className="text-vx-ink">{orphanFiles}</strong>{" "}
            个未被任何现有工作区快照引用的孤立对象文件，预计释放{" "}
            <strong className="text-vx-ink">{formatBytes(orphanBytes)}</strong>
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
