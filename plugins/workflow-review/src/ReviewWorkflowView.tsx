import { useCallback, useEffect, useMemo, useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { EmptyState, SegmentedControl, ViewHeader } from "@vexel/ui-kit";
import type { PluginContext, WorkspaceConfig } from "@vexel/sdk";
import type { WorkspaceReviewConfig } from "./types";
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
        <EmptyState
          icon={<ClipboardCheck className="w-5 h-5" />}
          title="审核门禁与交付管线"
          description="请先在顶部或左侧打开任意本地或 NAS 工作区。无需启用快照，普通本地美术目录也可直接打标审核、规范体检与同步导出。"
        />
      );
    }

    return (
      <div className="flex-1 min-h-0 flex flex-col bg-vx-ground">
        <ViewHeader
          left={
            <>
              <ClipboardCheck className="w-4 h-4 text-vx-studio shrink-0" />
              <span className="text-[12.5px] font-semibold text-vx-ink truncate">
                审核门禁与交付
              </span>
            </>
          }
          right={
            <SegmentedControl
              value={tab}
              onChange={setTab}
              options={[
                { value: "gate", label: "门禁" },
                { value: "lint", label: "切图体检" },
                { value: "sync", label: "同步与报告" },
              ]}
            />
          }
        />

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
