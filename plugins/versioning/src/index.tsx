import { HardDriveDownload, History } from "lucide-react";
import type {
  AssetEntry,
  InspectorPanelProps,
  SettingsSectionProps,
  VexelPlugin,
  WorkspaceToolbarActionProps,
} from "@vexel/sdk";
import { CasStorageSettingsSection } from "./CasStorageSettingsSection";
import { FileHistoryInspector } from "./FileHistoryInspector";
import { GallerySnapshotAction } from "./GallerySnapshotAction";
import { VersioningView } from "./VersioningView";

const versioningPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "versioning",
      title: ctx.i18n.bind("view.title"),
      shortLabel: ctx.i18n.bind("view.shortLabel"),
      roles: ["timeline"],
      handlesIntents: ["versioning.openTimeline"],
      icon: <History className="w-4 h-4" />,
      order: 25,
      renderView: () => <VersioningView ctx={ctx} />,
    });

    ctx.registerWorkspaceBadge({
      id: "cas-badge",
      label: ctx.i18n.bind("badge.cas"),
      tone: "accent",
      order: 10,
      when: (ws) => ws.versionProvider === "snapshot",
    });

    ctx.registerInspectorPanel({
      id: "file-history",
      title: ctx.i18n.bind("inspector.fileHistoryTitle"),
      icon: <History className="w-3.5 h-3.5 text-vx-studio" />,
      order: 60,
      when: (asset, workspace) => Boolean(asset && workspace?.versionProvider === "snapshot"),
      emptyHint: ctx.i18n.bind("inspector.emptyHint"),
      Component: (props: InspectorPanelProps) => <FileHistoryInspector {...props} ctx={ctx} />,
    });

    ctx.registerCommand({
      id: "versioning.openTimeline",
      title: ctx.i18n.bind("command.openTimeline"),
      category: ctx.i18n.bind("command.catVersioning"),
      run: () => ctx.host.focusView("versioning"),
    });

    ctx.registerSettingsSection({
      id: "cas-governance",
      title: ctx.i18n.bind("settings.sectionTitle"),
      scope: "storage",
      order: 20,
      handles: ["cas-snapshots"],
      Component: (props: SettingsSectionProps) => (
        <CasStorageSettingsSection {...props} ctx={ctx} />
      ),
    });

    ctx.registerToolbarAction({
      id: "versioning.gallery-snapshot",
      scope: "gallery",
      order: 20,
      when: (ws) => ws.sourceKind === "local" || ws.sourceKind === "nas",
      Component: (props: WorkspaceToolbarActionProps) => (
        <GallerySnapshotAction {...props} ctx={ctx} />
      ),
    });

    ctx.registerAssetAction({
      id: "versioning.hydrate",
      label: () => ctx.i18n.t("assetAction.hydrateLabel"),
      icon: <HardDriveDownload className="w-3.5 h-3.5 text-vx-studio" />,
      order: 20,
      when: (asset) => Boolean(asset.metadataOnly && asset.assetRef.revisionId),
      run: async ({ asset, updateAsset }) => {
        if (!asset.assetRef.revisionId) return;
        try {
          const updated = await ctx.host.call<AssetEntry>("snapshot", "hydrate", {
            workspaceId: asset.assetRef.workspaceId,
            revId: asset.assetRef.revisionId,
            relPath: asset.assetRef.relPath,
          });
          updateAsset(updated);
          ctx.host.selection.setAsset(updated);
          ctx.host.toast(
            "success",
            ctx.i18n.t("assetAction.hydrateSuccess", { path: asset.assetRef.relPath }),
          );
        } catch (err) {
          ctx.host.toast(
            "error",
            ctx.i18n.t("assetAction.hydrateFailed", { error: String(err) }),
          );
        }
      },
    });
  },
};

export default versioningPlugin;
