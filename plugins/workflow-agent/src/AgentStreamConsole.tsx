import { useEffect, useRef } from "react";
import { Square, Terminal, Trash2 } from "lucide-react";
import { Button, StatusPill } from "@vexel/ui-kit";
import type { AgentStreamEvent } from "@vexel/sdk";

export function AgentStreamConsole({
  events,
  running,
  onCancel,
  onClear,
}: {
  events: AgentStreamEvent[];
  running: boolean;
  onCancel: () => void;
  onClear: () => void;
}) {
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events.length]);

  // Merge adjacent text_delta events into readable chunks for display
  const merged: { kind: string; text: string; time: string }[] = [];
  for (const ev of events) {
    const time = new Date(ev.timestampMs).toLocaleTimeString();
    const prev = merged[merged.length - 1];
    if (ev.kind === "text_delta" && prev && prev.kind === "text_delta") {
      prev.text += ev.text;
    } else {
      merged.push({ kind: ev.kind, text: ev.text, time });
    }
  }

  return (
    <div className="rounded-[8px] border border-vx-line bg-vx-rail overflow-hidden flex flex-col">
      <div className="px-3.5 py-2 border-b border-vx-line flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal className="w-3.5 h-3.5 text-vx-studio" />
          <span className="text-[12px] font-medium text-vx-ink">AI Agent 实时流监控台</span>
          <StatusPill tone={running ? "pending" : "neutral"}>
            {running ? "推理执行中…" : "空闲"}
          </StatusPill>
        </div>
        <div className="flex items-center gap-1.5">
          {running && (
            <Button
              size="sm"
              variant="danger"
              icon={<Square className="w-3 h-3" />}
              onClick={onCancel}
            >
              中止进程
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={events.length === 0}
            icon={<Trash2 className="w-3 h-3" />}
            onClick={onClear}
          >
            清空
          </Button>
        </div>
      </div>

      <div className="h-[170px] overflow-y-auto bg-vx-ground p-3 vx-mono text-[11px] flex flex-col gap-1">
        {merged.length === 0 ? (
          <div className="text-vx-ink-muted">
            等待启动审图任务。支持实时捕获 agy / Claude Code / Codex 工具调用、流式文本与 Token 消耗。
          </div>
        ) : (
          merged.map((line, i) => {
            const color =
              line.kind === "warning" || line.kind === "stderr"
                ? "text-vx-warn"
                : line.kind === "tool_start" || line.kind === "tool_done"
                  ? "text-[#67c2ff]"
                  : line.kind === "usage"
                    ? "text-vx-ok"
                    : line.kind === "status"
                      ? "text-vx-ink-soft"
                      : "text-vx-ink whitespace-pre-wrap break-all";
            return (
              <div key={i} className={`leading-relaxed ${color}`}>
                <span className="text-vx-ink-muted mr-2">[{line.time}]</span>
                <span>{line.text}</span>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}
