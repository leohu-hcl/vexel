import { Database, FolderOpen, FolderPlus, GitCompareArrows } from "lucide-react";
import type { VexelPlugin, WorkspaceConfig } from "@vexel/sdk";
import type { AdhocDiffSummary, LocalScanResult } from "@vexel/contracts/workspace";
import { LocalWorkspaceView } from "./LocalWorkspaceView";

export const workspaceLocalPlugin: VexelPlugin = {
  activate(ctx) {
    const openLocalFolder = async () => {
      const picked = await ctx.host.pickFolder("选择本地美术目录");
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
        ctx.host.toast("success", `已挂载本地目录：${res.workspace.name}（${res.scan.totalFiles} 项）`);
      } catch (err) {
        ctx.host.toast("error", `打开目录失败: ${String(err)}`);
      }
    };

    const compareLocalFiles = async () => {
      if (!ctx.host.intents.canHandle("asset.openStage")) {
        ctx.host.toast("info", "请先在插件管理器中启用「图像画廊与 4 模式视觉 Diff」插件");
        return;
      }
      const files = await ctx.host.pickFiles("选择 2 张图片进行 4 模式视觉对比", true);
      if (files.length < 2) {
        if (files.length === 1) ctx.host.toast("info", "请一次选择 2 个文件进行对比");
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
        ctx.host.toast("success", `已创建临时双图对比：${res.workspace.name}`);
      } catch (err) {
        ctx.host.toast("error", `创建对比失败: ${String(err)}`);
      }
    };

    const compareLocalFolders = async () => {
      if (!ctx.host.intents.canHandle("asset.openStage")) {
        ctx.host.toast("info", "请先在插件管理器中启用「图像画廊与 4 模式视觉 Diff」插件");
        return;
      }
      const left = await ctx.host.pickFolder("选择旧版目录（Left / Base）");
      if (!left) return;
      const right = await ctx.host.pickFolder("选择新版目录（Right / Head）");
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
        ctx.host.toast("success", `目录对比完成：发现 ${res.diff.items.length} 项差异`);
      } catch (err) {
        ctx.host.toast("error", `目录对比失败: ${String(err)}`);
      }
    };

    ctx.registerActivityRail({
      id: "launchpad",
      title: "资产画廊",
      shortLabel: "画廊",
      roles: ["gallery"],
      handlesIntents: ["workspace.openGallery", "workspace.mount"],
      icon: <FolderOpen className="w-4 h-4" />,
      order: 10,
      renderView: () => <LocalWorkspaceView ctx={ctx} />,
    });

    ctx.registerWorkspaceSourceMeta({
      kind: "local",
      title: "本地目录",
      icon: <FolderOpen className="w-3.5 h-3.5 shrink-0 text-vx-studio" />,
    });

    ctx.registerWorkspaceSourceMeta({
      kind: "adhoc",
      title: "临时对比",
      icon: <GitCompareArrows className="w-3.5 h-3.5 shrink-0 text-vx-accent" />,
      onSelect: () => {
        void ctx.host.intents.invoke("asset.openStage");
      },
    });

    ctx.registerWorkspaceAction({
      id: "local.open-folder",
      title: "打开本地目录",
      icon: <FolderPlus className="w-3.5 h-3.5 text-vx-studio shrink-0" />,
      order: 10,
      primary: true,
      run: openLocalFolder,
    });

    ctx.registerWorkspaceAction({
      id: "local.compare-files",
      title: "双图对比",
      icon: <GitCompareArrows className="w-3.5 h-3.5 text-vx-accent shrink-0" />,
      order: 30,
      when: () => ctx.host.intents.canHandle("asset.openStage"),
      run: compareLocalFiles,
    });

    ctx.registerWorkspaceAction({
      id: "local.compare-folders",
      title: "双目录对比",
      icon: <Database className="w-3.5 h-3.5 text-vx-ink-soft shrink-0" />,
      order: 40,
      when: () => ctx.host.intents.canHandle("asset.openStage"),
      run: compareLocalFolders,
    });

    ctx.registerCommand({
      id: "local.openFolder",
      title: "打开本地美术目录（零配置直连）",
      category: "Workspace",
      shortcut: "Ctrl O",
      run: openLocalFolder,
    });

    ctx.registerCommand({
      id: "local.compareFiles",
      title: "临时对比 2 张本地图片（4 模式 Diff）",
      category: "Diff",
      run: compareLocalFiles,
    });

    ctx.registerCommand({
      id: "local.compareFolders",
      title: "临时对比 2 个本地文件夹（自动配对差异）",
      category: "Diff",
      run: compareLocalFolders,
    });
  },
};

export default workspaceLocalPlugin;
