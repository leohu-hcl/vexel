import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, Check, FolderSearch, Image as ImageIcon, Play } from "lucide-react";
import { Button, Input, NumericField, SegmentedControl, StatusPill, type StatusTone } from "@vexel/ui-kit";
import type {
  AgentDirectoryReviewRecord,
  AgentGlobalConfig,
  AgentItemReviewRecord,
  AgentStreamEvent,
  AgentToolStatus,
  AgentVerdict,
  PluginContext,
  ReviewListResult,
  WorkspaceConfig,
} from "@vexel/sdk";
import { AgentSettingsBar } from "./AgentSettingsBar";
import { AgentStreamConsole } from "./AgentStreamConsole";

const DEFAULT_CFG: AgentGlobalConfig = {
  activeTool: "agy",
  timeoutSecs: 240,
  writebackMode: "advisory",
  customPrompt: "",
  profiles: {},
};

const VERDICT_META: Record<AgentVerdict, { label: string; tone: StatusTone }> = {
  approve: { label: "建议放行", tone: "approved" },
  needs_review: { label: "需人工复核", tone: "pending" },
  reject: { label: "建议返修", tone: "rejected" },
};

export function makeAgentWorkflowView(ctx: PluginContext) {
  return function AgentWorkflowView({ workspace }: { workspace: WorkspaceConfig | null }) {
    const [config, setConfig] = useState<AgentGlobalConfig>(DEFAULT_CFG);
    const [tools, setTools] = useState<AgentToolStatus[]>([]);
    const [events, setEvents] = useState<AgentStreamEvent[]>([]);
    const [runningRunId, setRunningRunId] = useState<string | null>(null);
    const [mode, setMode] = useState<"single" | "directory">("single");
    const [workspaceAssets, setWorkspaceAssets] = useState<string[]>([]);
    const [selectedRelPath, setSelectedRelPath] = useState("");
    const [dirPrefix, setDirPrefix] = useState("");
    const [maxImages, setMaxImages] = useState(12);
    const [itemReviews, setItemReviews] = useState<AgentItemReviewRecord[]>([]);
    const [dirReviews, setDirReviews] = useState<AgentDirectoryReviewRecord[]>([]);

    const loadMeta = useCallback(async () => {
      try {
        const [cfg, det] = await Promise.all([
          ctx.host.call<AgentGlobalConfig>("agent", "getConfig"),
          ctx.host.call<AgentToolStatus[]>("agent", "detectTools"),
        ]);
        setConfig(cfg);
        setTools(det);
      } catch {
        // mock fallback
      }
    }, []);

    const loadWorkspaceData = useCallback(async () => {
      if (!workspace) return;
      try {
        const [revList, items, dirs] = await Promise.all([
          ctx.host.call<ReviewListResult>("review", "list", { workspaceId: workspace.id }),
          ctx.host.call<AgentItemReviewRecord[]>("agent", "listItemReviews", {
            workspaceId: workspace.id,
            limit: 40,
          }),
          ctx.host.call<AgentDirectoryReviewRecord[]>("agent", "listDirectoryReviews", {
            workspaceId: workspace.id,
            limit: 20,
          }),
        ]);
        const paths = revList.items.map((i) => i.relPath);
        setWorkspaceAssets(paths);
        setItemReviews(items);
        setDirReviews(dirs);

        const sel = ctx.host.selection.getAsset();
        if (sel && sel.assetRef.workspaceId === workspace.id) {
          setSelectedRelPath(sel.assetRef.relPath);
        } else if (paths.length > 0 && !selectedRelPath) {
          setSelectedRelPath(paths[0]);
        }
      } catch {
        // ignore
      }
    }, [workspace?.id]);

    useEffect(() => {
      void loadMeta();
    }, [loadMeta]);

    useEffect(() => {
      void loadWorkspaceData();
    }, [loadWorkspaceData]);

    useEffect(() => {
      const sub = ctx.host.onEvent<AgentStreamEvent>("vexel:agent-stream", (ev) => {
        setEvents((prev) => [...prev.slice(-300), ev]);
      });
      return () => sub.dispose();
    }, []);

    const dirOptions = useMemo(() => {
      const set = new Set<string>([""]);
      for (const p of workspaceAssets) {
        const idx = p.lastIndexOf("/");
        if (idx > 0) set.add(p.slice(0, idx));
      }
      return Array.from(set).sort();
    }, [workspaceAssets]);

    const handleSaveConfig = useCallback(async (next: AgentGlobalConfig) => {
      const saved = await ctx.host.call<AgentGlobalConfig>("agent", "setConfig", next);
      setConfig(saved);
      ctx.host.toast("success", "AI Agent CLI 配置已保存");
    }, []);

    const handleRunSingle = async () => {
      if (!workspace || !selectedRelPath) {
        ctx.host.toast("error", "请先选择要审阅的目标资产");
        return;
      }
      const runId = `single-${Date.now()}`;
      setRunningRunId(runId);
      setEvents([]);
      try {
        await ctx.host.call("agent", "setConfig", config);
        const rec = await ctx.host.call<AgentItemReviewRecord>("agent", "runSingle", {
          runId,
          workspaceId: workspace.id,
          relPath: selectedRelPath,
          tool: config.activeTool,
        });
        setItemReviews((prev) => [rec, ...prev]);
        ctx.host.toast("success", `AI 审图完成：${VERDICT_META[rec.verdict].label} (${rec.durationMs}ms)`);
      } catch (err) {
        ctx.host.toast("error", `AI 单图审阅失败: ${String(err)}`);
      } finally {
        setRunningRunId(null);
      }
    };

    const handleRunDirectory = async () => {
      if (!workspace) return;
      const runId = `dir-${Date.now()}`;
      setRunningRunId(runId);
      setEvents([]);
      try {
        await ctx.host.call("agent", "setConfig", config);
        const rec = await ctx.host.call<AgentDirectoryReviewRecord>("agent", "runDirectory", {
          runId,
          workspaceId: workspace.id,
          dirPrefix,
          tool: config.activeTool,
          maxImages,
        });
        setDirReviews((prev) => [rec, ...prev]);
        ctx.host.toast("success", `整包目录联合审核完成：${VERDICT_META[rec.verdict].label}`);
      } catch (err) {
        ctx.host.toast("error", `目录联合审核失败: ${String(err)}`);
      } finally {
        setRunningRunId(null);
      }
    };

    const handleCancel = async () => {
      try {
        await ctx.host.call("agent", "cancel", { runId: runningRunId ?? "*" });
        ctx.host.toast("info", "已发送中止信号给 Agent CLI");
      } catch (err) {
        ctx.host.toast("error", `中止失败: ${String(err)}`);
      }
    };

    const applyToReviewGate = async (rec: AgentItemReviewRecord) => {
      if (!workspace) return;
      const status =
        rec.verdict === "approve"
          ? "approved"
          : rec.verdict === "reject"
            ? "rejected"
            : "pending";
      try {
        await ctx.host.call("review", "set", {
          workspaceId: workspace.id,
          relPath: rec.relPath,
          contentHash: rec.contentHash,
          status,
          humanNote: `[AI/${rec.tool}] ${rec.suggestedNote || rec.summary}`,
          actor: "agent",
        });
        ctx.host.toast("success", `已将 AI 结论回写至审核门禁：${rec.relPath}`);
      } catch (err) {
        ctx.host.toast("error", `回写失败: ${String(err)}`);
      }
    };

    return (
      <div className="flex-1 min-h-0 flex flex-col bg-vx-ground/92">
        <div className="h-10 px-4 border-b border-vx-line bg-vx-rail flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2">
            <Bot className="w-4 h-4 text-vx-studio" />
            <span className="text-[12.5px] font-semibold text-vx-ink">
              {workspace ? `${workspace.name} · AI Agent 联合审图` : "AI Agent 多 CLI 联合审图"}
            </span>
          </div>
          <SegmentedControl
            value={mode}
            onChange={setMode}
            options={[
              { value: "single", label: "单图精审" },
              { value: "directory", label: "整包目录联合审" },
            ]}
          />
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4">
          <AgentSettingsBar
            ctx={ctx}
            config={config}
            tools={tools}
            onConfigChange={setConfig}
            onSaveConfig={handleSaveConfig}
            onRedetect={loadMeta}
          />

          {/* Task launcher */}
          {!workspace ? (
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-6 text-center text-[12px] text-vx-ink-muted">
              请先打开任意本地或 NAS 工作区，即可对单张切图或整个子目录发起 AI 联合审图。
            </div>
          ) : (
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
              {mode === "single" ? (
                <div className="flex flex-wrap items-center gap-2">
                  <ImageIcon className="w-4 h-4 text-vx-ink-soft shrink-0" />
                  <select
                    value={selectedRelPath}
                    onChange={(e) => setSelectedRelPath(e.target.value)}
                    className="flex-1 min-w-[260px] h-7 rounded-[6px] border border-vx-line bg-vx-surface px-2 vx-mono text-[12px] text-vx-ink"
                  >
                    {workspaceAssets.length === 0 && <option value="">当前工作区暂无资产</option>}
                    {workspaceAssets.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={Boolean(runningRunId) || !selectedRelPath}
                    icon={<Play className="w-3.5 h-3.5" />}
                    onClick={() => void handleRunSingle()}
                  >
                    启动单图 AI 审阅
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <FolderSearch className="w-4 h-4 text-vx-ink-soft shrink-0" />
                  <Input
                    list="vexel-agent-dirs"
                    value={dirPrefix}
                    onChange={(e) => setDirPrefix(e.target.value)}
                    placeholder="目录前缀（留空表示整个工作区根目录）"
                    className="flex-1 min-w-[220px] vx-mono"
                  />
                  <datalist id="vexel-agent-dirs">
                    {dirOptions.map((d) => (
                      <option key={d} value={d}>
                        {d || "(根目录)"}
                      </option>
                    ))}
                  </datalist>
                  <NumericField
                    prefix="最多图数"
                    value={maxImages}
                    min={1}
                    max={24}
                    onChange={(v) => setMaxImages(Math.min(24, Math.max(1, Number(v) || 12)))}
                    className="w-[120px]"
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={Boolean(runningRunId)}
                    icon={<Play className="w-3.5 h-3.5" />}
                    onClick={() => void handleRunDirectory()}
                  >
                    启动整包联合审核
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* Live stream console */}
          <AgentStreamConsole
            events={events}
            running={Boolean(runningRunId)}
            onCancel={() => void handleCancel()}
            onClear={() => setEvents([])}
          />

          {/* Persisted review history */}
          {workspace && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Single asset history */}
              <div className="rounded-[8px] border border-vx-line bg-vx-rail overflow-hidden flex flex-col">
                <div className="px-3.5 py-2 border-b border-vx-line text-[12px] font-medium text-vx-ink">
                  单图 AI 审阅记录 ({itemReviews.length})
                </div>
                <div className="max-h-[300px] overflow-y-auto divide-y divide-vx-line">
                  {itemReviews.length === 0 ? (
                    <div className="p-4 text-[12px] text-vx-ink-muted text-center">暂无记录</div>
                  ) : (
                    itemReviews.map((rec) => (
                      <div key={rec.id} className="p-3 flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="vx-mono text-[12px] text-vx-ink truncate font-medium">
                            {rec.relPath}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <StatusPill tone={VERDICT_META[rec.verdict].tone}>
                              {VERDICT_META[rec.verdict].label}
                            </StatusPill>
                            <span className="vx-mono text-[10px] text-vx-ink-muted">
                              {rec.tool} · {(rec.durationMs / 1000).toFixed(1)}s
                            </span>
                          </div>
                        </div>
                        <p className="text-[12px] text-vx-ink-soft">{rec.summary}</p>
                        {rec.findings.length > 0 && (
                          <ul className="list-disc pl-4 text-[11.5px] text-vx-ink-muted">
                            {rec.findings.map((f, i) => (
                              <li key={i}>{f}</li>
                            ))}
                          </ul>
                        )}
                        <div className="flex items-center justify-end">
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Check className="w-3 h-3" />}
                            onClick={() => void applyToReviewGate(rec)}
                          >
                            采纳并回写审核门禁
                          </Button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Directory joint review history */}
              <div className="rounded-[8px] border border-vx-line bg-vx-rail overflow-hidden flex flex-col">
                <div className="px-3.5 py-2 border-b border-vx-line text-[12px] font-medium text-vx-ink">
                  目录联合审阅记录 ({dirReviews.length})
                </div>
                <div className="max-h-[300px] overflow-y-auto divide-y divide-vx-line">
                  {dirReviews.length === 0 ? (
                    <div className="p-4 text-[12px] text-vx-ink-muted text-center">暂无记录</div>
                  ) : (
                    dirReviews.map((rec) => (
                      <div key={rec.id} className="p-3 flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="vx-mono text-[12px] text-vx-ink font-medium truncate">
                            {rec.dirPrefix || "(工作区根目录)"} ({rec.assetCount} 项)
                          </span>
                          <StatusPill tone={VERDICT_META[rec.verdict].tone}>
                            {VERDICT_META[rec.verdict].label}
                          </StatusPill>
                        </div>
                        <p className="text-[12px] text-vx-ink-soft">{rec.summary}</p>
                        {rec.issues.length > 0 && (
                          <div className="flex flex-col gap-1 mt-1">
                            {rec.issues.slice(0, 6).map((iss, idx) => (
                              <div
                                key={idx}
                                className="rounded bg-vx-surface border border-vx-line px-2 py-1 text-[11px]"
                              >
                                <span className="vx-mono text-vx-warn mr-1.5">[{iss.category}]</span>
                                <span className="vx-mono text-vx-ink">{iss.relPath}</span>
                                <div className="text-vx-ink-soft mt-0.5">{iss.message}</div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };
}
