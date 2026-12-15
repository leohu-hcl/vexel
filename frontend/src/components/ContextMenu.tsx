import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import { create } from "zustand";

export type ContextMenuEntry =
  | { type: "separator" }
  | { type: "header"; label: string }
  | {
      type?: "item";
      label: string;
      icon?: React.ReactNode;
      shortcut?: string;
      checked?: boolean;
      danger?: boolean;
      disabled?: boolean;
      onClick?: () => void;
      children?: ContextMenuEntry[];
    };

interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuEntry[];
  show: (x: number, y: number, items: ContextMenuEntry[]) => void;
  close: () => void;
}

export const useContextMenuStore = create<ContextMenuState>((set) => ({
  open: false,
  x: 0,
  y: 0,
  items: [],
  show: (x, y, items) => set({ open: true, x, y, items }),
  close: () => set({ open: false, items: [] }),
}));

/** Trigger ArtVault's unified desktop context menu from any React `onContextMenu` handler. */
export function openContextMenu(e: React.MouseEvent, items: ContextMenuEntry[]) {
  e.preventDefault();
  e.stopPropagation();
  const cleaned = pruneSeparators(items);
  if (cleaned.length === 0) return;
  useContextMenuStore.getState().show(e.clientX, e.clientY, cleaned);
}

function pruneSeparators(items: ContextMenuEntry[]): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  for (const item of items) {
    if (item.type === "separator") {
      if (out.length === 0) continue;
      if (out[out.length - 1].type === "separator") continue;
    }
    out.push(item);
  }
  while (out.length > 0 && out[out.length - 1].type === "separator") {
    out.pop();
  }
  return out;
}

/** Build a full Windows NAS path from project root + POSIX relative path. */
export function buildFullNasPath(sourceRoot: string, relPath: string): string {
  const cleanRoot = sourceRoot.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/\//g, "\\").replace(/^\\+/, "");
  return `${cleanRoot}\\${cleanRel}`;
}

/** Copy any accessible image URL (including `artvault.localhost` or base64 data URI) onto the OS clipboard as PNG. */
export async function copyImageUrlToClipboard(url: string): Promise<void> {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
    throw new Error("当前环境不支持图片剪贴板写入");
  }
  const img = new Image();
  img.crossOrigin = "anonymous";
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("无法加载目标图片"));
    img.src = url;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 初始化失败");
  ctx.drawImage(img, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG 编码失败"))), "image/png");
  });
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export const ContextMenuHost: React.FC = () => {
  const { open, x, y, items, close } = useContextMenuStore();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [openSubIdx, setOpenSubIdx] = useState<number | null>(null);

  useEffect(() => {
    setOpenSubIdx(null);
  }, [x, y, open]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = x;
    let top = y;
    if (left + rect.width + pad > vw) {
      left = Math.max(pad, vw - rect.width - pad);
    }
    if (top + rect.height + pad > vh) {
      top = Math.max(pad, vh - rect.height - pad);
    }
    setPos({ left, top });
  }, [open, x, y, items]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        close();
      }
    };
    const onBlur = () => close();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("resize", onBlur);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("resize", onBlur);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, close]);

  if (!open || items.length === 0) return null;

  return (
    <div
      ref={menuRef}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[100] min-w-[210px] max-w-[300px] py-1.5 rounded-xl bg-bg-surface/95 backdrop-blur-md border border-border-strong shadow-2xl shadow-black/50 text-xs select-none"
    >
      {items.map((entry, idx) => {
        if (entry.type === "separator") {
          return <div key={`sep-${idx}`} className="my-1 border-t border-border-subtle" />;
        }
        if (entry.type === "header") {
          return (
            <div
              key={`hdr-${idx}`}
              className="px-3 py-1 text-[10.5px] font-semibold text-text-muted truncate"
            >
              {entry.label}
            </div>
          );
        }
        const hasChildren = !!(entry.children && entry.children.length > 0);
        return (
          <div
            key={`item-${idx}`}
            className="relative"
            onMouseEnter={() => setOpenSubIdx(hasChildren ? idx : null)}
          >
            <button
              disabled={entry.disabled}
              onClick={() => {
                if (entry.disabled || hasChildren) return;
                close();
                entry.onClick?.();
              }}
              className={`w-full px-2.5 py-1.5 flex items-center gap-2 text-left transition ${
                entry.disabled
                  ? "opacity-40 cursor-not-allowed text-text-muted"
                  : entry.danger
                    ? "text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                    : "text-text-primary hover:bg-indigo-600/20 cursor-pointer"
              }`}
            >
              <span className="w-4 h-4 flex items-center justify-center shrink-0 text-text-secondary">
                {entry.checked ? (
                  <Check className="w-3.5 h-3.5 text-indigo-400" />
                ) : (
                  entry.icon ?? null
                )}
              </span>
              <span className="flex-1 truncate">{entry.label}</span>
              {entry.shortcut && (
                <span className="text-[10px] font-mono text-text-muted ml-2 shrink-0">
                  {entry.shortcut}
                </span>
              )}
              {hasChildren && <ChevronRight className="w-3.5 h-3.5 text-text-muted shrink-0" />}
            </button>

            {hasChildren && openSubIdx === idx && (
              <SubMenu
                items={pruneSeparators(entry.children!)}
                parentX={pos.left}
                onClose={close}
              />
            )}
          </div>
        );
      })}
    </div>
  );
};

const SubMenu: React.FC<{
  items: ContextMenuEntry[];
  parentX: number;
  onClose: () => void;
}> = ({ items, parentX, onClose }) => {
  const flipLeft = parentX + 430 > window.innerWidth;
  return (
    <div
      className={`absolute top-[-4px] ${
        flipLeft ? "right-full mr-1" : "left-full ml-1"
      } min-w-[190px] py-1.5 rounded-xl bg-bg-surface/95 backdrop-blur-md border border-border-strong shadow-2xl shadow-black/50 text-xs z-[101]`}
    >
      {items.map((entry, idx) => {
        if (entry.type === "separator") {
          return <div key={`ssep-${idx}`} className="my-1 border-t border-border-subtle" />;
        }
        if (entry.type === "header") {
          return (
            <div key={`shdr-${idx}`} className="px-3 py-1 text-[10.5px] font-semibold text-text-muted">
              {entry.label}
            </div>
          );
        }
        return (
          <button
            key={`sitem-${idx}`}
            disabled={entry.disabled}
            onClick={() => {
              if (entry.disabled) return;
              onClose();
              entry.onClick?.();
            }}
            className={`w-full px-2.5 py-1.5 flex items-center gap-2 text-left transition ${
              entry.disabled
                ? "opacity-40 cursor-not-allowed text-text-muted"
                : entry.danger
                  ? "text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                  : "text-text-primary hover:bg-indigo-600/20 cursor-pointer"
            }`}
          >
            <span className="w-4 h-4 flex items-center justify-center shrink-0 text-text-secondary">
              {entry.checked ? (
                <Check className="w-3.5 h-3.5 text-indigo-400" />
              ) : (
                entry.icon ?? null
              )}
            </span>
            <span className="flex-1 truncate">{entry.label}</span>
            {entry.shortcut && (
              <span className="text-[10px] font-mono text-text-muted ml-2 shrink-0">
                {entry.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
