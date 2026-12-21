import { GitCompareArrows } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { AssetTelemetryInspector, VisualDiffStageView } from "./VisualDiffStageView";

export const viewerImageDiffPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "image-diff",
      title: "检视舞台",
      shortLabel: "舞台",
      roles: ["stage"],
      handlesIntents: ["asset.openStage"],
      icon: <GitCompareArrows className="w-4 h-4" />,
      order: 20,
      renderView: () => <VisualDiffStageView ctx={ctx} />,
    });

    ctx.registerInspectorPanel({
      id: "image-diff.telemetry",
      title: "Asset Telemetry",
      order: 10,
      Component: () => <AssetTelemetryInspector ctx={ctx} />,
    });

    ctx.registerCommand({
      id: "diff.focusStage",
      title: "视觉 Diff：聚焦检视与对比舞台",
      category: "Viewer",
      shortcut: "1-4",
      run: () => ctx.host.focusView("image-diff"),
    });
  },
};

export default viewerImageDiffPlugin;
