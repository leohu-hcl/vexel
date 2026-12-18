import { useState } from "react";
import { Camera, History } from "lucide-react";
import { Button } from "@vexel/ui-kit";
import type { PluginContext, WorkspaceToolbarActionProps } from "@vexel/sdk";

export function GallerySnapshotAction({
  ctx,
  workspace,
}: WorkspaceToolbarActionProps & { ctx: PluginContext }) {
  const [snapshotting, setSnapshotting] = useState(false);

  const handleEnableLocalSnapshots = async () => {
    setSnapshotting(true);
    try {
      await ctx.host.call("snapshot", "attach", {
        workspaceId: workspace.id,
        createInitialSnapshot: true,
        initialNote: "启用本地 CAS 快照（初始基线）",
      });
      await ctx.host.workspaces.refresh();
      ctx.host.toast("success", `已为「${workspace.name}」启用本地快照并生成初始基线 r001`);
    } catch (err) {
      ctx.host.toast("error", `启用本地快照失败: ${String(err)}`);
    } finally {
      setSnapshotting(false);
    }
  };

  const handleQuickSnapshot = async () => {
    setSnapshotting(true);
    try {
      const res = await ctx.host.call<{
        created: boolean;
        revision?: { id: string } | null;
      }>("snapshot", "create", {
        workspaceId: workspace.id,
        note: "画廊快捷快照",
        triggerKind: "manual",
      });
      if (!res.created) {
        ctx.host.toast("info", "当前目录与最新快照一致，无新增变更");
      } else {
        ctx.host.toast("success", `已拍摄新快照 ${res.revision?.id ?? ""}`);
      }
    } catch (err) {
      ctx.host.toast("error", `拍摄快照失败: ${String(err)}`);
    } finally {
      setSnapshotting(false);
    }
  };

  if (workspace.versionProvider === "snapshot") {
    return (
      <Button
        variant="secondary"
        size="sm"
        disabled={snapshotting}
        icon={<Camera className="w-3.5 h-3.5 text-vx-studio" />}
        onClick={() => void handleQuickSnapshot()}
      >
        {snapshotting ? "拍摄快照中…" : "打快照"}
      </Button>
    );
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={snapshotting}
      icon={<History className="w-3.5 h-3.5 text-vx-accent" />}
      onClick={() => void handleEnableLocalSnapshots()}
    >
      {snapshotting ? "初始化快照..." : "启用本地快照"}
    </Button>
  );
}
