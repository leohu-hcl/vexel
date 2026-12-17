import { FolderOpen } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { LocalWorkspaceView } from "./LocalWorkspaceView";

export const workspaceLocalPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "launchpad",
      title: "本地工作区与资产画廊",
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
  },
};

export default workspaceLocalPlugin;
