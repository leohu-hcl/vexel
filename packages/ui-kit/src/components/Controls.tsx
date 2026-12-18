import {
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { Check, ChevronDown } from "lucide-react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  shortcut?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className = "",
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      className={`inline-flex items-center gap-0.5 rounded-[6px] border border-vx-line bg-vx-surface p-0.5 shrink-0 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            role="tab"
            type="button"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={`h-[22px] px-2.5 rounded-[4px] text-[11.5px] font-medium leading-none whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 ${
              active
                ? "bg-vx-elevated text-vx-ink"
                : "bg-transparent text-vx-ink-soft hover:text-vx-ink hover:bg-white/[0.04]"
            }`}
          >
            {opt.shortcut && (
              <span className="vx-mono text-[10px] text-vx-ink-muted">{opt.shortcut}</span>
            )}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Input({
  className = "",
  ...props
}: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`h-7 px-2.5 rounded-[6px] border border-vx-line bg-vx-surface text-[12px] text-vx-ink placeholder:text-vx-ink-muted transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:border-white/[0.14] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 focus-visible:border-transparent disabled:opacity-45 disabled:cursor-not-allowed ${className}`}
      {...props}
    />
  );
}

export const Textarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement>
>(function Textarea({ className = "", ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={`w-full rounded-[6px] border border-vx-line bg-vx-surface px-2.5 py-1.5 text-[12px] leading-[17px] text-vx-ink placeholder:text-vx-ink-muted resize-none transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:border-white/[0.14] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 focus-visible:border-transparent disabled:opacity-45 ${className}`}
      {...props}
    />
  );
});

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  size?: "sm" | "md";
  leadingIcon?: ReactNode;
  wrapperClassName?: string;
}

export function Select({
  size = "md",
  leadingIcon,
  className = "",
  wrapperClassName = "",
  children,
  ...props
}: SelectProps) {
  const heightCls = size === "sm" ? "h-6 text-[11px]" : "h-7 text-[12px]";
  const leftPad = leadingIcon ? "pl-7" : "pl-2.5";
  return (
    <div className={`relative inline-flex items-center min-w-0 ${wrapperClassName}`}>
      {leadingIcon && (
        <span className="absolute left-2 pointer-events-none text-vx-ink-muted inline-flex items-center">
          {leadingIcon}
        </span>
      )}
      <select
        className={`appearance-none w-full ${heightCls} ${leftPad} pr-7 rounded-[6px] border border-vx-line bg-vx-surface text-vx-ink cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] hover:border-white/[0.14] focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 focus-visible:border-transparent disabled:opacity-40 disabled:cursor-not-allowed ${className}`}
        {...props}
      >
        {children}
      </select>
      <ChevronDown className="w-3.5 h-3.5 text-vx-ink-muted absolute right-2 pointer-events-none" />
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  disabled = false,
  label,
  className = "",
  onClick,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
}) {
  return (
    <label
      onClick={onClick}
      className={`inline-flex items-center gap-2 select-none ${
        disabled ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
      } ${className}`}
    >
      <span className="relative inline-flex items-center justify-center shrink-0">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          className={`w-[15px] h-[15px] rounded-[4px] border inline-flex items-center justify-center transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] peer-focus-visible:outline-2 peer-focus-visible:outline-vx-studio peer-focus-visible:outline-offset-2 ${
            checked
              ? "bg-vx-studio border-vx-studio text-vx-ink"
              : "bg-vx-ground border-white/[0.18] hover:border-white/[0.30]"
          }`}
        >
          {checked && <Check className="w-3 h-3 stroke-[2.5]" />}
        </span>
      </span>
      {label !== undefined && label !== null && (
        <span className="text-[12px] text-vx-ink-soft leading-snug">{label}</span>
      )}
    </label>
  );
}

export function Slider({
  tone = "studio",
  className = "",
  ...props
}: InputHTMLAttributes<HTMLInputElement> & {
  tone?: "studio" | "guide";
}) {
  return (
    <input
      type="range"
      data-tone={tone}
      className={`vx-slider h-4 ${className}`}
      {...props}
    />
  );
}

export function NumericField({
  prefix,
  value,
  onChange,
  min,
  max,
  step = 1,
  title,
  readOnly,
  className = "",
}: {
  prefix: string;
  value: string | number;
  onChange?: (val: string) => void;
  min?: number;
  max?: number;
  step?: number;
  title?: string;
  readOnly?: boolean;
  className?: string;
}) {
  const canScrub = !readOnly && Boolean(onChange) && typeof value === "number";

  const handleScrubStart = (e: React.PointerEvent) => {
    if (!canScrub || typeof value !== "number" || !onChange) return;
    e.preventDefault();
    const startX = e.clientX;
    const startVal = value;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "ew-resize";

    const onMove = (ev: PointerEvent) => {
      const mult = ev.shiftKey ? step * 5 : step;
      let next = startVal + Math.round((ev.clientX - startX) / 2) * mult;
      if (typeof min === "number") next = Math.max(min, next);
      if (typeof max === "number") next = Math.min(max, next);
      onChange(String(next));
    };
    const onUp = () => {
      document.body.style.cursor = prevCursor;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <label
      title={title}
      className={`h-[26px] px-2 rounded-[6px] border border-vx-line bg-vx-ground inline-flex items-center justify-between gap-2 transition-colors duration-120 hover:border-white/[0.14] focus-within:outline-2 focus-within:outline-vx-studio focus-within:outline-offset-1 ${className}`}
    >
      <span
        onPointerDown={handleScrubStart}
        className={`vx-mono text-[10px] text-vx-ink-muted select-none whitespace-nowrap shrink-0 transition-colors duration-120 ${
          canScrub ? "cursor-ew-resize hover:text-vx-ink" : ""
        }`}
      >
        {prefix}
      </span>
      <input
        type="text"
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange?.(e.target.value)}
        className="vx-mono w-full bg-transparent text-right text-[11.5px] text-vx-ink outline-none focus-visible:outline-none"
      />
    </label>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="vx-mono inline-flex items-center px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-white/[0.05] text-[10px] leading-none text-vx-ink-soft shrink-0">
      {children}
    </kbd>
  );
}
