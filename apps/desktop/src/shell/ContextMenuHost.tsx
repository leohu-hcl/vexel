import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import type { ContextMenuEntry } from "@vexel/sdk";
import { useContextMenuStore } from "./contextMenuStore";

type ActionEntry = Extract<ContextMenuEntry, { type?: "item" }>;

function isActionable(entry: ContextMenuEntry): entry is ActionEntry {
  return entry.type !== "separator" && entry.type !== "header" && !entry.disabled;
}

function MenuPopupPanel({
  entries,
  anchorX,
  anchorY,
  parentRect,
  depth,
  onClose,
}: {
  entries: ContextMenuEntry[];
  anchorX: number;
  anchorY: number;
  parentRect?: DOMRect | null;
  depth: number;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: anchorX,
    top: anchorY,
  });
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [openSubIndex, setOpenSubIndex] = useState<number | null>(null);
  const [openSubRect, setOpenSubRect] = useState<DOMRect | null>(null);

  const hasAnyCheck = entries.some(
    (e) => e.type !== "separator" && e.type !== "header" && e.checked !== undefined,
  );

  // Measure actual rendered size and flip/clamp inside viewport so menus never clip.
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorX;
    let top = anchorY;

    if (parentRect) {
      // Submenu: prefer right edge of parent row; flip to left if it overflows viewport right.
      left = parentRect.right - 2;
      if (left + rect.width > vw - margin) {
        left = Math.max(margin, parentRect.left - rect.width + 2);
      }
      top = parentRect.top - 4;
      if (top + rect.height > vh - margin) {
        top = Math.max(margin, vh - rect.height - margin);
      }
    } else {
      if (left + rect.width > vw - margin) {
        left = Math.max(margin, anchorX - rect.width);
      }
      if (top + rect.height > vh - margin) {
        top = Math.max(margin, vh - rect.height - margin);
      }
      left = Math.max(margin, Math.min(left, vw - rect.width - margin));
      top = Math.max(margin, Math.min(top, vh - rect.height - margin));
    }

    setPos({ left, top });
  }, [anchorX, anchorY, parentRect, entries]);

  useEffect(() => {
    setActiveIndex(-1);
    setOpenSubIndex(null);
    setOpenSubRect(null);
  }, [entries]);

  const moveSelection = useCallback(
    (delta: 1 | -1) => {
      if (entries.length === 0) return;
      let idx = activeIndex;
      for (let step = 0; step < entries.length; step++) {
        idx = (idx + delta + entries.length) % entries.length;
        if (isActionable(entries[idx])) {
          setActiveIndex(idx);
          return;
        }
      }
    },
    [entries, activeIndex],
  );

  // Keyboard navigation only on the deepest currently active menu layer.
  useEffect(() => {
    if (openSubIndex !== null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveSelection(1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        moveSelection(-1);
        return;
      }
      if (e.key === "ArrowRight" && activeIndex >= 0) {
        const cur = entries[activeIndex];
        if (cur && isActionable(cur) && cur.submenu && cur.submenu.length > 0) {
          e.preventDefault();
          const btn = itemRefs.current.get(activeIndex);
          if (btn) {
            setOpenSubIndex(activeIndex);
            setOpenSubRect(btn.getBoundingClientRect());
          }
        }
        return;
      }
      if (e.key === "Enter" && activeIndex >= 0) {
        const cur = entries[activeIndex];
        if (!cur || !isActionable(cur)) return;
        e.preventDefault();
        if (cur.submenu && cur.submenu.length > 0) {
          const btn = itemRefs.current.get(activeIndex);
          if (btn) {
            setOpenSubIndex(activeIndex);
            setOpenSubRect(btn.getBoundingClientRect());
          }
        } else if (cur.onClick) {
          onClose();
          cur.onClick();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeIndex, entries, moveSelection, onClose, openSubIndex]);

  // Allow ArrowLeft on a submenu to collapse back to parent level.
  useEffect(() => {
    if (openSubIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        setOpenSubIndex(null);
        setOpenSubRect(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [openSubIndex]);

  const openSubEntry =
    openSubIndex !== null ? entries[openSubIndex] : null;
  const openSubItems =
    openSubEntry &&
    openSubEntry.type !== "separator" &&
    openSubEntry.type !== "header" &&
    openSubEntry.submenu
      ? openSubEntry.submenu
      : null;

  return (
    <>
      <div
        ref={panelRef}
        role="menu"
        data-context-menu="true"
        style={{ left: pos.left, top: pos.top, zIndex: 95 + depth }}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className="fixed min-w-[208px] max-w-[300px] max-h-[calc(100vh-16px)] overflow-y-auto p-1 rounded-[8px] border border-white/[0.12] bg-vx-hud shadow-[0_16px_42px_rgba(0,0,0,0.62)]"
      >
        {entries.map((entry, idx) => {
          if (entry.type === "separator") {
            return <div key={`sep-${idx}`} className="my-1 mx-1.5 h-px bg-vx-line" />;
          }
          if (entry.type === "header") {
            return (
              <div
                key={`hdr-${idx}`}
                className="px-2.5 py-1 text-[10px] font-semibold tracking-[0.06em] uppercase text-vx-ink-muted truncate select-none"
              >
                {entry.label}
              </div>
            );
          }

          const hasSub = Boolean(entry.submenu && entry.submenu.length > 0);
          const isHighlighted = activeIndex === idx || openSubIndex === idx;

          return (
            <button
              key={`item-${idx}`}
              ref={(el) => {
                if (el) itemRefs.current.set(idx, el);
                else itemRefs.current.delete(idx);
              }}
              type="button"
              role="menuitem"
              disabled={entry.disabled}
              onMouseEnter={(e) => {
                setActiveIndex(idx);
                if (hasSub && !entry.disabled) {
                  setOpenSubIndex(idx);
                  setOpenSubRect(e.currentTarget.getBoundingClientRect());
                } else {
                  setOpenSubIndex(null);
                  setOpenSubRect(null);
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (entry.disabled) return;
                if (hasSub) {
                  setOpenSubIndex(idx);
                  setOpenSubRect(e.currentTarget.getBoundingClientRect());
                  return;
                }
                onClose();
                entry.onClick?.();
              }}
              className={`w-full px-2 h-7 rounded-[5px] flex items-center justify-between gap-3 text-[12px] text-left cursor-pointer transition-colors duration-100 disabled:opacity-40 disabled:cursor-not-allowed ${
                entry.danger
                  ? isHighlighted
                    ? "bg-vx-danger/18 text-[#fca5a5]"
                    : "text-[#fca5a5] hover:bg-vx-danger/18"
                  : isHighlighted
                    ? "bg-white/[0.08] text-vx-ink"
                    : "text-vx-ink hover:bg-white/[0.07]"
              }`}
            >
              <span className="inline-flex items-center gap-2 min-w-0 flex-1">
                {hasAnyCheck && (
                  <span className="w-3.5 h-3.5 inline-flex items-center justify-center shrink-0 text-vx-studio">
                    {entry.checked ? <Check className="w-3 h-3" /> : null}
                  </span>
                )}
                {entry.icon && (
                  <span className="inline-flex items-center justify-center shrink-0">
                    {entry.icon}
                  </span>
                )}
                <span className="truncate">{entry.label}</span>
              </span>
              {hasSub ? (
                <ChevronRight className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
              ) : entry.shortcut ? (
                <span className="vx-mono text-[10px] text-vx-ink-muted shrink-0">
                  {entry.shortcut}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {openSubItems && openSubItems.length > 0 && openSubRect && (
        <MenuPopupPanel
          entries={openSubItems}
          anchorX={openSubRect.right - 2}
          anchorY={openSubRect.top - 4}
          parentRect={openSubRect}
          depth={depth + 1}
          onClose={onClose}
        />
      )}
    </>
  );
}

export function ContextMenuHost() {
  const { open, x, y, entries, close } = useContextMenuStore();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-context-menu="true"]')) return;
      close();
    };
    const onBlur = () => close();
    const onResize = () => close();
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-context-menu="true"]')) return;
      close();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    window.addEventListener("wheel", onWheel, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("wheel", onWheel, true);
    };
  }, [open, close]);

  if (!open || entries.length === 0) return null;

  return (
    <MenuPopupPanel
      entries={entries}
      anchorX={x}
      anchorY={y}
      depth={0}
      onClose={close}
    />
  );
}
