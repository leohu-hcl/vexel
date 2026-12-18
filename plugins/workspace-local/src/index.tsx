import { FolderOpen } from "lucide-react";
import type { AdhocDiffSummary, VexelPlugin, WorkspaceConfig } from "@vexel/sdk";
import { LocalWorkspaceView } from "./LocalWorkspaceView";

export const workspaceLocalPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "launchpad",
      title: "资产画廊与工作区",
      icon: <FolderOpen className="w-4 h-4" />,
      order: 10,
      renderView: () => <LocalWorkspaceView ctx={ctx} />,
    });

    ctx.registerCommand({
      id: "local.openFolder",
      title: "打开本地美术目录（零配置直连）",
      category: "Workspace",
      shortcut: "Ctrl O",
      run: async () => {
        const picked = await ctx.host.pickFolder("选择本地美术目录");
        if (!picked) return;
        const res = await ctx.host.call<{ workspace: { id: string; name: string } }>(
          "local",
          "openFolder",
          { rootPath: picked },
        );
        await ctx.host.workspaces.refresh();
        ctx.host.workspaces.setActive(res.workspace.id);
        ctx.host.focusView("launchpad");
        ctx.host.toast("success", `已挂载本地目录：${res.workspace.name}`);
      },
    });

    ctx.registerCommand({
      id: "local.compareFiles",
      title: "临时对比 2 张本地图片（4 模式 Diff）",
      category: "Diff",
      run: async () => {
        const files = await ctx.host.pickFiles("选择 2 张图片进行 4 模式视觉对比", true);
        if (files.length < 2) {
          if (files.length === 1) ctx.host.toast("info", "请一次选择 2 个文件进行对比");
          return;
        }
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
      },
    });

    ctx.registerCommand({
      id: "local.compareFolders",
      title: "临时对比 2 个本地文件夹（自动配对差异）",
      category: "Diff",
      run: async () => {
        const left = await ctx.host.pickFolder("选择旧版目录（Left / Base）");
        if (!left) return;
        const right = await ctx.host.pickFolder("选择新版目录（Right / Head）");
        if (!right) return;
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
          ctx.host.focusView("image-diff");
        }
        ctx.host.toast("success", `目录对比完成：发现 ${res.diff.items.length} 项差异`);
      },
    });
  },
};

export default workspaceLocalPlugin;
