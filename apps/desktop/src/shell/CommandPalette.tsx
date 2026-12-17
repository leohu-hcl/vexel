import { useEffect, useMemo, useState } from "react";
import { Search, Terminal } from "lucide-react";
import { Kbd } from "@vexel/ui-kit";
import type { CommandRegistration } from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";

export function CommandPalette({
  open,
  onClose,
  hostCommands,
}: {
  open: boolean;
  onClose: () => void;
  hostCommands: CommandRegistration[];
}) {
  const pluginCommands = useContributionRegistry((s) => s.commands);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  const allCommands = useMemo(() => {
    const merged = [
      ...hostCommands.map((c) => ({ source: "Vexel Host", cmd: c })),
      ...pluginCommands.map((r) => ({ source: r.pluginId, cmd: r.item })),
    ];
    const q = query.trim().toLowerCase();
    if (!q) return merged;
    return merged.filter(
      ({ source, cmd }) =>
        cmd.title.toLowerCase().includes(q) ||
        cmd.id.toLowerCase().includes(q) ||
        (cmd.category ?? "").toLowerCase().includes(q) ||
        source.toLowerCase().includes(q),
    );
  }, [hostCommands, pluginCommands, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => Math.min(Math.max(0, allCommands.length - 1), i + 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const picked = allCommands[activeIdx];
        if (picked) {
          onClose();
          void picked.cmd.run();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, allCommands, activeIdx, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[85] bg-black/60 flex items-start justify-center pt-[14vh] px-4"
      onPointerDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        onPointerDown={(e) => e.stopPropagation()}
        className="w-full max-w-[540px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_60px_rgba(0,0,0,0.62)] overflow-hidden"
      >
        <div className="h-11 px-3.5 border-b border-vx-line flex items-center gap-2.5">
          <Search className="w-4 h-4 text-vx-ink-muted shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="输入命令、切换视图或搜索插件命令..."
            className="flex-1 bg-transparent text-[13px] text-vx-ink placeholder:text-vx-ink-muted outline-none"
          />
          <Kbd>ESC</Kbd>
        </div>

        <div className="max-h-[340px] overflow-y-auto p-1.5">
          {allCommands.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-vx-ink-muted">
              没有匹配的命令
            </div>
          ) : (
            allCommands.map(({ source, cmd }, idx) => {
              const selected = idx === activeIdx;
              return (
                <button
                  key={`${source}:${cmd.id}`}
                  type="button"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onClose();
                    void cmd.run();
                  }}
                  className={`w-full px-3 h-9 rounded-[6px] flex items-center justify-between gap-3 text-left cursor-pointer ${
                    selected ? "bg-white/[0.08] text-vx-ink" : "text-vx-ink-soft hover:bg-white/[0.04]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5 min-w-0">
                    <Terminal className="w-3.5 h-3.5 text-vx-ink-muted shrink-0" />
                    <span className="text-[12.5px] truncate">{cmd.title}</span>
                    <span className="vx-mono text-[10px] text-vx-ink-muted truncate">{source}</span>
                  </span>
                  {cmd.shortcut && <Kbd>{cmd.shortcut}</Kbd>}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
