import { History } from "lucide-react";
import type { InspectorPanelProps, VexelPlugin } from "@vexel/sdk";
import { FileHistoryInspector } from "./FileHistoryInspector";
import { VersioningView } from "./VersioningView";

const versioningPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "versioning",
      title: "版本时间轴",
      icon: <History className="w-4 h-4" />,
      order: 20,
      renderView: () => <VersioningView ctx={ctx} />,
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
  },
};

export default versioningPlugin;
