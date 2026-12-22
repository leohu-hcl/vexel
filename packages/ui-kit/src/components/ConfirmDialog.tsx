import { useEffect, type ReactNode } from "react";
import { Button } from "./Button";
import { useUiKitMessages } from "../i18n";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmText,
  cancelText,
  danger = false,
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  const uiMessages = useUiKitMessages();
  const resolvedConfirm = confirmText ?? uiMessages.confirm;
  const resolvedCancel = cancelText ?? uiMessages.cancel;
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[92] bg-black/65 flex items-center justify-center p-4"
      onPointerDown={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onPointerDown={(e) => e.stopPropagation()}
        className="w-full max-w-[432px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_20px_52px_rgba(0,0,0,0.58)] overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-vx-line">
          <h2 className="vx-display text-[14px] font-semibold tracking-[-0.015em] text-vx-ink">
            {title}
          </h2>
        </div>

        <div className="px-5 py-4 text-[12px] text-vx-ink-soft leading-[18px]">
          {description}
        </div>

        <div className="px-5 py-3 border-t border-vx-line bg-vx-ground flex items-center justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onCancel}>
            {resolvedCancel}
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            disabled={busy}
            onClick={onConfirm}
          >
            {resolvedConfirm}
          </Button>
        </div>
      </div>
    </div>
  );
}
