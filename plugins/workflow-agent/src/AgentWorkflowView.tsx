import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, Check, Crosshair, FolderSearch, Image as ImageIcon, Play, Search } from "lucide-react";
import {
  Button,
  Input,
  NumericField,
  SegmentedControl,
  Select,
  StatusPill,
  ViewHeader,
  type StatusTone,
} from "@vexel/ui-kit";
import type { PluginContext, WorkspaceConfig } from "@vexel/sdk";
import type { LocalScanResult } from "@vexel/contracts/workspace";
import type { ReviewListResult } from "@vexel/contracts/review";
import type {
  AgentDirectoryReviewRecord,
  AgentGlobalConfig,
  AgentItemReviewRecord,
  AgentStreamEvent,
  AgentToolStatus,
  AgentVerdict,
} from "./types";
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
    const [assetSearch, setAssetSearch] = useState("");
    const [selectedRelPath, setSelectedRelPath] = useState("");
    const [dirPrefix, setDirPrefix] = useState("");
    const [maxImages, setMaxImages] = useState(12);
    const [itemReviews, setItemReviews] = useState<AgentItemReviewRecord[]>([]);
    const [dirReviews, setDirReviews] = useState<AgentDirectoryReviewRecord[]>([]);
    const [allWorkspaces, setAllWorkspaces] = useState<WorkspaceConfig[]>(() =>
      ctx.host.workspaces.list(),
    );
    const [hasReviewView, setHasReviewView] = useState<boolean>(() =>
      ctx.host.intents.canHandle("review.applyVerdict"),
    );

    useEffect(() => {
      const syncWs = () => setAllWorkspaces(ctx.host.workspaces.list());
      const syncContrib = () => setHasReviewView(ctx.host.intents.canHandle("review.applyVerdict"));
      const subWs = ctx.host.workspaces.subscribe(syncWs);
      const subContrib = ctx.host.contributions.subscribe(syncContrib);
      return () => {
        subWs.dispose();
        subContrib.dispose();
      };
    }, []);

    const selectableWorkspaces = useMemo(
      () => allWorkspaces.filter((w) => w.sourceKind !== "adhoc"),
      [allWorkspaces],
    );

    const activeWs = useMemo(
      () =>
        workspace && workspace.sourceKind !== "adhoc"
          ? workspace
          : (selectableWorkspaces[0] ?? null),
      [workspace, selectableWorkspaces],
    );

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
      if (!activeWs) return;
      try {
        const fetchPaths = async (): Promise<string[]> => {
          if (hasReviewView) {
            try {
              const revList = await ctx.host.call<ReviewListResult>("review", "list", {
                workspaceId: activeWs.id,
              });
              return revList.items.map((i) => i.relPath);
            } catch {
              // Fall back to direct workspace scan if review plugin is disabled or unavailable
            }
          }
          const scan = await ctx.host.call<LocalScanResult>("local", "scan", {
            workspaceId: activeWs.id,
          });
          return scan.entries.map((e) => e.assetRef.relPath);
        };

        const [paths, items, dirs] = await Promise.all([
          fetchPaths(),
          ctx.host.call<AgentItemReviewRecord[]>("agent", "listItemReviews", {
            workspaceId: activeWs.id,
            limit: 40,
          }),
          ctx.host.call<AgentDirectoryReviewRecord[]>("agent", "listDirectoryReviews", {
            workspaceId: activeWs.id,
            limit: 20,
          }),
        ]);
        setWorkspaceAssets(paths);
        setItemReviews(items);
        setDirReviews(dirs);

        const sel = ctx.host.selection.getAsset();
        if (sel && sel.assetRef.workspaceId === activeWs.id) {
          setSelectedRelPath(sel.assetRef.relPath);
        } else if (paths.length > 0) {
          setSelectedRelPath((prev) => (prev && paths.includes(prev) ? prev : paths[0]));
        } else {
          setSelectedRelPath("");
        }
      } catch {
        // ignore
      }
    }, [activeWs?.id, hasReviewView]);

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

    const filteredAssets = useMemo(() => {
      const q = assetSearch.trim().toLowerCase();
      const matched = q
        ? workspaceAssets.filter((p) => p.toLowerCase().includes(q))
        : workspaceAssets;
      const capped = matched.slice(0, 200);
      if (selectedRelPath && matched.includes(selectedRelPath) && !capped.includes(selectedRelPath)) {
        capped.unshift(selectedRelPath);
      }
      return { total: matched.length, options: capped };
    }, [workspaceAssets, assetSearch, selectedRelPath]);

    const handleUseSelectedAsset = () => {
      const sel = ctx.host.selection.getAsset();
      if (!activeWs || !sel) {
        ctx.host.toast(
          "info",
          hasReviewView
            ? "当前尚未选中任何资产，请先在画廊或审核门禁点击目标图片"
            : "当前尚未选中任何资产，请先在画廊点击目标图片",
        );
        return;
      }
      if (sel.assetRef.workspaceId !== activeWs.id) {
        ctx.host.toast("info", "当前选中资产属于其他工作区，请先切换工作区");
        return;
      }
      setAssetSearch("");
      setSelectedRelPath(sel.assetRef.relPath);
      ctx.host.toast("success", `已锁定目标资产：${sel.assetRef.relPath}`);
    };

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
      if (!activeWs || !selectedRelPath) {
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
          workspaceId: activeWs.id,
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
      if (!activeWs) return;
      const runId = `dir-${Date.now()}`;
      setRunningRunId(runId);
      setEvents([]);
      try {
        await ctx.host.call("agent", "setConfig", config);
        const rec = await ctx.host.call<AgentDirectoryReviewRecord>("agent", "runDirectory", {
          runId,
          workspaceId: activeWs.id,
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
      if (!activeWs || !hasReviewView) return;
      const status =
        rec.verdict === "approve"
          ? "approved"
          : rec.verdict === "reject"
            ? "rejected"
            : "pending";
      try {
        const handled = await ctx.host.intents.invoke("review.applyVerdict", {
          workspaceId: activeWs.id,
          relPath: rec.relPath,
          contentHash: rec.contentHash,
          status,
          humanNote: `[AI/${rec.tool}] ${rec.suggestedNote || rec.summary}`,
          actor: "agent",
        });
        if (handled) {
          ctx.host.toast("success", `已将 AI 结论回写至审核门禁：${rec.relPath}`);
        } else {
          ctx.host.toast("info", "当前未启用审核门禁插件，无法回写");
        }
      } catch (err) {
        ctx.host.toast("error", `回写失败: ${String(err)}`);
      }
    };

    return (
      <div className="flex-1 min-h-0 flex flex-col bg-vx-ground">
        <ViewHeader
          left={
            <>
              <Bot className="w-4 h-4 text-vx-studio shrink-0" />
              <span className="text-[12.5px] font-semibold text-vx-ink truncate">
                AI 联合审图
              </span>
            </>
          }
          right={
            <SegmentedControl
              value={mode}
              onChange={setMode}
              options={[
                { value: "single", label: "单图精审" },
                { value: "directory", label: "目录联合审" },
              ]}
            />
          }
        />

        <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-4">
          <AgentSettingsBar
            ctx={ctx}
            config={config}
            tools={tools}
            hasReviewView={hasReviewView}
            onConfigChange={setConfig}
            onSaveConfig={handleSaveConfig}
            onRedetect={loadMeta}
          />

          {/* Task launcher */}
          {!activeWs ? (
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-6 text-center text-[12px] text-vx-ink-muted">
              请先打开任意本地或 NAS 工作区，即可对单张切图或整个子目录发起 AI 联合审图。
            </div>
          ) : (
            <div className="rounded-[8px] border border-vx-line bg-vx-rail p-4 flex flex-col gap-3">
              {mode === "single" ? (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-vx-ink-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <Input
                        value={assetSearch}
                        onChange={(e) => {
                          const nextQ = e.target.value;
                          setAssetSearch(nextQ);
                          const lower = nextQ.trim().toLowerCase();
                          if (lower) {
                            const firstHit = workspaceAssets.find((p) =>
                              p.toLowerCase().includes(lower),
                            );
                            if (firstHit) setSelectedRelPath(firstHit);
                          }
                        }}
                        placeholder="搜索文件名过滤…"
                        className="pl-7 w-[190px]"
                      />
                    </div>
                    <Select
                      value={selectedRelPath}
                      onChange={(e) => setSelectedRelPath(e.target.value)}
                      leadingIcon={<ImageIcon className="w-3.5 h-3.5" />}
                      wrapperClassName="flex-1 min-w-[240px]"
                      className="vx-mono"
                    >
                      {filteredAssets.options.length === 0 && (
                        <option value="">
                          {workspaceAssets.length === 0 ? "当前工作区暂无资产" : "无匹配资产"}
                        </option>
                      )}
                      {filteredAssets.options.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </Select>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<Crosshair className="w-3.5 h-3.5" />}
                      onClick={handleUseSelectedAsset}
                      title="同步画廊或审核页当前选中的资产"
                    >
                      跟随当前选中
                    </Button>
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
                  {filteredAssets.total > 200 && (
                    <div className="text-[10.5px] vx-mono text-vx-ink-muted">
                      匹配 {filteredAssets.total} 项（下拉仅渲染前 200 项，请输入左侧关键词缩小范围，或点「跟随当前选中」）
                    </div>
                  )}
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
          {activeWs && (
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
                        {hasReviewView && (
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
                        )}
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
