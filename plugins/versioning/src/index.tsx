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
      title: "版本时间轴",
      shortLabel: "版本",
      roles: ["timeline"],
      handlesIntents: ["versioning.openTimeline"],
      icon: <History className="w-4 h-4" />,
      order: 25,
      renderView: () => <VersioningView ctx={ctx} />,
    });

    ctx.registerWorkspaceBadge({
      id: "cas-badge",
      label: "CAS",
      tone: "accent",
      order: 10,
      when: (ws) => ws.versionProvider === "snapshot",
    });

    ctx.registerInspectorPanel({
      id: "file-history",
      title: "单文件演变历史",
      order: 60,
      when: (asset, workspace) => Boolean(asset && workspace?.versionProvider === "snapshot"),
      Component: (props: InspectorPanelProps) => <FileHistoryInspector {...props} ctx={ctx} />,
    });

    ctx.registerCommand({
      id: "versioning.openTimeline",
      title: "打开版本时间轴与跨版本 Diff",
      category: "Versioning",
      run: () => ctx.host.focusView("versioning"),
    });

    ctx.registerSettingsSection({
      id: "cas-governance",
      title: "CAS 快照仓与空间治理",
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
      label: "补拉快照版本实体 (CAS)",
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
          ctx.host.toast("success", `已拉取到本地 CAS 缓存：${asset.assetRef.relPath}`);
        } catch (err) {
          ctx.host.toast("error", `拉取到本地缓存失败: ${String(err)}`);
        }
      },
    });
  },
};

export default versioningPlugin;
