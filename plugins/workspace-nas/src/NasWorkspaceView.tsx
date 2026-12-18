import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Camera,
  ClipboardCheck,
  FolderOpen,
  Grid2X2,
  History,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import { Button, ConfirmDialog, Input, NumericField, StatusPill } from "@vexel/ui-kit";
import type {
  NasHealthResult,
  NasPollResult,
  NasTriggerMode,
  NasWorkspaceSettings,
  PluginContext,
  WorkspaceConfig,
} from "@vexel/sdk";

function readNasSettings(ws: WorkspaceConfig): NasWorkspaceSettings {
  const s = ws.settings as Partial<NasWorkspaceSettings>;
  return {
    rootPath: typeof s.rootPath === "string" ? s.rootPath : "",
    triggerMode:
      s.triggerMode === "manual" || s.triggerMode === "auto_ingest"
        ? s.triggerMode
        : "watch_notify",
    pollIntervalMinutes: typeof s.pollIntervalMinutes === "number" ? s.pollIntervalMinutes : 10,
    stabilityWindowSecs: typeof s.stabilityWindowSecs === "number" ? s.stabilityWindowSecs : 5,
    largeFileThresholdMb: typeof s.largeFileThresholdMb === "number" ? s.largeFileThresholdMb : 50,
  };
}

const MODE_LABELS: Record<NasTriggerMode, string> = {
  manual: "仅手动扫描",
  watch_notify: "定时巡检通知",
  auto_ingest: "定时自动入库",
};

