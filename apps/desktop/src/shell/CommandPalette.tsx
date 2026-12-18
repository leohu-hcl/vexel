import { useEffect, useMemo, useState } from "react";
import { Search, Terminal } from "lucide-react";
import { Kbd } from "@vexel/ui-kit";
import type { CommandRegistration } from "@vexel/sdk";
import { useContributionRegistry } from "../runtime/contributionRegistry";
import { usePluginManager } from "../runtime/pluginLoader";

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
  const pluginRecords = usePluginManager((s) => s.records);
  const pluginStatuses = usePluginManager((s) => s.statuses);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  const allCommands = useMemo(() => {
    const activeIds = new Set(pluginCommands.map((r) => `${r.pluginId}:${r.item.id}`));
    const lazyCommands: { source: string; cmd: CommandRegistration }[] = [];
    for (const rec of pluginRecords) {
      if (!rec.enabled || pluginStatuses[rec.manifest.id] === "active") continue;
      for (const decl of rec.manifest.contributes?.commands ?? []) {
        const key = `${rec.manifest.id}:${decl.id}`;
        if (activeIds.has(key)) continue;
        lazyCommands.push({
          source: rec.manifest.id,
          cmd: {
            id: decl.id,
            title: decl.title,
            category: rec.manifest.name,
            shortcut: decl.shortcut,
            run: async () => {
              const mgr = usePluginManager.getState();
              await mgr.activateByEvent(`onCommand:${decl.id}`);
              if (usePluginManager.getState().statuses[rec.manifest.id] !== "active") {
                await mgr.activatePlugin(rec.manifest.id);
              }
              const registered = useContributionRegistry
                .getState()
                .commands.find((c) => c.pluginId === rec.manifest.id && c.item.id === decl.id);
              if (registered) {
                await registered.item.run();
              }
            },
          },
        });
      }
    }

    const merged = [
      ...hostCommands.map((c) => ({ source: "Vexel Host", cmd: c })),
      ...pluginCommands.map((r) => ({ source: r.pluginId, cmd: r.item })),
      ...lazyCommands,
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
  }, [hostCommands, pluginCommands, pluginRecords, pluginStatuses, query]);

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
        className="w-full max-w-[560px] rounded-[10px] border border-vx-line-strong bg-vx-rail shadow-[0_24px_60px_rgba(0,0,0,0.62)] overflow-hidden"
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
            placeholder="输入命令、切换视图或搜索插件命令…"
            className="flex-1 bg-transparent text-[13px] text-vx-ink placeholder:text-vx-ink-muted outline-none focus-visible:outline-none"
          />
          <Kbd>ESC</Kbd>
        </div>

        <div className="max-h-[340px] overflow-y-auto p-1.5 flex flex-col gap-0.5">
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
                  className={`w-full px-3 h-8 rounded-[6px] flex items-center justify-between gap-3 text-left cursor-pointer transition-colors duration-120 ease-[cubic-bezier(0.25,0.46,0.45,0.94)] ${
                    selected
                      ? "bg-white/[0.075] text-vx-ink shadow-[inset_2px_0_0_var(--vx-studio)]"
                      : "text-vx-ink-soft hover:bg-white/[0.04]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <Terminal
                      className={`w-3.5 h-3.5 shrink-0 ${
                        selected ? "text-vx-studio" : "text-vx-ink-muted"
                      }`}
                    />
                    {cmd.category && (
                      <span className="vx-mono text-[10px] px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-surface text-vx-ink-muted shrink-0 leading-none">
                        {cmd.category}
                      </span>
                    )}
                    <span className="text-[12px] font-medium truncate">{cmd.title}</span>
                  </span>
                  <span className="inline-flex items-center gap-2 shrink-0">
                    <span className="vx-mono text-[10px] text-vx-ink-muted hidden sm:inline">
                      {source}
                    </span>
                    {cmd.shortcut && <Kbd>{cmd.shortcut}</Kbd>}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="h-8 px-3.5 border-t border-vx-line bg-vx-ground flex items-center justify-between text-[10.5px] text-vx-ink-muted">
          <span className="inline-flex items-center gap-2.5">
            <span>↑↓ 选择</span>
            <span>↵ 执行</span>
            <span>Esc 关闭</span>
          </span>
          <span className="vx-mono">{allCommands.length} 条命令</span>
        </div>
      </div>
    </div>
  );
}
