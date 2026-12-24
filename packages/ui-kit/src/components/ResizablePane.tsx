import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

export interface ResizablePaneProps {
  /** Which edge carries the draggable resize handle ("right" for left sidebars, "left" for right sidebars). */
  side?: "left" | "right";
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  /** Optional localStorage key to persist the user's preferred pane width. */
  storageKey?: string;
  collapsed?: boolean;
  className?: string;
  children: ReactNode;
}

function readStoredWidth(
  storageKey: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!storageKey) return fallback;
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(min, Math.min(max, Math.round(parsed)));
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function ResizablePane({
  side = "right",
  defaultWidth,
  minWidth = 160,
  maxWidth = 520,
  storageKey,
  collapsed = false,
  className = "",
  children,
}: ResizablePaneProps) {
  const [width, setWidth] = useState<number>(() =>
    readStoredWidth(storageKey, defaultWidth, minWidth, maxWidth),
  );
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const persistWidth = useCallback(
    (next: number) => {
      if (!storageKey) return;
      try {
        localStorage.setItem(storageKey, String(Math.round(next)));
      } catch {
        // ignore storage errors
      }
    },
    [storageKey],
  );

  useEffect(() => {
    setWidth((prev) => Math.max(minWidth, Math.min(maxWidth, prev)));
  }, [minWidth, maxWidth]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { startX: e.clientX, startWidth: width };
    setDragging(true);

    const onMove = (ev: PointerEvent) => {
      if (!dragRef.current) return;
      const dx = ev.clientX - dragRef.current.startX;
      const raw = side === "right" ? dragRef.current.startWidth + dx : dragRef.current.startWidth - dx;
      const clamped = Math.max(minWidth, Math.min(maxWidth, Math.round(raw)));
      setWidth(clamped);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDragging(false);
      if (dragRef.current) {
        setWidth((latest) => {
          persistWidth(latest);
          return latest;
        });
      }
      dragRef.current = null;
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleReset = () => {
    const clamped = Math.max(minWidth, Math.min(maxWidth, defaultWidth));
    setWidth(clamped);
    persistWidth(clamped);
  };

  if (collapsed) return null;

  return (
    <aside
      style={{ width: `${width}px` }}
      className={`relative shrink-0 flex flex-col overflow-hidden ${className}`}
    >
      {children}
      <div
        role="separator"
        aria-orientation="vertical"
        onPointerDown={onPointerDown}
        onDoubleClick={handleReset}
        className={`group absolute top-0 bottom-0 w-[6px] z-20 cursor-col-resize select-none ${
          side === "right" ? "-right-[3px]" : "-left-[3px]"
        }`}
      >
        <div
          className={`mx-auto h-full w-[2px] transition-colors duration-120 ${
            dragging ? "bg-vx-studio" : "bg-transparent group-hover:bg-vx-studio/65"
          }`}
        />
      </div>
    </aside>
  );
}
