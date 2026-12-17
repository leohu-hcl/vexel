import { useState } from "react";
import { Blocks, PackagePlus, ShieldCheck, Trash2, X } from "lucide-react";
import { Button, PermissionDialog, StatusPill, type PermissionItem } from "@vexel/ui-kit";
import type { Capability, PluginManifest } from "@vexel/sdk";
import { hostApi } from "../runtime/hostApi";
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

export function PluginManagerModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { records, statuses, errors, togglePlugin, installVpkg, uninstallPlugin } =
    usePluginManager();
  const pushToast = useToastStore((s) => s.push);
  const [pendingInstall, setPendingInstall] = useState<{
    vpkgPath: string;
    manifest: PluginManifest;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!open) return null;

  const handlePickVpkg = async () => {
    try {
      const path = await hostApi.pickVpkgFile();
      if (!path) return;
      const manifest = await hostApi.inspectVpkg(path);
      setPendingInstall({ vpkgPath: path, manifest });
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleApproveInstall = async () => {
    if (!pendingInstall) return;
    const { vpkgPath, manifest } = pendingInstall;
    setPendingInstall(null);
    try {
      await installVpkg(vpkgPath, manifest.capabilities);
    } catch (err) {
      pushToast("error", `安装失败: ${String(err)}`);
    }
  };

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
          className="w-full max-w-[740px] max-h-[82vh] flex flex-col rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_64px_rgba(0,0,0,0.62)] overflow-hidden"
        >
          <div className="px-5 py-3.5 border-b border-vx-line flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Blocks className="w-4 h-4 text-vx-studio" />
              <div>
                <h2 className="text-[14px] font-semibold text-vx-ink">
                  L3 插件管理器 · Plugin Registry
                </h2>
                <p className="text-[11px] text-vx-ink-muted">
                  实时启停官方内置模块与外部 .vpkg 插件，所有系统能力均受 Rust CapabilityGatekeeper 保护
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                icon={<PackagePlus className="w-3.5 h-3.5" />}
                onClick={handlePickVpkg}
              >
                安装本地 .vpkg
              </Button>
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

          <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2.5">
            {records.map((rec) => {
              const id = rec.manifest.id;
              const status = statuses[id] ?? "inactive";
              const errMsg = errors[id];
              const isBusy = busyId === id;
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
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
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

                      <Button
                        variant={rec.enabled ? "secondary" : "primary"}
                        size="sm"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyId(id);
                          try {
                            await togglePlugin(id, !rec.enabled);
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
                          onClick={() => void uninstallPlugin(id)}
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
    </>
  );
}
