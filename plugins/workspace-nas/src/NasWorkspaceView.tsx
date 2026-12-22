import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Camera,
  Check,
  ClipboardCheck,
  FolderOpen,
  Grid2X2,
  HardDrive,
  History,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Input,
  NumericField,
  SegmentedControl,
  Select,
  StatusPill,
  ViewHeader,
} from "@vexel/ui-kit";
import type { PluginContext, WorkspaceConfig } from "@vexel/sdk";
import type {
  NasHealthResult,
  NasPollResult,
  NasTriggerMode,
  NasWorkspaceSettings,
} from "./types";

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

function extractFolderBaseName(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function NasWorkspaceView({ ctx }: { ctx: PluginContext }) {
  const { t, locale } = ctx.i18n.useTranslation();
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>(() => ctx.host.workspaces.list());
  const [healthMap, setHealthMap] = useState<Record<string, NasHealthResult>>({});
  const [pollMap, setPollMap] = useState<Record<string, NasPollResult>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pollingAll, setPollingAll] = useState(false);

  // Add new NAS workspace form
  const [showAdd, setShowAdd] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [wsNameMode, setWsNameMode] = useState<"default" | "custom">("default");
  const [newName, setNewName] = useState("");
  const [nameEditedManually, setNameEditedManually] = useState(false);
  const [newMode, setNewMode] = useState<NasTriggerMode>("watch_notify");
  const [newInterval, setNewInterval] = useState(10);
  const [newStability, setNewStability] = useState(5);
  const [newThreshold, setNewThreshold] = useState(50);
  const [newInitialSnap, setNewInitialSnap] = useState(true);
  const [probeResult, setProbeResult] = useState<NasHealthResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [storageDir, setStorageDir] = useState<string | null>(null);

  // Inline rename state for existing NAS workspaces
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  // Inline settings editor for an existing NAS workspace
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<NasWorkspaceSettings | null>(null);
  const [confirmRemoveWs, setConfirmRemoveWs] = useState<WorkspaceConfig | null>(null);
  const [removingWs, setRemovingWs] = useState(false);
  const [contribTick, setContribTick] = useState(0);

  useEffect(() => {
    const sync = () => {
      setWorkspaces(ctx.host.workspaces.list());
      void ctx.host.getStorageDir().then((d) => setStorageDir(d));
    };
    const sub = ctx.host.workspaces.subscribe(sync);
    const subContrib = ctx.host.contributions.subscribe(() => setContribTick((t) => t + 1));
    void ctx.host.workspaces.refresh().then(sync);
    return () => {
      sub.dispose();
      subContrib.dispose();
    };
  }, [ctx]);

  const hasLaunchpad = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("workspace.openGallery");
  }, [contribTick, ctx]);

  const hasVersioning = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("versioning.openTimeline");
  }, [contribTick, ctx]);

  const hasReview = useMemo(() => {
    void contribTick;
    return ctx.host.intents.canHandle("review.openGate");
  }, [contribTick, ctx]);

  const updateNewPath = (nextPath: string) => {
    setNewPath(nextPath);
    if (!nameEditedManually) {
      setNewName(extractFolderBaseName(nextPath));
    }
  };

  const derivedDefaultName = extractFolderBaseName(newPath);

  const modeLabels = useMemo<Record<NasTriggerMode, string>>(
    () => ({
      manual: t("nas.mode.manual"),
      watch_notify: t("nas.mode.watchNotify"),
      auto_ingest: t("nas.mode.autoIngest"),
    }),
    [t, locale],
  );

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
      const resolvedName =
        wsNameMode === "custom"
          ? newName.trim() || derivedDefaultName || undefined
          : derivedDefaultName || undefined;
      const res = await ctx.host.call<{
        workspace: WorkspaceConfig;
        health: NasHealthResult;
        initialSnapshotError?: string | null;
      }>("nas", "addWorkspace", {
        name: resolvedName,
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
      setNameEditedManually(false);
      setWsNameMode("default");
      setProbeResult(null);
      setShowAdd(false);
      if (res.initialSnapshotError) {
        ctx.host.toast(
          "error",
          t("nas.toast.boundSnapshotFailed", { error: res.initialSnapshotError }),
        );
      } else {
        ctx.host.toast("success", t("nas.toast.boundSuccess", { name: res.workspace.name }));
      }
    } catch (err) {
      ctx.host.toast("error", t("nas.toast.bindFailed", { error: String(err) }));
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
        ctx.host.toast(
          "error",
          t("nas.toast.pollOffline", {
            name: ws.name,
            error: res.error ?? t("nas.status.dirInaccessible"),
          }),
        );
      } else if (res.autoIngestedRevision) {
        ctx.host.toast(
          "success",
          t("nas.toast.pollIngested", {
            name: ws.name,
            id: res.autoIngestedRevision.id,
            added: res.added,
            modified: res.modified,
            renamed: res.renamed,
            deleted: res.deleted,
          }),
        );
      } else if (res.hasChanges) {
        ctx.host.toast(
          "info",
          t("nas.toast.pollChanges", {
            name: ws.name,
            added: res.added,
            modified: res.modified,
            renamed: res.renamed,
            deleted: res.deleted,
          }),
        );
      } else {
        ctx.host.toast("success", t("nas.toast.pollNoChanges", { name: ws.name }));
      }
    } catch (err) {
      ctx.host.toast("error", t("nas.toast.pollOneFailed", { error: String(err) }));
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
      ctx.host.toast("info", t("nas.toast.pollAllDone", { count: list.length, changed }));
    } catch (err) {
      ctx.host.toast("error", t("nas.toast.pollAllFailed", { error: String(err) }));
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
      ctx.host.toast("success", t("nas.toast.policySaved"));
    } catch (err) {
      ctx.host.toast("error", t("nas.toast.policySaveFailed", { error: String(err) }));
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmRename = async (wsId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      ctx.host.toast("error", t("nas.toast.nameRequired"));
      return;
    }
    setBusyId(wsId);
    try {
      await ctx.host.workspaces.rename(wsId, trimmed);
      setRenamingId(null);
      setRenameDraft("");
      ctx.host.toast("success", t("nas.toast.renamed", { name: trimmed }));
    } catch (err) {
      ctx.host.toast("error", t("nas.toast.renameFailed", { error: String(err) }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex-1 h-full flex flex-col bg-vx-ground overflow-hidden">
      {/* Unified 40px ViewHeader */}
      <ViewHeader
        left={
          <>
            <Server className="w-4 h-4 text-vx-studio shrink-0" />
            <span className="vx-display text-[13px] font-semibold tracking-[-0.015em] text-vx-ink whitespace-nowrap">
              {t("nas.header.title")}
            </span>
            <span className="vx-mono text-[10.5px] text-vx-ink-muted truncate hidden md:inline">
              {t("nas.header.subtitle")}
            </span>
          </>
        }
        right={
          <>
            <Button
              size="sm"
              variant="ghost"
              title={
                storageDir
                  ? t("nas.header.vaultTooltipWithDir", { dir: storageDir })
                  : t("nas.header.vaultTooltipDefault")
              }
              icon={<HardDrive className="w-3.5 h-3.5 text-vx-ink-soft" />}
              onClick={() => ctx.host.openStorageSettings()}
            >
              {t("nas.header.vaultBtn")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={pollingAll || nasList.length === 0}
              icon={<RefreshCw className={`w-3.5 h-3.5 ${pollingAll ? "animate-spin" : ""}`} />}
              onClick={handlePollAll}
            >
              {t("nas.header.pollAllBtn")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => setShowAdd((v) => !v)}
            >
              {t("nas.header.bindBtn")}
            </Button>
          </>
        }
      />

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-4xl mx-auto flex flex-col gap-5">
          {/* Add New NAS Binding Form */}
          {(showAdd || nasList.length === 0) && (
            <div className="rounded-[8px] border border-vx-line-strong bg-vx-rail p-5 flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div className="text-[13px] font-semibold text-vx-ink">
                  {t("nas.addForm.title")}
                </div>
                <StatusPill tone="synced">{t("nas.addForm.autoCasPill")}</StatusPill>
              </div>

              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-vx-ink-soft">
                    {t("nas.addForm.pathLabel")}
                  </span>
                  <div className="flex gap-1.5">
                    <Input
                      value={newPath}
                      onChange={(e) => updateNewPath(e.target.value)}
                      placeholder={t("nas.addForm.pathPlaceholder")}
                      className="flex-1 vx-mono text-[11.5px]"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<FolderOpen className="w-3.5 h-3.5" />}
                      onClick={async () => {
                        const p = await ctx.host.pickFolder(t("nas.addForm.pickFolderTitle"));
                        if (p) updateNewPath(p);
                      }}
                    >
                      {t("nas.addForm.browseBtn")}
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
                      {t("nas.addForm.probeBtn")}
                    </Button>
                  </div>
                </div>

                {/* Workspace creation mode: default vs custom name */}
                <div className="rounded-[6px] border border-vx-line bg-vx-surface p-3 flex flex-col gap-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11.5px] font-medium text-vx-ink">
                      {t("nas.addForm.namingModeLabel")}
                    </span>
                    <SegmentedControl
                      value={wsNameMode}
                      onChange={(next) => {
                        setWsNameMode(next);
                        if (next === "custom" && !newName.trim() && derivedDefaultName) {
                          setNewName(derivedDefaultName);
                        }
                      }}
                      options={[
                        { value: "default", label: t("nas.addForm.nameModeDefault") },
                        { value: "custom", label: t("nas.addForm.nameModeCustom") },
                      ]}
                    />
                  </div>

                  {wsNameMode === "default" ? (
                    <div className="text-[11.5px] text-vx-ink-soft flex items-center justify-between gap-2">
                      <span>
                        {t("nas.addForm.autoNamePrefix")}
                        <strong className="text-vx-ink ml-1">
                          {derivedDefaultName || t("nas.addForm.autoNamePlaceholder")}
                        </strong>
                      </span>
                      <span className="text-[10.5px] text-vx-ink-muted shrink-0">
                        {t("nas.addForm.renameLaterHint")}
                      </span>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-vx-ink-soft">
                          {t("nas.addForm.customNameLabel")}
                        </span>
                        {derivedDefaultName && newName !== derivedDefaultName && (
                          <button
                            type="button"
                            onClick={() => {
                              setNewName(derivedDefaultName);
                              setNameEditedManually(false);
                            }}
                            className="text-[10.5px] text-vx-studio hover:underline cursor-pointer"
                          >
                            {t("nas.addForm.restoreFolderName", { name: derivedDefaultName })}
                          </button>
                        )}
                      </div>
                      <Input
                        value={newName}
                        onChange={(e) => {
                          setNewName(e.target.value);
                          setNameEditedManually(e.target.value.trim().length > 0);
                        }}
                        placeholder={derivedDefaultName || t("nas.addForm.customNamePlaceholder")}
                      />
                    </div>
                  )}

                  {/* Explicit local CAS vault directory indicator */}
                  <div className="pt-2 border-t border-vx-line/70 flex items-center justify-between gap-2 flex-wrap text-[11px]">
                    <span className="text-vx-ink-muted truncate">
                      {t("nas.addForm.localVaultLabel")}
                      <code className="vx-mono text-vx-ink-soft ml-1">
                        {storageDir ?? t("nas.addForm.defaultLocalDir")}
                      </code>
                    </span>
                    <button
                      type="button"
                      onClick={() => ctx.host.openStorageSettings()}
                      className="text-vx-studio hover:underline cursor-pointer whitespace-nowrap shrink-0"
                    >
                      {t("nas.addForm.changeVaultDirBtn")}
                    </button>
                  </div>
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
                      ? t("nas.probe.online", {
                          count: probeResult.sampleEntries,
                          ms: probeResult.latencyMs,
                        })
                      : probeResult.error ?? t("nas.probe.pathInaccessible")}
                  </span>
                  <span className="vx-mono text-[10.5px] opacity-80">
                    {probeResult.normalizedPath}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 items-end">
                <div className="flex flex-col gap-1">
                  <span className="text-[10.5px] text-vx-ink-muted">
                    {t("nas.policy.triggerModeLabel")}
                  </span>
                  <Select
                    size="sm"
                    value={newMode}
                    onChange={(e) => setNewMode(e.target.value as NasTriggerMode)}
                    className="h-[26px] bg-vx-ground text-[11.5px]"
                  >
                    <option value="watch_notify">{modeLabels.watch_notify}</option>
                    <option value="auto_ingest">{modeLabels.auto_ingest}</option>
                    <option value="manual">{modeLabels.manual}</option>
                  </Select>
                </div>
                <NumericField
                  prefix={t("nas.policy.intervalPrefix")}
                  value={newInterval}
                  min={1}
                  max={240}
                  onChange={(v) => setNewInterval(Math.max(1, Number(v) || 10))}
                />
                <NumericField
                  prefix={t("nas.policy.stabilityPrefix")}
                  value={newStability}
                  min={0}
                  max={60}
                  onChange={(v) => setNewStability(Math.max(0, Number(v) || 0))}
                />
                <NumericField
                  prefix={t("nas.policy.largeFilePrefix")}
                  value={newThreshold}
                  min={0}
                  max={2048}
                  onChange={(v) => setNewThreshold(Math.max(0, Number(v) || 0))}
                />
              </div>

              <div className="flex items-center justify-between pt-1">
                <Checkbox
                  checked={newInitialSnap}
                  onChange={setNewInitialSnap}
                  label={t("nas.addForm.initialSnapshotLabel")}
                />

                <div className="flex gap-2">
                  {nasList.length > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => setShowAdd(false)}>
                      {t("nas.common.cancel")}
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
                    {t("nas.addForm.submitBtn")}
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
                className="rounded-[8px] border border-vx-line-strong bg-vx-surface p-4 flex flex-col gap-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {renamingId === ws.id ? (
                        <div className="flex items-center gap-1">
                          <Input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleConfirmRename(ws.id);
                              } else if (e.key === "Escape") {
                                setRenamingId(null);
                                setRenameDraft("");
                              }
                            }}
                            className="h-6 w-48 text-[12px]"
                          />
                          <button
                            type="button"
                            title={t("nas.card.saveNameTitle")}
                            disabled={isBusy}
                            onClick={() => void handleConfirmRename(ws.id)}
                            className="w-6 h-6 rounded-[6px] bg-vx-studio/20 text-vx-studio hover:bg-vx-studio/30 inline-flex items-center justify-center cursor-pointer transition-colors duration-120"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("nas.card.cancelRenameTitle")}
                            onClick={() => {
                              setRenamingId(null);
                              setRenameDraft("");
                            }}
                            className="w-6 h-6 rounded-[6px] bg-white/[0.05] text-vx-ink-muted hover:text-vx-ink inline-flex items-center justify-center cursor-pointer transition-colors duration-120"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          <span className="text-[13.5px] font-semibold text-vx-ink">{ws.name}</span>
                          <button
                            type="button"
                            title={t("nas.card.renameTitle")}
                            onClick={() => {
                              setRenamingId(ws.id);
                              setRenameDraft(ws.name);
                            }}
                            className="w-5 h-5 rounded-[4px] inline-flex items-center justify-center text-vx-ink-muted hover:text-vx-ink hover:bg-white/[0.06] cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                      <StatusPill
                        tone={
                          !health ? "neutral" : health.online ? "approved" : "rejected"
                        }
                      >
                        {!health ? (
                          t("nas.health.pending")
                        ) : health.online ? (
                          <span className="inline-flex items-center gap-1">
                            <Wifi className="w-3 h-3" />
                            {t("nas.health.onlineWithLatency", { ms: health.latencyMs })}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <WifiOff className="w-3 h-3" />
                            {t("nas.health.offline")}
                          </span>
                        )}
                      </StatusPill>
                      <span className="px-1.5 py-0.5 rounded-[4px] border border-vx-line bg-vx-ground text-[10.5px] text-vx-ink-soft">
                        {t("nas.card.policySummary", {
                          mode: modeLabels[s.triggerMode],
                          interval: s.pollIntervalMinutes,
                          stability: s.stabilityWindowSecs,
                          threshold: s.largeFileThresholdMb,
                        })}
                      </span>
                    </div>
                    <div className="vx-mono text-[11px] text-vx-ink-muted mt-1 break-all">
                      {s.rootPath}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                    {hasLaunchpad && (
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<Grid2X2 className="w-3 h-3" />}
                        onClick={() => {
                          ctx.host.workspaces.setActive(ws.id);
                          void ctx.host.intents.invoke("workspace.openGallery");
                        }}
                      >
                        {t("nas.card.browseAssetsBtn")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isBusy}
                      icon={<Camera className="w-3 h-3 text-vx-studio" />}
                      onClick={() => void handlePollOne(ws, true)}
                    >
                      {t("nas.card.ingestSnapshotBtn")}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isBusy}
                      icon={<RefreshCw className={`w-3 h-3 ${isBusy ? "animate-spin" : ""}`} />}
                      onClick={() => void handlePollOne(ws, false)}
                    >
                      {t("nas.card.pollBtn")}
                    </Button>
                    {hasVersioning && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<History className="w-3 h-3" />}
                        onClick={() => {
                          ctx.host.workspaces.setActive(ws.id);
                          void ctx.host.intents.invoke("versioning.openTimeline");
                        }}
                      >
                        {t("nas.card.timelineBtn")}
                      </Button>
                    )}
                    {hasReview && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<ClipboardCheck className="w-3 h-3" />}
                        onClick={() => {
                          ctx.host.workspaces.setActive(ws.id);
                          void ctx.host.intents.invoke("review.openGate");
                        }}
                      >
                        {t("nas.card.reviewGateBtn")}
                      </Button>
                    )}
                    <span className="w-px h-4 bg-vx-line mx-0.5" />
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t("nas.card.editPolicyTitle")}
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
                      title={t("nas.card.unbindTitle")}
                      icon={<Trash2 className="w-3 h-3 text-vx-danger" />}
                      onClick={() => setConfirmRemoveWs(ws)}
                    />
                  </div>
                </div>

                {poll && (
                  <div className="rounded-[6px] border border-vx-line bg-vx-ground px-3 py-1.5 flex items-center justify-between text-[11px] vx-mono">
                    <span className={poll.hasChanges ? "text-[#8fd3ff]" : "text-vx-ink-muted"}>
                      {!poll.online
                        ? t("nas.pollBar.offline", {
                            error: poll.error ?? t("nas.status.inaccessible"),
                          })
                        : poll.autoIngestedRevision
                          ? t("nas.pollBar.ingested", {
                              id: poll.autoIngestedRevision.id,
                              added: poll.added,
                              modified: poll.modified,
                              renamed: poll.renamed,
                              deleted: poll.deleted,
                            })
                          : poll.hasChanges
                            ? t("nas.pollBar.pendingChanges", {
                                added: poll.added,
                                modified: poll.modified,
                                renamed: poll.renamed,
                                deleted: poll.deleted,
                              })
                            : t("nas.pollBar.upToDate")}
                    </span>
                    {poll.skippedUnstable > 0 && (
                      <span className="text-vx-warn">
                        {t("nas.pollBar.skippedUnstable", { count: poll.skippedUnstable })}
                      </span>
                    )}
                  </div>
                )}

                {isEditing && editDraft && (
                  <div className="pt-2 border-t border-vx-line flex flex-col gap-2.5">
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                      <Select
                        size="sm"
                        value={editDraft.triggerMode}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            triggerMode: e.target.value as NasTriggerMode,
                          })
                        }
                        className="h-[26px] bg-vx-ground text-[11px]"
                      >
                        <option value="watch_notify">{modeLabels.watch_notify}</option>
                        <option value="auto_ingest">{modeLabels.auto_ingest}</option>
                        <option value="manual">{modeLabels.manual}</option>
                      </Select>
                      <NumericField
                        prefix={t("nas.policy.intervalPrefix")}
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
                        prefix={t("nas.policy.stabilityPrefix")}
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
                        prefix={t("nas.policy.largeFilePrefix")}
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
                        {t("nas.common.cancel")}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void handleSaveEdit(ws.id)}
                      >
                        {t("nas.policy.saveBtn")}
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
        title={t("nas.confirmRemove.title")}
        description={
          confirmRemoveWs ? (
            <span>
              {t("nas.confirmRemove.descBefore")}
              <strong className="text-vx-ink">{confirmRemoveWs.name}</strong>
              {t("nas.confirmRemove.descAfter")}
            </span>
          ) : null
        }
        confirmText={t("nas.confirmRemove.confirmBtn")}
        danger
        busy={removingWs}
        onCancel={() => setConfirmRemoveWs(null)}
        onConfirm={async () => {
          if (!confirmRemoveWs) return;
          setRemovingWs(true);
          try {
            await ctx.host.workspaces.remove(confirmRemoveWs.id);
            ctx.host.toast("info", t("nas.toast.unbound", { name: confirmRemoveWs.name }));
            setConfirmRemoveWs(null);
          } catch (err) {
            ctx.host.toast("error", t("nas.toast.removeFailed", { error: String(err) }));
          } finally {
            setRemovingWs(false);
          }
        }}
      />
    </div>
  );
}
