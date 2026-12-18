import { useEffect } from "react";
import { Button } from "./Button";

export interface PermissionItem {
  capability: string;
  description: string;
  risk: "low" | "scoped" | "high";
}

export function PermissionDialog({
  open,
  pluginName,
  pluginId,
  tierLabel,
  apiVersion = "1.0",
  permissions,
  onCancel,
  onApprove,
}: {
  open: boolean;
  pluginName: string;
  pluginId: string;
  tierLabel: string;
  apiVersion?: string;
  permissions: PermissionItem[];
  onCancel: () => void;
  onApprove: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[88] bg-black/65 flex items-center justify-center p-4"
      onPointerDown={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        onPointerDown={(e) => e.stopPropagation()}
        className="w-full max-w-[492px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_20px_52px_rgba(0,0,0,0.58)] overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-vx-line flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink truncate">
              安装外部插件 · {pluginName}
            </h2>
            <p className="vx-mono text-[11px] text-vx-ink-muted mt-0.5 truncate">
              {pluginId} · {tierLabel}
            </p>
          </div>
          <span className="vx-mono text-[11px] px-2 py-0.5 rounded-[4px] border border-vx-line bg-vx-surface text-vx-ink-soft shrink-0">
            api {apiVersion}
          </span>
        </div>

        <div className="px-5 py-4 flex flex-col gap-3">
          <p className="text-[12px] leading-[18px] text-vx-ink-soft">
            该插件声明了以下运行权限，所有系统调用均由 Vexel Rust 权限网关按权限清单实时拦截核验：
          </p>
          <div className="rounded-[6px] border border-vx-line bg-vx-surface divide-y divide-vx-line overflow-hidden">
            {permissions.map((p) => (
              <div key={p.capability} className="px-3 py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="vx-mono text-[11.5px] font-medium text-vx-ink">{p.capability}</div>
                  <div className="text-[11px] text-vx-ink-muted mt-0.5">{p.description}</div>
                </div>
                <span
                  className={`vx-mono text-[10px] font-medium px-1.5 py-0.5 rounded-[4px] uppercase shrink-0 ${
                    p.risk === "low"
                      ? "bg-vx-ok/15 text-[#6ee7b7]"
                      : p.risk === "scoped"
                        ? "bg-vx-warn/15 text-[#fcd34d]"
                        : "bg-vx-danger/15 text-[#fca5a5]"
                  }`}
                >
                  {p.risk}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="px-5 py-3 border-t border-vx-line bg-vx-ground flex items-center justify-end gap-2">
          <Button variant="secondary" onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" onClick={onApprove}>
            信任并启用插件
          </Button>
        </div>
      </div>
    </div>
  );
}
