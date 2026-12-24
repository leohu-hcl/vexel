import { Crosshair, GitCompareArrows } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { AssetTelemetryInspector, VisualDiffStageView } from "./VisualDiffStageView";

export const viewerImageDiffPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "image-diff",
      title: ctx.i18n.bind("view.title"),
      shortLabel: ctx.i18n.bind("view.shortLabel"),
      roles: ["stage"],
      handlesIntents: ["asset.openStage"],
      icon: <GitCompareArrows className="w-4 h-4" />,
      order: 20,
      renderView: ({ panelId, isFocused }) => (
        <VisualDiffStageView ctx={ctx} panelId={panelId} isFocused={isFocused} />
      ),
    });

    ctx.registerInspectorPanel({
      id: "image-diff.telemetry",
      title: ctx.i18n.bind("inspector.telemetryTitle"),
      icon: <Crosshair className="w-3.5 h-3.5 text-vx-studio" />,
      order: 10,
      Component: () => <AssetTelemetryInspector ctx={ctx} />,
    });

    ctx.registerCommand({
      id: "diff.focusStage",
      title: ctx.i18n.bind("command.focusStage"),
      category: ctx.i18n.bind("command.catViewer"),
      shortcut: "1-4",
      run: () => ctx.host.focusView("image-diff"),
    });
  },
};

export default viewerImageDiffPlugin;
