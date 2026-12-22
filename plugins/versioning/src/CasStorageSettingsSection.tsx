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
  const { t } = ctx.i18n.useTranslation();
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
          t("settings.verifyPassToast", {
            mode: fullHash ? t("settings.verifyModeFull") : t("settings.verifyModeFast"),
            ok: rep.okBlobs,
            total: rep.checkedBlobs,
            ms: rep.durationMs,
          }),
        );
      } else {
        ctx.host.toast(
          "error",
          t("settings.verifyBadToast", {
            missing: rep.missingBlobs.length,
            corrupted: rep.corruptedBlobs.length,
          }),
        );
      }
      await refreshStorageInfo();
    } catch (err) {
      ctx.host.toast("error", t("settings.verifyFailedToast", { error: String(err) }));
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
          t("settings.gcDoneToast", {
            count: rep.removedFiles,
            size: formatBytes(rep.reclaimedBytes),
          }),
        );
      } else {
        ctx.host.toast("info", t("settings.gcCleanToast"));
      }
      await refreshStorageInfo();
    } catch (err) {
      ctx.host.toast("error", t("settings.gcFailedToast", { error: String(err) }));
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
              <span>{t("settings.headerTitle")}</span>
              <span className="vx-mono text-[10px] font-normal px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-vx-ink-muted">
                {t("settings.pluginTag")}
              </span>
            </div>
            <p className="text-[11px] text-vx-ink-muted mt-0.5">{t("settings.headerDesc")}</p>
          </div>
          {health && (
            <StatusPill tone={missingBlobs > 0 ? "rejected" : "approved"}>
              {missingBlobs > 0
                ? t("settings.missingBlobs", { count: missingBlobs })
                : t("settings.indexHealthy")}
            </StatusPill>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-[6px] border border-vx-line bg-vx-ground/70 p-3">
            <div className="text-[11px] text-vx-ink-muted">{t("settings.casObjectsTitle")}</div>
            <div className="text-[16px] font-semibold vx-mono text-vx-ink mt-1">
              {health ? formatBytes(snapshotBytes) : "—"}
            </div>
            <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
              {health
                ? t("settings.casObjectsSub", { count: snapshotBlobs })
                : t("settings.loading")}
            </div>
          </div>

          <div className="rounded-[6px] border border-vx-line bg-vx-ground/70 p-3">
            <div className="text-[11px] text-vx-ink-muted">{t("settings.orphanTitle")}</div>
            <div
              className={`text-[16px] font-semibold vx-mono mt-1 ${
                orphanFiles > 0 ? "text-vx-warn" : "text-vx-ok"
              }`}
            >
              {health ? formatBytes(orphanBytes) : "—"}
            </div>
            <div className="text-[10.5px] vx-mono text-vx-ink-muted mt-0.5">
              {health
                ? orphanFiles > 0
                  ? t("settings.orphanSub", { count: orphanFiles })
                  : t("settings.orphanClean")
                : t("settings.loading")}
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
            {verifying ? t("settings.verifyingBtn") : t("settings.fastVerifyBtn")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            icon={<ShieldCheck className="w-3.5 h-3.5 text-vx-studio" />}
            onClick={() => void handleVerify(true)}
          >
            {t("settings.fullVerifyBtn")}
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
            {gcRunning
              ? t("settings.gcRunningBtn")
              : t("settings.gcBtnWithCount", { count: orphanFiles })}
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
                {t("settings.verifySummaryLine", {
                  mode: verifyReport.fullHash
                    ? t("settings.verifyModeFull")
                    : t("settings.verifyModeFast"),
                  ok: verifyReport.okBlobs,
                  checked: verifyReport.checkedBlobs,
                  missing: verifyReport.missingBlobs.length,
                  corrupted: verifyReport.corruptedBlobs.length,
                  orphans: verifyReport.orphanFiles,
                  orphanSize: formatBytes(verifyReport.orphanBytes),
                })}
              </span>
              <span className="text-vx-ink-muted shrink-0">{verifyReport.durationMs}ms</span>
            </div>
            {verifyReport.missingBlobs.length > 0 && (
              <div className="text-[10.5px] text-[#fca5a5] break-all">
                {t("settings.missingSample", {
                  items: verifyReport.missingBlobs.slice(0, 3).join(", "),
                })}
              </div>
            )}
            {verifyReport.corruptedBlobs.length > 0 && (
              <div className="text-[10.5px] text-[#fca5a5] break-all">
                {t("settings.corruptedSample", {
                  items: verifyReport.corruptedBlobs.slice(0, 3).join(", "),
                })}
              </div>
            )}
          </div>
        )}

        {gcReport && (
          <div className="rounded-[6px] border border-vx-ok/35 bg-vx-ok/10 px-3 py-2 text-[11.5px] vx-mono text-[#6ee7b7] flex items-center justify-between gap-2">
            <span>
              {t("settings.gcDetailLine", {
                removed: gcReport.removedFiles,
                reclaimed: formatBytes(gcReport.reclaimedBytes),
                remaining: gcReport.remainingFiles,
                remainingSize: formatBytes(gcReport.remainingBytes),
              })}
            </span>
            <span className="text-vx-ink-muted shrink-0">{gcReport.durationMs}ms</span>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmGcOpen}
        title={t("settings.confirmGcTitle")}
        description={
          <span>
            {t("settings.confirmGcDesc", {
              count: orphanFiles,
              size: formatBytes(orphanBytes),
            })}
          </span>
        }
        confirmText={t("settings.confirmGcBtn")}
        danger
        busy={gcRunning}
        onCancel={() => setConfirmGcOpen(false)}
        onConfirm={() => void handleRunGc()}
      />
    </>
  );
}
