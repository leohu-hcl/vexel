import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "studio" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-vx-accent text-vx-ink border-transparent shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] hover:bg-[#6c77e0] active:bg-[#505bc0]",
  secondary:
    "bg-vx-surface text-vx-ink border-vx-line hover:bg-vx-elevated hover:border-white/[0.14] active:bg-[#1a1c21]",
  studio:
    "bg-vx-studio text-vx-ink border-transparent shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] hover:bg-[#24a6ff] active:bg-[#0086e6]",
  ghost:
    "bg-transparent text-vx-ink-soft border-transparent hover:bg-white/[0.06] hover:text-vx-ink active:bg-white/[0.10]",
  danger:
    "bg-vx-danger/14 text-[#fca5a5] border-vx-danger/35 hover:bg-vx-danger/22 hover:border-vx-danger/50 active:bg-vx-danger/28",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-6 px-2.5 text-[11.5px] gap-1.5",
  md: "h-7 px-3 text-[12px] gap-1.5",
};

const ICON_ONLY_SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-6 w-6 px-0",
  md: "h-7 w-7 px-0",
};

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  className = "",
  children,
  ...rest
}: ButtonProps) {
  const isIconOnly = Boolean(icon) && (children === undefined || children === null || children === false);
  return (
    <button
      type={rest.type ?? "button"}
      className={`inline-flex items-center justify-center rounded-[6px] border font-medium leading-none whitespace-nowrap shrink-0 select-none cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-2 disabled:opacity-40 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${isIconOnly ? ICON_ONLY_SIZE_CLASSES[size] : SIZE_CLASSES[size]} ${className}`}
      {...rest}
    >
      {icon && <span className="inline-flex items-center shrink-0">{icon}</span>}
      {children}
    </button>
  );
}
