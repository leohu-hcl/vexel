import React, { useEffect } from "react";
import { AlertTriangle, HelpCircle, X } from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";

export const ConfirmDialog: React.FC = () => {
  const { confirmDialog, resolveConfirm } = useVaultStore();

  useEffect(() => {
    if (!confirmDialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        resolveConfirm(false);
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        resolveConfirm(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmDialog, resolveConfirm]);

  if (!confirmDialog) return null;

  const isDanger = confirmDialog.danger ?? false;

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/65 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={() => resolveConfirm(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-bg-surface border border-border-strong shadow-2xl overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isDanger ? (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            ) : (
              <HelpCircle className="w-4 h-4 text-indigo-400 shrink-0" />
            )}
            <h3 className="text-sm font-semibold text-text-primary">{confirmDialog.title}</h3>
          </div>
          <button
            onClick={() => resolveConfirm(false)}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 text-xs text-text-secondary leading-relaxed whitespace-pre-line">
          {confirmDialog.message}
        </div>

        <div className="px-5 py-3 border-t border-border-subtle bg-bg-elevated/40 flex items-center justify-end gap-2">
          <button
            onClick={() => resolveConfirm(false)}
            className="px-3.5 py-1.5 rounded-lg bg-bg-elevated hover:bg-bg-hover border border-border-subtle text-xs text-text-secondary cursor-pointer"
          >
            {confirmDialog.cancelText ?? "取消"}
          </button>
          <button
            onClick={() => resolveConfirm(true)}
            className={`px-4 py-1.5 rounded-lg text-white text-xs font-medium cursor-pointer ${
              isDanger
                ? "bg-rose-600 hover:bg-rose-500 shadow-sm shadow-rose-600/30"
                : "bg-indigo-600 hover:bg-indigo-500 shadow-sm shadow-indigo-600/30"
            }`}
          >
            {confirmDialog.confirmText ?? "确认"}
          </button>
        </div>
      </div>
    </div>
  );
};
