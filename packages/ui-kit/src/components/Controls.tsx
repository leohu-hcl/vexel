import type { InputHTMLAttributes, ReactNode } from "react";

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
      className={`inline-flex items-center gap-0.5 rounded-[7px] border border-vx-line bg-vx-surface p-0.5 shrink-0 ${className}`}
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
            className={`h-6 px-2.5 rounded-[5px] text-[11.5px] font-medium leading-none whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 ${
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
      className={`h-7 px-2.5 rounded-[6px] border border-vx-line bg-vx-surface text-[12px] text-vx-ink placeholder:text-vx-ink-muted focus-visible:outline-2 focus-visible:outline-vx-studio focus-visible:outline-offset-1 focus-visible:border-transparent ${className}`}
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
      className={`h-[26px] px-2 rounded-[5px] border border-vx-line bg-vx-ground inline-flex items-center justify-between gap-2 focus-within:outline-2 focus-within:outline-vx-studio ${className}`}
    >
      <span
        onPointerDown={handleScrubStart}
        className={`vx-mono text-[10px] text-vx-ink-muted select-none whitespace-nowrap shrink-0 ${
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
        className="vx-mono w-full bg-transparent text-right text-[11.5px] text-vx-ink outline-none"
      />
    </label>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="vx-mono inline-flex items-center px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-white/[0.05] text-[10px] leading-none text-vx-ink-soft">
      {children}
    </kbd>
  );
}
