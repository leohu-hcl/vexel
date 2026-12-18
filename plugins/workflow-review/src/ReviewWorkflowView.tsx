import { useCallback, useEffect, useMemo, useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { SegmentedControl } from "@vexel/ui-kit";
import type { PluginContext, WorkspaceConfig, WorkspaceReviewConfig } from "@vexel/sdk";
import { ReviewGateTab } from "./ReviewGateTab";
import { LintGovernanceTab } from "./LintGovernanceTab";
import { SyncReportTab } from "./SyncReportTab";

const DEFAULT_CONFIG: WorkspaceReviewConfig = {
  lintRules: {
    maxFileSizeKb: 2048,
    requireEvenDimensions: true,
    requireMultipleOf4: false,
    maxResolution: 2048,
    maxTransparentMarginPct: 40,
    forbidNonAsciiFilename: true,
    forbidSpacesOrSpecialChars: true,
    skipLintGlobs: [],
    alignExemptGlobs: [],
  },
  exportSync: {
    targetRoot: "",
    mappings: [],
    flat: false,
    trimTransparent: false,
    alignMultipleOf4: false,
    writeUnityMeta: true,
    backupBeforeOverwrite: true,
    autoMarkSynced: true,
  },
  webhook: {
    enabled: false,
    kind: "feishu",
    url: "",
  },
};

export function makeReviewWorkflowView(ctx: PluginContext) {
  return function ReviewWorkflowView({ workspace }: { workspace: WorkspaceConfig | null }) {
    const [tab, setTab] = useState<"gate" | "lint" | "sync">("gate");
    const [config, setConfig] = useState<WorkspaceReviewConfig>(DEFAULT_CONFIG);
    const [allWorkspaces, setAllWorkspaces] = useState<WorkspaceConfig[]>(() =>
      ctx.host.workspaces.list(),
    );

    useEffect(() => {
      const sync = () => setAllWorkspaces(ctx.host.workspaces.list());
      const sub = ctx.host.workspaces.subscribe(sync);
      return () => sub.dispose();
    }, []);

    const selectableWorkspaces = useMemo(
      () => allWorkspaces.filter((w) => w.sourceKind !== "adhoc"),
      [allWorkspaces],
    );

    const effectiveWorkspace = useMemo(
      () =>
        workspace && workspace.sourceKind !== "adhoc"
          ? workspace
          : (selectableWorkspaces[0] ?? null),
      [workspace, selectableWorkspaces],
    );

    useEffect(() => {
      if (!effectiveWorkspace) return;
      let alive = true;
      ctx.host
        .call<WorkspaceReviewConfig>("review", "getConfig", { workspaceId: effectiveWorkspace.id })
        .then((cfg) => {
          if (alive) setConfig(cfg);
        })
        .catch(() => {
          if (alive) setConfig(DEFAULT_CONFIG);
        });
      return () => {
        alive = false;
      };
    }, [effectiveWorkspace?.id]);

    const handleSaveConfig = useCallback(
      async (next: WorkspaceReviewConfig) => {
        if (!effectiveWorkspace) return;
        const saved = await ctx.host.call<WorkspaceReviewConfig>("review", "setConfig", {
          workspaceId: effectiveWorkspace.id,
          config: next,
        });
        setConfig(saved);
        ctx.host.toast("success", "审核与同步配置已保存");
      },
      [effectiveWorkspace?.id],
    );

    if (!effectiveWorkspace) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 text-vx-ink-muted bg-vx-ground/90">
          <ClipboardCheck className="w-8 h-8 opacity-40" />
          <p className="text-[13px] text-vx-ink-soft">请先在顶部或左侧打开任意本地或 NAS 工作区</p>
          <p className="text-[11.5px]">无需启用快照，普通本地美术目录也可以直接打标审核、规范体检与同步导出。</p>
        </div>
      );
    }

    return (
      <div className="flex-1 min-h-0 flex flex-col bg-vx-ground/92">
        <div className="h-10 px-4 border-b border-vx-line bg-vx-rail flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <ClipboardCheck className="w-4 h-4 text-vx-studio shrink-0" />
            {selectableWorkspaces.length > 0 ? (
              <select
                value={effectiveWorkspace.id}
                onChange={(e) => ctx.host.workspaces.setActive(e.target.value)}
                title="切换当前审核工作区"
                className="h-7 px-2 max-w-[240px] rounded-[6px] border border-vx-line bg-vx-surface text-[12px] font-medium text-vx-ink outline-none cursor-pointer"
              >
                {selectableWorkspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.sourceKind === "nas" ? "[NAS] " : "[Local] "}
                    {w.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[12.5px] font-semibold text-vx-ink truncate">
                {effectiveWorkspace.name}
              </span>
            )}
            <span className="text-[12px] text-vx-ink-muted truncate hidden sm:inline">
              · 审核门禁与交付管线
            </span>
          </div>
          <SegmentedControl
            value={tab}
            onChange={setTab}
            options={[
              { value: "gate", label: "审核门禁" },
              { value: "lint", label: "切图体检与治理" },
              { value: "sync", label: "Unity 同步 / 报告 / Webhook" },
            ]}
          />
        </div>

        {tab === "gate" && <ReviewGateTab ctx={ctx} workspace={effectiveWorkspace} />}
        {tab === "lint" && (
          <LintGovernanceTab
            ctx={ctx}
            workspace={effectiveWorkspace}
            config={config}
            onSaveConfig={handleSaveConfig}
          />
        )}
        {tab === "sync" && (
          <SyncReportTab
            ctx={ctx}
            workspace={effectiveWorkspace}
            config={config}
            onSaveConfig={handleSaveConfig}
          />
        )}
      </div>
    );
  };
}