export function NasWorkspaceView({ ctx }: { ctx: PluginContext }) {
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>(() => ctx.host.workspaces.list());
  const [healthMap, setHealthMap] = useState<Record<string, NasHealthResult>>({});
  const [pollMap, setPollMap] = useState<Record<string, NasPollResult>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pollingAll, setPollingAll] = useState(false);

  // Add new NAS workspace form
  const [showAdd, setShowAdd] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newName, setNewName] = useState("");
  const [newMode, setNewMode] = useState<NasTriggerMode>("watch_notify");
  const [newInterval, setNewInterval] = useState(10);
  const [newStability, setNewStability] = useState(5);
  const [newThreshold, setNewThreshold] = useState(50);
  const [newInitialSnap, setNewInitialSnap] = useState(true);
  const [probeResult, setProbeResult] = useState<NasHealthResult | null>(null);
  const [probing, setProbing] = useState(false);

  // Inline settings editor for an existing NAS workspace
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<NasWorkspaceSettings | null>(null);
  const [confirmRemoveWs, setConfirmRemoveWs] = useState<WorkspaceConfig | null>(null);
  const [removingWs, setRemovingWs] = useState(false);

  useEffect(() => {
    const sync = () => setWorkspaces(ctx.host.workspaces.list());
    const sub = ctx.host.workspaces.subscribe(sync);
    void ctx.host.workspaces.refresh().then(sync);
    return () => sub.dispose();
  }, [ctx]);

  const nasList = useMemo(
    () => workspaces.filter((w) => w.sourceKind === "nas"),
    [workspaces],
  );

  // Probe health lazily whenever NAS list changes
  useEffect(() => {
    let alive = true;
    for (const ws of nasList) {
      const s = readNasSettings(ws);
      if (!s.rootPath || healthMap[ws.id]) continue;
      ctx.host
        .call<NasHealthResult>("nas", "checkHealth", { path: s.rootPath })
        .then((res) => {
          if (alive) setHealthMap((prev) => ({ ...prev, [ws.id]: res }));
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [nasList, ctx]);

  const handleProbeNewPath = async () => {
    if (!newPath.trim()) return;
    setProbing(true);
    try {
      const res = await ctx.host.call<NasHealthResult>("nas", "checkHealth", {
        path: newPath.trim(),
      });
      setProbeResult(res);
    } catch (err) {
      setProbeResult({
        online: false,
        isDir: false,
        latencyMs: 0,
        normalizedPath: newPath.trim(),
        sampleEntries: 0,
        error: String(err),
      });
    } finally {
      setProbing(false);
    }
  };

  const handleAddNas = async () => {
    if (!newPath.trim()) return;
    setBusyId("__add__");
    try {
      const res = await ctx.host.call<{
        workspace: WorkspaceConfig;
        health: NasHealthResult;
        initialSnapshotError?: string | null;
      }>("nas", "addWorkspace", {
        name: newName.trim() || undefined,
        rootPath: newPath.trim(),
        triggerMode: newMode,
        pollIntervalMinutes: newInterval,
        stabilityWindowSecs: newStability,
        largeFileThresholdMb: newThreshold,
        createInitialSnapshot: newInitialSnap,
      });
      await ctx.host.workspaces.refresh();
      ctx.host.workspaces.setActive(res.workspace.id);
      setHealthMap((prev) => ({ ...prev, [res.workspace.id]: res.health }));
      setNewPath("");
      setNewName("");
      setProbeResult(null);
      setShowAdd(false);
      if (res.initialSnapshotError) {
        ctx.host.toast(
          "error",
          `NAS 工作区已绑定，但初始快照失败：${res.initialSnapshotError}`,
        );
      } else {
        ctx.host.toast(
          "success",
          `已绑定 NAS 共享源「${res.workspace.name}」并自动挂载 CAS 快照引擎`,
        );
      }
    } catch (err) {
      ctx.host.toast("error", `绑定 NAS 目录失败: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handlePollOne = async (ws: WorkspaceConfig, forceIngest: boolean) => {
    setBusyId(ws.id);
    try {
      const res = await ctx.host.call<NasPollResult>("nas", "pollNow", {
        workspaceId: ws.id,
        forceIngest,
      });
      setPollMap((prev) => ({ ...prev, [ws.id]: res }));
      if (!res.online) {
        ctx.host.toast("error", `${ws.name} 离线：${res.error ?? "目录不可访问"}`);
      } else if (res.autoIngestedRevision) {
        ctx.host.toast(
          "success",
          `${ws.name} 已入库新快照 ${res.autoIngestedRevision.id}（+${res.added} ~${res.modified} ⇄${res.renamed} -${res.deleted}）`,
        );
      } else if (res.hasChanges) {
        ctx.host.toast(
          "info",
          `${ws.name} 发现更新：+${res.added} / ~${res.modified} / ⇄${res.renamed} / -${res.deleted}`,
        );
      } else {
        ctx.host.toast("success", `${ws.name} 巡检完成：暂无新增变更`);
      }
    } catch (err) {
      ctx.host.toast("error", `巡检失败: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handlePollAll = async () => {
    setPollingAll(true);
    try {
      const list = await ctx.host.call<NasPollResult[]>("nas", "pollAll", {});
      const next: Record<string, NasPollResult> = {};
      let changed = 0;
      for (const r of list) {
        next[r.workspaceId] = r;
        if (r.hasChanges) changed++;
      }
      setPollMap((prev) => ({ ...prev, ...next }));
      ctx.host.toast("info", `已巡检 ${list.length} 个 NAS 源，其中 ${changed} 个存在更新`);
    } catch (err) {
      ctx.host.toast("error", `批量巡检失败: ${String(err)}`);
    } finally {
      setPollingAll(false);
    }
  };

  const handleSaveEdit = async (wsId: string) => {
    if (!editDraft) return;
    setBusyId(wsId);
    try {
      await ctx.host.call("nas", "updateSettings", {
        workspaceId: wsId,
        rootPath: editDraft.rootPath,
        triggerMode: editDraft.triggerMode,
        pollIntervalMinutes: editDraft.pollIntervalMinutes,
        stabilityWindowSecs: editDraft.stabilityWindowSecs,
        largeFileThresholdMb: editDraft.largeFileThresholdMb,
      });
      await ctx.host.workspaces.refresh();
      setEditingId(null);
      setEditDraft(null);
      ctx.host.toast("success", "已保存 NAS 同步与防半图策略");
    } catch (err) {
      ctx.host.toast("error", `保存策略失败: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex-1 h-full flex flex-col bg-vx-ground overflow-hidden">
      {/* Header Bar */}
      <div className="h-11 px-5 border-b border-vx-line-strong bg-vx-rail flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5">
          <Server className="w-4 h-4 text-vx-studio" />
          <span className="text-[13px] font-semibold text-vx-ink">NAS 共享目录同步源</span>
          <span className="vx-mono text-[10.5px] text-vx-ink-muted">
            UNC 长路径 · 防半图稳定窗口 · 自动组合 CAS 快照
          </span>
        </div>

        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={pollingAll || nasList.length === 0}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${pollingAll ? "animate-spin" : ""}`} />}
            onClick={handlePollAll}
          >
            全部巡检
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={<Plus className="w-3.5 h-3.5" />}
            onClick={() => setShowAdd((v) => !v)}
          >
            绑定 NAS 目录
          </Button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-4xl mx-auto flex flex-col gap-5">
          {/* Add New NAS Binding Form */}
          {(showAdd || nasList.length === 0) && (
            <div className="rounded-[9px] border border-vx-line-strong bg-vx-rail p-5 flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="text-[13px] font-semibold text-vx-ink">
                  绑定新的 NAS / SMB 共享目录
                </div>
                <StatusPill tone="synced">自动挂载 CAS 快照</StatusPill>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2 flex flex-col gap-1">
                  <span className="text-[11px] text-vx-ink-soft">
                    共享路径（支持 Windows UNC `\\Server\Share\中文目录`）
                  </span>
                  <div className="flex gap-1.5">
                    <Input
                      value={newPath}
                      onChange={(e) => setNewPath(e.target.value)}
                      placeholder="\\192.168.1.10\ArtVault\UI_Delivery"
                      className="flex-1 vx-mono text-[11.5px]"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<FolderOpen className="w-3.5 h-3.5" />}
                      onClick={async () => {
                        const p = await ctx.host.pickFolder("选择 NAS / 局域网共享目录");
                        if (p) setNewPath(p);
                      }}
                    >
                      选择
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={probing || !newPath.trim()}
                      icon={
                        probing ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Activity className="w-3.5 h-3.5 text-vx-studio" />
                        )
                      }
                      onClick={handleProbeNewPath}
                    >
                      探活
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-vx-ink-soft">工作区名称（可选）</span>
                  <Input
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="如：项目A-UI交付"
                  />
                </div>
              </div>

              {probeResult && (
                <div
                  className={`rounded-[6px] border px-3 py-2 text-[11.5px] flex items-center justify-between ${
                    probeResult.online
                      ? "border-vx-ok/40 bg-vx-ok/10 text-[#6ee7b7]"
                      : "border-vx-danger/40 bg-vx-danger/10 text-[#fca5a5]"
                  }`}
                >
                  <span>
                    {probeResult.online
                      ? `连通正常 · 采样 ${probeResult.sampleEntries} 项 · 延迟 ${probeResult.latencyMs}ms`
                      : probeResult.error ?? "路径不可访问"}
                  </span>
                  <span className="vx-mono text-[10.5px] opacity-80">
                    {probeResult.normalizedPath}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 items-end">
                <div className="flex flex-col gap-1">
                  <span className="text-[10.5px] text-vx-ink-muted">巡检模式</span>
                  <select
                    value={newMode}
                    onChange={(e) => setNewMode(e.target.value as NasTriggerMode)}
                    className="h-[26px] px-2 rounded-[5px] border border-vx-line bg-vx-ground text-[11.5px] text-vx-ink outline-none"
                  >
                    <option value="watch_notify">定时巡检通知</option>
                    <option value="auto_ingest">定时自动入库</option>
                    <option value="manual">仅手动扫描</option>
                  </select>
                </div>
                <NumericField
                  prefix="周期(分)"
                  value={newInterval}
                  min={1}
                  max={240}
                  onChange={(v) => setNewInterval(Math.max(1, Number(v) || 10))}
                />
                <NumericField
                  prefix="防半图(秒)"
                  value={newStability}
                  min={0}
                  max={60}
                  onChange={(v) => setNewStability(Math.max(0, Number(v) || 0))}
                />
                <NumericField
                  prefix="大文件(MB)"
                  value={newThreshold}
                  min={0}
                  max={2048}
                  onChange={(v) => setNewThreshold(Math.max(0, Number(v) || 0))}
                />
              </div>

              <div className="flex items-center justify-between pt-1">
                <label className="inline-flex items-center gap-2 text-[11.5px] text-vx-ink-soft cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newInitialSnap}
                    onChange={(e) => setNewInitialSnap(e.target.checked)}
                    className="accent-vx-studio"
                  />
                  <span>绑定后立即创建初始快照基线 (r001)</span>
                </label>

                <div className="flex gap-2">
                  {nasList.length > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => setShowAdd(false)}>
                      取消
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!newPath.trim() || busyId === "__add__"}
                    icon={
                      busyId === "__add__" ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Plus className="w-3.5 h-3.5" />
                      )
                    }
                    onClick={handleAddNas}
                  >
                    确认绑定并启用快照
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Bound NAS Workspaces */}
          {nasList.map((ws) => {
            const s = readNasSettings(ws);
            const health = healthMap[ws.id];
            const poll = pollMap[ws.id];
            const isBusy = busyId === ws.id;
            const isEditing = editingId === ws.id && editDraft !== null;

            return (
              <div
                key={ws.id}
                className="rounded-[9px] border border-vx-line-strong bg-vx-surface p-4 flex flex-col gap-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13.5px] font-semibold text-vx-ink">{ws.name}</span>
                      <StatusPill
                        tone={
                          !health ? "neutral" : health.online ? "approved" : "rejected"
                        }
                      >
                        {!health ? (
                          "待探测"
                        ) : health.online ? (
                          <span className="inline-flex items-center gap-1">
                            <Wifi className="w-3 h-3" />
                            在线 {health.latencyMs}ms
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <WifiOff className="w-3 h-3" />
                            离线
                          </span>
                        )}
                      </StatusPill>
                      <span className="px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-[10.5px] text-vx-ink-soft">
                        {MODE_LABELS[s.triggerMode]} · 每 {s.pollIntervalMinutes}m · 稳定窗口{" "}
                        {s.stabilityWindowSecs}s · 大文件 ≥{s.largeFileThresholdMb}MB 仅元数据
                      </span>
                    </div>
                    <div className="vx-mono text-[11px] text-vx-ink-muted mt-1 break-all">
                      {s.rootPath}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<Grid2X2 className="w-3 h-3" />}
                      onClick={() => {
                        ctx.host.workspaces.setActive(ws.id);
                        ctx.host.focusView("launchpad");
                      }}
                    >
                      浏览资产
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<History className="w-3 h-3" />}
                      onClick={() => {
                        ctx.host.workspaces.setActive(ws.id);
                        ctx.host.focusView("versioning");
                      }}
                    >
                      时间轴
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<ClipboardCheck className="w-3 h-3" />}
                      onClick={() => {
                        ctx.host.workspaces.setActive(ws.id);
                        ctx.host.focusView("workflow-review");
                      }}
                    >
                      审核门禁
                    </Button>
                    <Button
                      size="sm"
                      variant="studio"
                      disabled={isBusy}
                      icon={<Camera className="w-3 h-3" />}
                      onClick={() => void handlePollOne(ws, true)}
                    >
                      入库快照
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isBusy}
                      icon={<RefreshCw className={`w-3 h-3 ${isBusy ? "animate-spin" : ""}`} />}
                      onClick={() => void handlePollOne(ws, false)}
                    >
                      巡检
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title="编辑巡检、防半图与大文件策略"
                      icon={<SlidersHorizontal className="w-3 h-3" />}
                      onClick={() => {
                        if (isEditing) {
                          setEditingId(null);
                          setEditDraft(null);
                        } else {
                          setEditingId(ws.id);
                          setEditDraft(s);
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      title="解绑并移除此 NAS 工作区"
                      icon={<Trash2 className="w-3 h-3 text-vx-danger" />}
                      onClick={() => setConfirmRemoveWs(ws)}
                    />
                  </div>
                </div>

                {poll && (
                  <div className="rounded-[6px] border border-vx-line bg-vx-ground px-3 py-1.5 flex items-center justify-between text-[11px] vx-mono">
                    <span className={poll.hasChanges ? "text-[#8fd3ff]" : "text-vx-ink-muted"}>
                      {!poll.online
                        ? `巡检离线：${poll.error ?? "不可访问"}`
                        : poll.autoIngestedRevision
                          ? `已入库 ${poll.autoIngestedRevision.id} (+${poll.added} ~${poll.modified} ⇄${poll.renamed} -${poll.deleted})`
                          : poll.hasChanges
                            ? `检测到待入库更新：+${poll.added} ~${poll.modified} ⇄${poll.renamed} -${poll.deleted}`
                            : "最新巡检：与快照一致，无新增变更"}
                    </span>
                    {poll.skippedUnstable > 0 && (
                      <span className="text-vx-warn">防半图跳过 {poll.skippedUnstable} 项</span>
                    )}
                  </div>
                )}

                {isEditing && editDraft && (
                  <div className="pt-2 border-t border-vx-line flex flex-col gap-2.5">
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                      <select
                        value={editDraft.triggerMode}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            triggerMode: e.target.value as NasTriggerMode,
                          })
                        }
                        className="h-[26px] px-2 rounded-[5px] border border-vx-line bg-vx-ground text-[11px] text-vx-ink outline-none"
                      >
                        <option value="watch_notify">定时巡检通知</option>
                        <option value="auto_ingest">定时自动入库</option>
                        <option value="manual">仅手动扫描</option>
                      </select>
                      <NumericField
                        prefix="周期(分)"
                        value={editDraft.pollIntervalMinutes}
                        min={1}
                        max={240}
                        onChange={(v) =>
                          setEditDraft({
                            ...editDraft,
                            pollIntervalMinutes: Math.max(1, Number(v) || 10),
                          })
                        }
                      />
                      <NumericField
                        prefix="防半图(秒)"
                        value={editDraft.stabilityWindowSecs}
                        min={0}
                        max={60}
                        onChange={(v) =>
                          setEditDraft({
                            ...editDraft,
                            stabilityWindowSecs: Math.max(0, Number(v) || 0),
                          })
                        }
                      />
                      <NumericField
                        prefix="大文件(MB)"
                        value={editDraft.largeFileThresholdMb}
                        min={0}
                        max={2048}
                        onChange={(v) =>
                          setEditDraft({
                            ...editDraft,
                            largeFileThresholdMb: Math.max(0, Number(v) || 0),
                          })
                        }
                      />
                    </div>
                    <div className="flex justify-end gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditingId(null);
                          setEditDraft(null);
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void handleSaveEdit(ws.id)}
                      >
                        保存策略
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(confirmRemoveWs)}
        title="确认解绑并移除 NAS 工作区"
        description={
          confirmRemoveWs ? (
            <span>
              即将解绑 NAS 工作区 <strong className="text-vx-ink">{confirmRemoveWs.name}</strong>
              。NAS 共享目录上的原始文件不会被删除，但 Vexel 本地的同步配置与该工作区对应的 CAS
              快照版本记录将被一并清除。
            </span>
          ) : null
        }
        confirmText="确认移除"
        danger
        busy={removingWs}
        onCancel={() => setConfirmRemoveWs(null)}
        onConfirm={async () => {
          if (!confirmRemoveWs) return;
          setRemovingWs(true);
          try {
            await ctx.host.workspaces.remove(confirmRemoveWs.id);
            ctx.host.toast("info", `已解绑 NAS 工作区：${confirmRemoveWs.name}`);
            setConfirmRemoveWs(null);
          } catch (err) {
            ctx.host.toast("error", `移除失败: ${String(err)}`);
          } finally {
            setRemovingWs(false);
          }
        }}
      />
    </div>
  );
}
