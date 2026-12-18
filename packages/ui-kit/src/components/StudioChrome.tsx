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
      className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[4px] border border-vx-line bg-vx-surface text-[11px] font-medium leading-none text-vx-ink whitespace-nowrap shrink-0 ${className}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_COLORS[tone]}`} />
      <span>{children}</span>
    </span>
  );
}

export function ViewHeader({
  left,
  right,
  className = "",
}: {
  left: ReactNode;
  right?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`h-10 px-4 border-b border-vx-line-strong bg-vx-rail flex items-center justify-between gap-3 shrink-0 ${className}`}
    >
      <div className="flex items-center gap-2.5 min-w-0">{left}</div>
      {right && <div className="flex items-center gap-2 shrink-0">{right}</div>}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className = "",
}: {
  icon: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`flex-1 h-full flex flex-col items-center justify-center gap-3 p-8 text-center bg-vx-ground ${className}`}
    >
      <div className="w-10 h-10 rounded-[8px] border border-vx-line-strong bg-vx-rail flex items-center justify-center text-vx-studio">
        {icon}
      </div>
      <div className="vx-display text-[15px] font-semibold tracking-[-0.015em] text-vx-ink">
        {title}
      </div>
      {description && (
        <p className="text-[12px] leading-[18px] text-vx-ink-soft max-w-[440px]">
          {description}
        </p>
      )}
      {action && <div className="pt-1">{action}</div>}
    </div>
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
  disabled = false,
  onClick,
  children,
}: {
  active?: boolean;
  tone?: "default" | "guide" | "ok";
  title?: string;
  disabled?: boolean;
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
      disabled={disabled}
      onClick={onClick}
      className={`h-[26px] px-2.5 rounded-[6px] text-[11.5px] font-medium leading-none inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 disabled:opacity-35 disabled:cursor-not-allowed ${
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
  label,
  badgeDot,
  onClick,
  children,
}: {
  active?: boolean;
  title: string;
  label?: string;
  badgeDot?: "ok" | "studio" | "warn";
  onClick?: () => void;
  children: ReactNode;
}) {
  const dotClass =
    badgeDot === "ok"
      ? "bg-vx-ok"
      : badgeDot === "warn"
        ? "bg-vx-warn"
        : badgeDot === "studio"
          ? "bg-vx-studio"
          : "";

  if (label) {
    return (
      <button
        type="button"
        title={title}
        aria-label={title}
        onClick={onClick}
        className={`relative w-[44px] py-1.5 rounded-[7px] flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 ${
          active
            ? "bg-vx-studio/14 text-[#67c2ff] shadow-[inset_2px_0_0_var(--vx-studio)]"
            : "text-vx-ink-muted hover:bg-white/[0.06] hover:text-vx-ink"
        }`}
      >
        <span className="relative inline-flex items-center justify-center">
          {children}
          {badgeDot && (
            <span
              className={`absolute -top-0.5 -right-1 w-1.5 h-1.5 rounded-full ring-2 ring-vx-rail ${dotClass}`}
            />
          )}
        </span>
        <span className="text-[10px] leading-none font-medium tracking-[0.01em] whitespace-nowrap">
          {label}
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      className={`relative w-7 h-7 rounded-[6px] inline-flex items-center justify-center cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 ${
        active
          ? "bg-vx-studio/16 text-[#67c2ff] shadow-[inset_2px_0_0_var(--vx-studio)]"
          : "text-vx-ink-muted hover:bg-white/[0.06] hover:text-vx-ink"
      }`}
    >
      {children}
      {badgeDot && (
        <span
          className={`absolute top-1 right-1 w-1.5 h-1.5 rounded-full ring-2 ring-vx-rail ${dotClass}`}
        />
      )}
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
        className="w-full h-8 px-3 flex items-center justify-between text-left transition-colors duration-120 hover:bg-white/[0.03] cursor-pointer focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-[-2px]"
      >
        <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-soft">
          {open ? <ChevronDown className="w-3 h-3 text-vx-ink-muted" /> : <ChevronRight className="w-3 h-3 text-vx-ink-muted" />}
          {title}
        </span>
        {right && <span className="text-[11px] text-vx-ink-muted">{right}</span>}
      </button>
      {open && <div className="px-3 pb-3 pt-1 flex flex-col gap-2">{children}</div>}
    </section>
  );
}
