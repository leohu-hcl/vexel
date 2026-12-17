import { X } from "lucide-react";
import { useToastStore } from "./toastStore";

export function ToastHost() {
  const { items, dismiss } = useToastStore();
  if (items.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-[90] flex flex-col gap-2 max-w-[380px] pointer-events-none">
      {items.map((t) => (
        <div
          key={t.id}
          className={`pointer-events-auto flex items-start gap-2.5 px-3 py-2.5 rounded-[8px] border bg-vx-rail shadow-[0_12px_32px_rgba(0,0,0,0.5)] text-[12px] leading-snug ${
            t.kind === "success"
              ? "border-vx-ok/40 text-vx-ink"
              : t.kind === "error"
                ? "border-vx-danger/45 text-[#fca5a5]"
                : "border-vx-line-strong text-vx-ink"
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
            aria-label="关闭通知"
            className="text-vx-ink-muted hover:text-vx-ink cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
