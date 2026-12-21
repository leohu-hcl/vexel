import { useEffect } from "react";
import {
  AlertCircle,
  ArrowDownToLine,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Loader2,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Button, Checkbox, StatusPill } from "@vexel/ui-kit";
import { hostApi } from "../runtime/hostApi";
import { useUpdateStore } from "../runtime/updateStore";
import { useToastStore } from "./toastStore";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isDirectInstaller(fileName?: string | null): boolean {
  if (!fileName) return false;
  const lower = fileName.toLowerCase();
  return lower.endsWith(".exe") || lower.endsWith(".msi") || lower.endsWith(".dmg") || lower.endsWith(".deb");
}

export function UpdateModal() {
  const {
    currentVersion,
    checking,
    updateInfo,
    checkError,
    modalOpen,
    includePrerelease,
    lastCheckedAt,
    downloading,
    progress,
    downloadedFile,
    downloadError,
    setModalOpen,
    setIncludePrerelease,
    checkForUpdates,
    skipVersion,
    startDownload,
    installDownloaded,
  } = useUpdateStore();
  const pushToast = useToastStore((s) => s.push);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !downloading) {
        setModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen, downloading, setModalOpen]);

  if (!modalOpen) return null;

  const hasUpdate = Boolean(updateInfo?.hasUpdate);
  const canDownloadInApp = Boolean(updateInfo?.assetUrl && updateInfo?.assetName);
  const directInstaller = isDirectInstaller(downloadedFile?.fileName ?? updateInfo?.assetName);

  const handleOpenReleasePage = () => {
    const url = updateInfo?.releaseUrl || "https://github.com/leohu-hcl/vexel/releases";
    void hostApi.openExternalUrl(url).catch((err) => {
      pushToast("error", `打开 Release 页面失败: ${String(err)}`);
    });
  };

  const handleInstall = async () => {
    try {
      await installDownloaded();
      if (directInstaller) {
        pushToast("success", "已启动更新安装程序，Vexel 将自动退出以便完成安装");
      } else {
        pushToast("info", "已在文件管理器中定位更新包");
      }
    } catch (err) {
      pushToast("error", `启动安装程序失败: ${String(err)}`);
    }
  };

  const handleRevealDownloaded = async () => {
    if (!downloadedFile) return;
    try {
      await hostApi.revealPath(downloadedFile.filePath);
    } catch (err) {
      pushToast("error", `定位文件失败: ${String(err)}`);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="软件更新检测"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !downloading) {
          setModalOpen(false);
        }
      }}
    >
      <div className="w-[560px] max-w-full max-h-[82vh] rounded-[12px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 border-b border-vx-line-strong flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-[7px] bg-vx-studio/15 border border-vx-studio/30 text-[#67c2ff] flex items-center justify-center shrink-0">
              {hasUpdate ? <Sparkles className="w-4 h-4" /> : <RefreshCw className="w-3.5 h-3.5" />}
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-vx-ink leading-tight">
                {hasUpdate ? "发现 Vexel 新版本" : "软件更新检测"}
              </div>
              <div className="text-[11px] text-vx-ink-muted vx-mono">
                当前版本 v{currentVersion || "2.0.0"}
                {lastCheckedAt ? ` · 上次检查 ${formatDate(lastCheckedAt)}` : ""}
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={downloading}
            onClick={() => setModalOpen(false)}
            className="w-7 h-7 rounded-[6px] text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] inline-flex items-center justify-center cursor-pointer disabled:opacity-40"
            title="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-3.5">
          {checking ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2.5 text-vx-ink-soft">
              <Loader2 className="w-5 h-5 animate-spin text-[#67c2ff]" />
              <span className="text-[12.5px]">正在检查 GitHub Releases 最新版本…</span>
            </div>
          ) : checkError ? (
            <div className="rounded-[9px] border border-red-500/30 bg-red-500/10 p-3.5 space-y-2">
              <div className="flex items-center gap-2 text-red-300 text-[12.5px] font-medium">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>检查更新失败</span>
              </div>
              <p className="text-[11.5px] text-red-200/85 break-all leading-relaxed">
                {checkError}
              </p>
              <div className="pt-1 flex items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void checkForUpdates({ silent: false, openModal: true })}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  重试检查
                </Button>
                <Button size="sm" variant="ghost" onClick={handleOpenReleasePage}>
                  <ExternalLink className="w-3.5 h-3.5" />
                  手动打开 Releases
                </Button>
              </div>
            </div>
          ) : hasUpdate && updateInfo ? (
            <>
              {/* Version banner */}
              <div className="rounded-[9px] border border-vx-studio/30 bg-vx-studio/10 p-3.5 flex items-center justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="vx-mono text-[13px] font-semibold text-vx-ink">
                      v{updateInfo.currentVersion} → v{updateInfo.latestVersion}
                    </span>
                    {updateInfo.prerelease ? (
                      <StatusPill tone="pending">Pre-release</StatusPill>
                    ) : (
                      <StatusPill tone="approved">正式版</StatusPill>
                    )}
                    {updateInfo.expectedSha256 && (
                      <StatusPill tone="synced">
                        <ShieldCheck className="w-3 h-3 mr-1 inline" />
                        SHA-256 校验
                      </StatusPill>
                    )}
                  </div>
                  <div className="text-[11px] text-vx-ink-muted truncate">
                    {updateInfo.assetName
                      ? `${updateInfo.assetName} (${formatBytes(updateInfo.assetSize)})`
                      : `当前平台 (${updateInfo.platform}) 请前往 Release 页面手动下载`}
                    {updateInfo.publishedAt ? ` · 发布于 ${formatDate(updateInfo.publishedAt)}` : ""}
                  </div>
                </div>
              </div>

              {/* Release Notes */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-vx-ink-soft uppercase tracking-[0.04em]">
                  更新说明（{updateInfo.releaseName || updateInfo.tagName}）
                </div>
                <div className="rounded-[8px] border border-vx-line bg-vx-surface p-3 max-h-[220px] overflow-y-auto text-[12px] text-vx-ink-soft leading-relaxed whitespace-pre-wrap break-words select-text">
                  {updateInfo.releaseNotes.trim() || "本次发布未附带详细更新说明，可点击下方链接查看完整 Release 页面。"}
                </div>
              </div>

              {/* Download Progress */}
              {(downloading || progress || downloadedFile || downloadError) && (
                <div className="rounded-[9px] border border-vx-line-strong bg-vx-surface p-3 space-y-2">
                  {downloadError ? (
                    <div className="flex items-start gap-2 text-[12px] text-red-300">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span className="break-all">{downloadError}</span>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-2 text-[11.5px]">
                        <span className="text-vx-ink font-medium truncate">
                          {downloadedFile
                            ? downloadedFile.sha256Verified
                              ? "安装包已就绪（SHA-256 校验通过）"
                              : "安装包已下载完成"
                            : progress?.message || "正在下载更新包…"}
                        </span>
                        <span className="vx-mono text-vx-ink-muted shrink-0">
                          {downloadedFile
                            ? formatBytes(downloadedFile.sizeBytes)
                            : progress && progress.totalBytes > 0
                              ? `${progress.percent.toFixed(1)}% · ${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`
                              : progress && progress.downloadedBytes > 0
                                ? formatBytes(progress.downloadedBytes)
                                : "连接中…"}
                        </span>
                      </div>

                      <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-150 ${
                            downloadedFile
                              ? "bg-emerald-400"
                              : progress?.phase === "verifying"
                                ? "bg-amber-400"
                                : "bg-vx-studio"
                          }`}
                          style={{
                            width: `${
                              downloadedFile
                                ? 100
                                : progress && progress.totalBytes > 0
                                  ? Math.min(100, Math.max(2, progress.percent))
                                  : downloading
                                    ? 20
                                    : 0
                            }%`,
                          }}
                        />
                      </div>

                      {progress && progress.bytesPerSec > 0 && downloading && (
                        <div className="text-[10.5px] text-vx-ink-muted vx-mono text-right">
                          {formatBytes(progress.bytesPerSec)}/s
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="py-7 flex flex-col items-center justify-center text-center gap-2.5">
              <div className="w-10 h-10 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 flex items-center justify-center">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div className="text-[13px] font-medium text-vx-ink">当前已是最新版本</div>
              <div className="text-[11.5px] text-vx-ink-muted">
                当前运行版本 <span className="vx-mono text-vx-ink-soft">v{currentVersion || "2.0.0"}</span>
                {updateInfo?.latestVersion
                  ? `，线上最新为 v${updateInfo.latestVersion}`
                  : "，仓库暂无更高版本的 Release 发布"}
              </div>
              <div className="pt-1">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void checkForUpdates({ silent: false, openModal: true })}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  重新检查
                </Button>
              </div>
            </div>
          )}

          {/* Prerelease toggle */}
          <div className="pt-1 border-t border-vx-line flex items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-[11.5px] text-vx-ink-muted cursor-pointer">
              <Checkbox
                checked={includePrerelease}
                disabled={checking || downloading}
                onChange={(checked) => {
                  setIncludePrerelease(checked);
                  void checkForUpdates({ silent: false, openModal: true });
                }}
              />
              <span>包含测试版 / 预发布版本（Pre-release）</span>
            </label>

            <button
              type="button"
              onClick={handleOpenReleasePage}
              className="text-[11px] text-[#67c2ff] hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <span>GitHub Releases</span>
              <ExternalLink className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-vx-line-strong bg-vx-surface/60 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5">
            {hasUpdate && updateInfo && !downloading && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  skipVersion(updateInfo.latestVersion);
                  pushToast("info", `已忽略版本 v${updateInfo.latestVersion} 的更新提示`);
                }}
              >
                忽略此版本
              </Button>
            )}
            {downloadedFile && !downloading && (
              <Button size="sm" variant="ghost" onClick={() => void handleRevealDownloaded()}>
                <FolderOpen className="w-3.5 h-3.5" />
                查看文件
              </Button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={downloading}
              onClick={() => setModalOpen(false)}
            >
              {hasUpdate ? "稍后提醒" : "关闭"}
            </Button>

            {hasUpdate && updateInfo && (
              downloadedFile ? (
                <Button size="sm" variant="primary" onClick={() => void handleInstall()}>
                  <Rocket className="w-3.5 h-3.5" />
                  {directInstaller ? "立即安装并重启" : "打开更新包"}
                </Button>
              ) : canDownloadInApp ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={downloading}
                  onClick={() => void startDownload()}
                >
                  {downloading ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      正在下载…
                    </>
                  ) : (
                    <>
                      <ArrowDownToLine className="w-3.5 h-3.5" />
                      下载并更新
                    </>
                  )}
                </Button>
              ) : (
                <Button size="sm" variant="primary" onClick={handleOpenReleasePage}>
                  <ExternalLink className="w-3.5 h-3.5" />
                  前往下载页
                </Button>
              )
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
