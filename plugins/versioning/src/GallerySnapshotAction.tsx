import { useState } from "react";
import { Camera, History } from "lucide-react";
import { Button } from "@vexel/ui-kit";
import type { PluginContext, WorkspaceToolbarActionProps } from "@vexel/sdk";

export function GallerySnapshotAction({
  ctx,
  workspace,
}: WorkspaceToolbarActionProps & { ctx: PluginContext }) {
  const { t } = ctx.i18n.useTranslation();
  const [snapshotting, setSnapshotting] = useState(false);

  const handleEnableLocalSnapshots = async () => {
    setSnapshotting(true);
    try {
      await ctx.host.call("snapshot", "attach", {
        workspaceId: workspace.id,
        createInitialSnapshot: true,
        initialNote: t("galleryAction.initialNote"),
      });
      await ctx.host.workspaces.refresh();
      ctx.host.toast("success", t("galleryAction.enabledToast", { name: workspace.name }));
    } catch (err) {
      ctx.host.toast("error", t("galleryAction.enableFailed", { error: String(err) }));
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
        note: t("galleryAction.quickNote"),
        triggerKind: "manual",
      });
      if (!res.created) {
        ctx.host.toast("info", t("galleryAction.noChangesToast"));
      } else {
        ctx.host.toast("success", t("galleryAction.createdToast", { id: res.revision?.id ?? "" }));
      }
    } catch (err) {
      ctx.host.toast("error", t("galleryAction.createFailed", { error: String(err) }));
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
        {snapshotting ? t("galleryAction.snapshottingBtn") : t("galleryAction.takeSnapshotBtn")}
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
      {snapshotting ? t("galleryAction.initializingBtn") : t("galleryAction.enableSnapshotBtn")}
    </Button>
  );
}
