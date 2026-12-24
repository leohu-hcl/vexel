import { Server } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { NasWorkspaceView } from "./NasWorkspaceView";

const workspaceNasPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "nas-sync",
      title: ctx.i18n.bind("view.title"),
      shortLabel: ctx.i18n.bind("view.shortLabel"),
      roles: ["source-manager"],
      handlesIntents: ["workspace.manageRemoteSource", "workspace.mount"],
      icon: <Server className="w-4 h-4" />,
      order: 82,
      renderView: () => <NasWorkspaceView ctx={ctx} />,
    });

    ctx.registerWorkspaceSourceMeta({
      kind: "nas",
      title: ctx.i18n.bind("source.nas"),
      icon: <Server className="w-3.5 h-3.5 shrink-0 text-vx-ok" />,
    });

    ctx.registerWorkspaceAction({
      id: "nas.bind-source",
      title: ctx.i18n.bind("action.bindSource"),
      icon: <Server className="w-3.5 h-3.5 text-vx-ok shrink-0" />,
      order: 20,
      run: () => ctx.host.focusView("nas-sync"),
    });

    const runPollAll = async () => {
      ctx.host.focusView("nas-sync");
      try {
        const list = await ctx.host.call<{ hasChanges: boolean }[]>("nas", "pollAll", {});
        const changed = list.filter((i) => i.hasChanges).length;
        ctx.host.toast(
          "info",
          ctx.i18n.t("toast.pollDone", { total: list.length, changed }),
        );
      } catch (err) {
        ctx.host.toast("error", ctx.i18n.t("toast.pollFailed", { error: String(err) }));
      }
    };

    ctx.registerCommand({
      id: "nas.pollAll",
      title: ctx.i18n.bind("command.pollAll"),
      category: ctx.i18n.bind("command.catNas"),
      run: runPollAll,
    });

    ctx.registerMenuItem({
      id: "nas.menu.pollAll",
      menu: "plugins",
      group: "nas",
      order: 20,
      label: ctx.i18n.bind("command.pollAll"),
      icon: <Server className="w-3.5 h-3.5 text-vx-ok" />,
      run: runPollAll,
    });
  },
};

export default workspaceNasPlugin;
