import { X } from "lucide-react";
import { useHostI18n } from "../runtime/i18nStore";
import { useToastStore } from "./toastStore";

export function ToastHost() {
  const { t: tr } = useHostI18n();
  const { items, dismiss } = useToastStore();
  if (items.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-[90] flex flex-col gap-2 max-w-[380px] pointer-events-none">
      {items.map((t) => (
        <div
          key={t.id}
          className={`pointer-events-auto flex items-start gap-2.5 px-3 py-2.5 rounded-[8px] border bg-vx-hud shadow-[0_12px_32px_rgba(0,0,0,0.5)] text-[12px] leading-[17px] ${
            t.kind === "success"
              ? "border-vx-ok/40 text-vx-ink"
              : t.kind === "error"
                ? "border-vx-danger/45 text-[#fca5a5]"
                : "border-white/[0.11] text-vx-ink"
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${
              t.kind === "success"
                ? "bg-vx-ok"
                : t.kind === "error"
                  ? "bg-vx-danger"
                  : "bg-vx-studio"
            }`}
          />
          <span className="flex-1 break-words select-text">{t.text}</span>
          <button
            type="button"
            onClick={() => dismiss(t.id)}
            aria-label={tr("shell.closeNotification")}
            className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer transition-colors duration-120"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
