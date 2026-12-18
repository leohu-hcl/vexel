import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

export type StatusTone = "pending" | "approved" | "rejected" | "synced" | "lint" | "neutral";

const DOT_COLORS: Record<StatusTone, string> = {
  pending: "bg-vx-warn",
  approved: "bg-vx-ok",
  rejected: "bg-vx-danger",
  synced: "bg-vx-studio",
  lint: "bg-vx-danger",
  neutral: "bg-vx-ink-muted",
};

export function StatusPill({
  tone = "neutral",
  children,
  className = "",
}: {
  tone?: StatusTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[4px] border border-vx-line bg-vx-surface text-[11px] font-medium text-vx-ink whitespace-nowrap shrink-0 ${className}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_COLORS[tone]}`} />
      <span>{children}</span>
    </span>
  );
}

export function FloatingHud({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`inline-flex items-center gap-1 h-[38px] px-1.5 rounded-[10px] border border-white/[0.11] bg-vx-hud shadow-[0_12px_32px_rgba(0,0,0,0.48)] ${className}`}
    >
      {children}
    </div>
  );
}

export function HudButton({
  active = false,
  tone = "default",
  title,
  onClick,
  children,
}: {
  active?: boolean;
  tone?: "default" | "guide" | "ok";
  title?: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const activeStyle =
    tone === "guide"
      ? "bg-vx-guide/18 text-[#ff8ab5]"
      : tone === "ok"
        ? "bg-vx-ok/16 text-[#6ee7b7]"
        : "bg-vx-studio/18 text-[#67c2ff]";

  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`h-[26px] px-2.5 rounded-[6px] text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-vx-studio ${
        active
          ? activeStyle
          : "text-vx-ink-soft hover:bg-white/[0.06] hover:text-vx-ink"
      }`}
    >
      {children}
    </button>
  );
}

export function HudDivider() {
  return <span className="w-px h-4 bg-vx-line mx-0.5 shrink-0" />;
}

export function IconRailButton({
  active = false,
  title,
  onClick,
  children,
}: {
  active?: boolean;
  title: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      className={`relative w-7 h-7 rounded-[6px] inline-flex items-center justify-center cursor-pointer transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-vx-studio ${
        active
          ? "bg-vx-studio/16 text-[#67c2ff] shadow-[inset_2px_0_0_var(--vx-studio)]"
          : "text-vx-ink-muted hover:bg-white/[0.06] hover:text-vx-ink"
      }`}
    >
      {children}
    </button>
  );
}

export function InspectorSection({
  title,
  right,
  defaultOpen = true,
  children,
}: {
  title: string;
  right?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-b border-vx-line">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full h-8 px-3 flex items-center justify-between text-left hover:bg-white/[0.03] cursor-pointer focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-[-2px]"
      >
        <span className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold tracking-[0.05em] uppercase text-vx-ink-soft">
          {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          {title}
        </span>
        {right && <span className="text-[11px] text-vx-ink-muted">{right}</span>}
      </button>
      {open && <div className="px-3 pb-3 pt-1 flex flex-col gap-2">{children}</div>}
    </section>
  );
}
