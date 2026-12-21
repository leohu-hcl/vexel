import { Server } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { NasWorkspaceView } from "./NasWorkspaceView";

const workspaceNasPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "nas-sync",
      title: "NAS 源管理",
      shortLabel: "NAS",
      roles: ["source-manager"],
      handlesIntents: ["workspace.manageRemoteSource", "workspace.mount"],
      icon: <Server className="w-4 h-4" />,
      order: 82,
      renderView: () => <NasWorkspaceView ctx={ctx} />,
    });

    ctx.registerWorkspaceSourceMeta({
      kind: "nas",
      title: "NAS 共享源",
      icon: <Server className="w-3.5 h-3.5 shrink-0 text-vx-ok" />,
    });

    ctx.registerWorkspaceAction({
      id: "nas.bind-source",
      title: "绑定 NAS 源",
      icon: <Server className="w-3.5 h-3.5 text-vx-ok shrink-0" />,
      order: 20,
      run: () => ctx.host.focusView("nas-sync"),
    });

    ctx.registerCommand({
      id: "nas.pollAll",
      title: "NAS：立即巡检全部共享目录",
      category: "NAS",
      run: async () => {
        ctx.host.focusView("nas-sync");
        try {
          const list = await ctx.host.call<{ hasChanges: boolean }[]>("nas", "pollAll", {});
          const changed = list.filter((i) => i.hasChanges).length;
          ctx.host.toast("info", `NAS 巡检完成：共 ${list.length} 个源，${changed} 个存在更新`);
        } catch (err) {
          ctx.host.toast("error", `NAS 巡检失败: ${String(err)}`);
        }
      },
    });
  },
};

export default workspaceNasPlugin;
