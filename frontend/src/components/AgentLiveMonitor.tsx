import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Loader2,
  Settings2,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useVaultStore } from "../store/useVaultStore";

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatClock(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** Compact live pill displayed globally in HeaderBar across all tabs. */
export const AgentLiveHeaderPill: React.FC = () => {
  const { agentLiveSession, agentMonitorOpen, setAgentMonitorOpen } = useVaultStore();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!agentLiveSession?.active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [agentLiveSession?.active, agentLiveSession?.startedAt]);

  if (!agentLiveSession) return null;

  const elapsed = formatElapsed(
    (agentLiveSession.finishedAt ?? now) - agentLiveSession.startedAt,
  );
  const hasWarn = Boolean(agentLiveSession.warningText);

  return (
    <button
      onClick={() => setAgentMonitorOpen(!agentMonitorOpen)}
      title={
        agentLiveSession.active
          ? `${agentLiveSession.title} · ${agentLiveSession.currentLabel}（点击展开实时流式日志）`
          : `查看最近一次 AI 审核流式日志：${agentLiveSession.title}`
      }
      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition cursor-pointer shrink-0 max-w-[260px] ${
        agentLiveSession.active
          ? hasWarn
            ? "bg-amber-500/18 border-amber-400/50 text-amber-200 hover:bg-amber-500/28"
            : "bg-violet-600/22 border-violet-400/55 text-violet-200 hover:bg-violet-600/32 shadow-sm shadow-violet-500/20"
          : agentLiveSession.failed > 0 || hasWarn
            ? "bg-amber-500/12 border-amber-500/35 text-amber-300 hover:bg-amber-500/20"
            : "bg-emerald-500/12 border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/20"
      }`}
    >
      {agentLiveSession.active ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
      ) : hasWarn || agentLiveSession.failed > 0 ? (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      )}
      <span className="truncate">
        {agentLiveSession.active ? "AI 实时流" : "上次 AI 日志"}
      </span>
      <span className="font-mono text-[10.5px] opacity-85 shrink-0">{elapsed}</span>
      {agentLiveSession.total > 1 && (
        <span className="font-mono text-[10px] px-1 rounded bg-black/25 shrink-0">
          {agentLiveSession.current}/{agentLiveSession.total}
        </span>
      )}
    </button>
  );
};

/** Global floating real-time streaming drawer mounted at App root so it works across every tab. */
export const AgentLiveMonitor: React.FC = () => {
  const {
    agentLiveSession,
    agentMonitorOpen,
    setAgentMonitorOpen,
    dismissAgentLiveSession,
    cancelAgentBatch,
    setSettingsModalOpen,
    showToast,
  } = useVaultStore();

  const [now, setNow] = useState(() => Date.now());
  const [viewTab, setViewTab] = useState<"combined" | "raw">("combined");
  const eventsEndRef = useRef<HTMLDivElement | null>(null);
  const streamBoxRef = useRef<HTMLPreElement | null>(null);
  const autoScrollRef = useRef(true);

  useEffect(() => {
    if (!agentLiveSession?.active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [agentLiveSession?.active, agentLiveSession?.startedAt]);

  useEffect(() => {
    if (!agentMonitorOpen || !autoScrollRef.current) return;
    eventsEndRef.current?.scrollIntoView({ block: "nearest" });
  }, [agentMonitorOpen, agentLiveSession?.events.length]);

  useEffect(() => {
    if (!agentMonitorOpen || !autoScrollRef.current) return;
    const el = streamBoxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [agentMonitorOpen, agentLiveSession?.streamingText, viewTab]);

  if (!agentLiveSession || !agentMonitorOpen) return null;

  const elapsedMs = (agentLiveSession.finishedAt ?? now) - agentLiveSession.startedAt;
  const pct =
    agentLiveSession.total > 0
      ? Math.min(100, Math.round((agentLiveSession.current / agentLiveSession.total) * 100))
      : 0;

  const buildFullCopyLog = () => {
    const header = [
      `# ${agentLiveSession.title}`,
      `引擎: ${agentLiveSession.tool} / ${agentLiveSession.model} · 耗时: ${formatElapsed(elapsedMs)}${
        agentLiveSession.totalTokens > 0 ? ` · Tokens: ${agentLiveSession.totalTokens}` : ""
      }`,
      "",
      "## 执行事件流",
      ...agentLiveSession.events.map(
        (ev) => `[${formatClock(ev.ts_ms)}] [${ev.kind}] ${ev.text}`,
      ),
    ];
    if (agentLiveSession.streamingText.trim()) {
      header.push("", "## 模型流式输出", agentLiveSession.streamingText);
    }
    return header.join("\n");
  };

  const handleCopy = () => {
    navigator.clipboard.writeText(buildFullCopyLog());
    showToast("success", "已复制本次 AI 审核实时日志与原始输出");
  };

  const handleStreamScroll = (e: React.UIEvent<HTMLPreElement>) => {
    const el = e.currentTarget;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    autoScrollRef.current = nearBottom;
  };

  return (
    <div className="fixed bottom-4 right-4 z-[88] w-[min(640px,calc(100vw-32px))] max-h-[72vh] rounded-2xl bg-bg-surface/96 backdrop-blur-md border border-violet-500/40 shadow-2xl shadow-black/50 flex flex-col overflow-hidden text-xs">
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-border-subtle bg-gradient-to-r from-violet-950/55 via-bg-surface to-bg-surface flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {agentLiveSession.active ? (
            <Loader2 className="w-4 h-4 animate-spin text-violet-400 shrink-0" />
          ) : agentLiveSession.failed > 0 || agentLiveSession.warningText ? (
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          ) : (
            <Bot className="w-4 h-4 text-emerald-400 shrink-0" />
          )}
          <div className="min-w-0">
            <div className="font-semibold text-text-primary truncate flex items-center gap-1.5">
              <span className="truncate">{agentLiveSession.title}</span>
              <span className="px-1.5 py-0.2 rounded bg-violet-500/20 text-violet-300 font-mono text-[10px] shrink-0">
                {agentLiveSession.tool}
              </span>
            </div>
            <div className="text-[10.5px] text-text-muted flex items-center gap-2 font-mono truncate">
              <span className="truncate max-w-[230px]" title={agentLiveSession.model}>
                {agentLiveSession.model}
              </span>
              <span className="inline-flex items-center gap-0.5 text-text-secondary shrink-0">
                <Clock className="w-2.5 h-2.5" />
                {formatElapsed(elapsedMs)}
              </span>
              {agentLiveSession.totalTokens > 0 && (
                <span className="text-sky-300 shrink-0">
                  {formatTokens(agentLiveSession.totalTokens)} tok
                </span>
              )}
              <span className="shrink-0">
                第 {agentLiveSession.chunkIndex}/{agentLiveSession.chunkTotal} 批 ·{" "}
                {agentLiveSession.current}/{agentLiveSession.total}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {agentLiveSession.active && (
            <button
              onClick={() => cancelAgentBatch()}
              title="立即终止当前正在运行的 Agent CLI 子进程"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/35 border border-rose-500/40 text-rose-200 text-[11px] font-medium cursor-pointer transition"
            >
              <Square className="w-2.5 h-2.5" />
              停止
            </button>
          )}
          <button
            onClick={handleCopy}
            title="复制完整执行日志与流式输出"
            className="p-1.5 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setAgentMonitorOpen(false)}
            title="最小化到顶部状态栏"
            className="p-1.5 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          {!agentLiveSession.active && (
            <button
              onClick={dismissAgentLiveSession}
              title="关闭并清除本次监视记录"
              className="p-1.5 rounded-lg hover:bg-bg-hover text-text-muted hover:text-text-primary cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Live Current Step & Progress Bar */}
      <div className="px-3.5 py-2 border-b border-border-subtle/70 bg-bg-base/60 space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="text-violet-200 truncate font-medium" title={agentLiveSession.currentLabel}>
            {agentLiveSession.currentLabel}
          </span>
          <div className="inline-flex rounded-md bg-bg-surface border border-border-subtle p-0.5 shrink-0 text-[10px]">
            <button
              onClick={() => setViewTab("combined")}
              className={`px-1.5 py-0.5 rounded cursor-pointer ${
                viewTab === "combined"
                  ? "bg-violet-600 text-white font-medium"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              实时动态
            </button>
            <button
              onClick={() => setViewTab("raw")}
              className={`px-1.5 py-0.5 rounded cursor-pointer ${
                viewTab === "raw"
                  ? "bg-violet-600 text-white font-medium"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              纯输出流
            </button>
          </div>
        </div>
        <div className="h-1.5 w-full rounded-full bg-bg-elevated overflow-hidden">
          <div
            style={{
              width: agentLiveSession.active && pct === 0 ? "18%" : `${pct}%`,
            }}
            className={`h-full transition-all duration-300 ${
              agentLiveSession.active && pct === 0
                ? "bg-violet-500 animate-pulse"
                : agentLiveSession.failed > 0
                  ? "bg-amber-500"
                  : "bg-violet-500"
            }`}
          />
        </div>
      </div>

      {/* Vision / Error Real-Time Warning Banner */}
      {agentLiveSession.warningText && (
        <div className="px-3.5 py-2 border-b border-amber-500/35 bg-amber-500/12 flex items-start justify-between gap-2 text-[11px] text-amber-200">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{agentLiveSession.warningText}</span>
          </div>
          <button
            onClick={() => setSettingsModalOpen(true, "agent")}
            className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/35 border border-amber-500/40 text-amber-100 text-[10.5px] cursor-pointer"
          >
            <Settings2 className="w-3 h-3" />
            切引擎
          </button>
        </div>
      )}

      {/* Body: Tool/Event Timeline + Streaming Output */}
      {viewTab === "combined" ? (
        <div className="flex-1 min-h-0 flex flex-col divide-y divide-border-subtle/60 overflow-hidden">
          {/* Chronological Tool & Status Feed */}
          <div className="max-h-[160px] overflow-y-auto px-3.5 py-2 space-y-1 bg-bg-base/45 font-mono text-[10.5px]">
            {agentLiveSession.events.map((ev) => {
              const cls =
                ev.kind === "warning"
                  ? "text-amber-300"
                  : ev.kind === "stderr"
                    ? "text-rose-300/90"
                    : ev.kind === "tool_start"
                      ? "text-sky-300"
                      : ev.kind === "tool_done"
                        ? "text-emerald-300/90"
                        : ev.kind === "usage"
                          ? "text-indigo-300"
                          : "text-text-secondary";
              return (
                <div key={ev.id} className={`flex items-start gap-1.5 leading-snug ${cls}`}>
                  <span className="text-text-muted/70 shrink-0">{formatClock(ev.ts_ms)}</span>
                  {ev.kind === "tool_start" || ev.kind === "tool_done" ? (
                    <Wrench className="w-3 h-3 shrink-0 mt-0.5 opacity-80" />
                  ) : (
                    <Terminal className="w-3 h-3 shrink-0 mt-0.5 opacity-60" />
                  )}
                  <span className="break-all">{ev.text}</span>
                </div>
              );
            })}
            <div ref={eventsEndRef} />
          </div>

          {/* Live Token-by-Token Model Output */}
          <div className="flex-1 min-h-[130px] flex flex-col bg-bg-base/80 overflow-hidden">
            <div className="px-3.5 py-1 text-[10px] text-text-muted flex items-center justify-between border-b border-border-subtle/50">
              <span>实时模型输出流（逐字增量刷新）</span>
              <span className="font-mono">{agentLiveSession.streamingText.length} 字符</span>
            </div>
            <pre
              ref={streamBoxRef}
              onScroll={handleStreamScroll}
              className="flex-1 overflow-auto px-3.5 py-2 font-mono text-[11px] text-text-secondary whitespace-pre-wrap break-words select-text leading-relaxed"
            >
              {agentLiveSession.streamingText ||
                (agentLiveSession.active
                  ? "模型正在思考或调用工具读取资源，输出到达后将在此逐字实时滚动..."
                  : "(本次运行未产生流式文本输出)")}
            </pre>
          </div>
        </div>
      ) : (
        <pre
          ref={streamBoxRef}
          onScroll={handleStreamScroll}
          className="flex-1 min-h-[240px] max-h-[420px] overflow-auto px-3.5 py-2.5 bg-bg-base/85 font-mono text-[11px] text-text-secondary whitespace-pre-wrap break-words select-text leading-relaxed"
        >
          {agentLiveSession.streamingText || "(暂无流式文本输出)"}
        </pre>
      )}
    </div>
  );
};
