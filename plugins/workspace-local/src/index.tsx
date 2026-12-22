import { Database, FolderOpen, FolderPlus, GitCompareArrows } from "lucide-react";
import type { VexelPlugin, WorkspaceConfig } from "@vexel/sdk";
import type { AdhocDiffSummary, LocalScanResult } from "@vexel/contracts/workspace";
import { LocalWorkspaceView } from "./LocalWorkspaceView";

export const workspaceLocalPlugin: VexelPlugin = {
  activate(ctx) {
    const t = ctx.i18n.t;

    const openLocalFolder = async () => {
      const picked = await ctx.host.pickFolder(t("dialog.pickArtFolder"));
      if (!picked) return;
      try {
        const res = await ctx.host.call<{ workspace: WorkspaceConfig; scan: LocalScanResult }>(
          "local",
          "openFolder",
          { rootPath: picked },
        );
        await ctx.host.workspaces.refresh();
        ctx.host.workspaces.setActive(res.workspace.id);
        ctx.host.focusView("launchpad");
        ctx.host.toast(
          "success",
          t("toast.mountedFolder", { name: res.workspace.name, count: res.scan.totalFiles }),
        );
      } catch (err) {
        ctx.host.toast("error", t("toast.openFolderFailed", { error: String(err) }));
      }
    };

    const compareLocalFiles = async () => {
      if (!ctx.host.intents.canHandle("asset.openStage")) {
        ctx.host.toast("info", t("toast.enableDiffPluginFirst"));
        return;
      }
      const files = await ctx.host.pickFiles(t("dialog.pickTwoImages"), true);
      if (files.length < 2) {
        if (files.length === 1) ctx.host.toast("info", t("toast.pickTwoFilesHint"));
        return;
      }
      try {
        const res = await ctx.host.call<{ workspace: WorkspaceConfig; diff: AdhocDiffSummary }>(
          "local",
          "createAdhocDiff",
          { leftPath: files[0], rightPath: files[1] },
        );
        await ctx.host.workspaces.refresh();
        ctx.host.workspaces.setActive(res.workspace.id);
        const first = res.diff.items[0];
        if (first) {
          ctx.host.selection.openCompare({
            left: first.oldAsset ?? null,
            right: first.newAsset ?? null,
            leftLabel: res.diff.leftLabel,
            rightLabel: res.diff.rightLabel,
            title: res.workspace.name,
          });
        }
        ctx.host.toast("success", t("toast.adhocPairCreated", { name: res.workspace.name }));
      } catch (err) {
        ctx.host.toast("error", t("toast.adhocFailed", { error: String(err) }));
      }
    };

    const compareLocalFolders = async () => {
      if (!ctx.host.intents.canHandle("asset.openStage")) {
        ctx.host.toast("info", t("toast.enableDiffPluginFirst"));
        return;
      }
      const left = await ctx.host.pickFolder(t("dialog.pickLeftFolder"));
      if (!left) return;
      const right = await ctx.host.pickFolder(t("dialog.pickRightFolder"));
      if (!right) return;
      try {
        const res = await ctx.host.call<{ workspace: WorkspaceConfig; diff: AdhocDiffSummary }>(
          "local",
          "createAdhocDiff",
          { leftPath: left, rightPath: right },
        );
        await ctx.host.workspaces.refresh();
        ctx.host.workspaces.setActive(res.workspace.id);
        const first = res.diff.items[0];
        if (first) {
          ctx.host.selection.openCompare({
            left: first.oldAsset ?? null,
            right: first.newAsset ?? null,
            leftLabel: res.diff.leftLabel,
            rightLabel: res.diff.rightLabel,
            title: res.workspace.name,
          });
        } else {
          void ctx.host.intents.invoke("asset.openStage");
        }
        ctx.host.toast("success", t("toast.folderDiffDone", { count: res.diff.items.length }));
      } catch (err) {
        ctx.host.toast("error", t("toast.folderDiffFailed", { error: String(err) }));
      }
    };

    ctx.registerActivityRail({
      id: "launchpad",
      title: ctx.i18n.bind("view.title"),
      shortLabel: ctx.i18n.bind("view.shortLabel"),
      roles: ["gallery"],
      handlesIntents: ["workspace.openGallery", "workspace.mount"],
      icon: <FolderOpen className="w-4 h-4" />,
      order: 10,
      renderView: () => <LocalWorkspaceView ctx={ctx} />,
    });

    ctx.registerWorkspaceSourceMeta({
      kind: "local",
      title: ctx.i18n.bind("source.local"),
      icon: <FolderOpen className="w-3.5 h-3.5 shrink-0 text-vx-studio" />,
    });

    ctx.registerWorkspaceSourceMeta({
      kind: "adhoc",
      title: ctx.i18n.bind("source.adhoc"),
      icon: <GitCompareArrows className="w-3.5 h-3.5 shrink-0 text-vx-accent" />,
      onSelect: () => {
        void ctx.host.intents.invoke("asset.openStage");
      },
    });

    ctx.registerWorkspaceAction({
      id: "local.open-folder",
      title: ctx.i18n.bind("action.openFolder"),
      icon: <FolderPlus className="w-3.5 h-3.5 text-vx-studio shrink-0" />,
      order: 10,
      primary: true,
      run: openLocalFolder,
    });

    ctx.registerWorkspaceAction({
      id: "local.compare-files",
      title: ctx.i18n.bind("action.compareFiles"),
      icon: <GitCompareArrows className="w-3.5 h-3.5 text-vx-accent shrink-0" />,
      order: 30,
      when: () => ctx.host.intents.canHandle("asset.openStage"),
      run: compareLocalFiles,
    });

    ctx.registerWorkspaceAction({
      id: "local.compare-folders",
      title: ctx.i18n.bind("action.compareFolders"),
      icon: <Database className="w-3.5 h-3.5 text-vx-ink-soft shrink-0" />,
      order: 40,
      when: () => ctx.host.intents.canHandle("asset.openStage"),
      run: compareLocalFolders,
    });

    ctx.registerCommand({
      id: "local.openFolder",
      title: ctx.i18n.bind("command.openFolder"),
      category: ctx.i18n.bind("command.catWorkspace"),
      shortcut: "Ctrl O",
      run: openLocalFolder,
    });

    ctx.registerCommand({
      id: "local.compareFiles",
      title: ctx.i18n.bind("command.compareFiles"),
      category: ctx.i18n.bind("command.catDiff"),
      run: compareLocalFiles,
    });

    ctx.registerCommand({
      id: "local.compareFolders",
      title: ctx.i18n.bind("command.compareFolders"),
      category: ctx.i18n.bind("command.catDiff"),
      run: compareLocalFolders,
    });
  },
};

export default workspaceLocalPlugin;
