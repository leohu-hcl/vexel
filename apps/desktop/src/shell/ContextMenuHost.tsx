import { useEffect } from "react";
import { useContextMenuStore } from "./contextMenuStore";

export function ContextMenuHost() {
  const { open, x, y, entries, close } = useContextMenuStore();

  useEffect(() => {
    if (!open) return;
    const onDown = () => close();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  if (!open || entries.length === 0) return null;

  const left = Math.max(8, Math.min(x, window.innerWidth - 236));
  const top = Math.max(8, Math.min(y, window.innerHeight - 280));

  return (
    <div
      data-context-menu="true"
      style={{ left, top }}
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed z-[95] min-w-[212px] p-1 rounded-[8px] border border-white/[0.11] bg-vx-hud shadow-[0_14px_38px_rgba(0,0,0,0.55)]"
    >
      {entries.map((entry, idx) => {
        if (entry.type === "separator") {
          return <div key={idx} className="my-1 mx-1 h-px bg-vx-line" />;
        }
        if (entry.type === "header") {
          return (
            <div
              key={idx}
              className="px-2.5 py-1 text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-muted truncate max-w-[240px]"
            >
              {entry.label}
            </div>
          );
        }
        return (
          <button
            key={idx}
            type="button"
            disabled={entry.disabled}
            onClick={() => {
              close();
              entry.onClick();
            }}
            className={`w-full px-2.5 h-7 rounded-[4px] flex items-center justify-between gap-4 text-[12px] cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] disabled:opacity-40 disabled:cursor-not-allowed ${
              entry.danger
                ? "text-[#fca5a5] hover:bg-vx-danger/15"
                : "text-vx-ink hover:bg-white/[0.07]"
            }`}
          >
            <span className="inline-flex items-center gap-2 truncate">
              {entry.icon}
              <span>{entry.label}</span>
            </span>
            {entry.shortcut && (
              <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                {entry.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
