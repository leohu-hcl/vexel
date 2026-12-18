import { ClipboardCheck } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { makeReviewWorkflowView } from "./ReviewWorkflowView";
import { makeReviewInspectorPanel } from "./ReviewInspectorPanel";

const workflowReviewPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "workflow-review",
      title: "审核门禁",
      shortLabel: "审核",
      icon: <ClipboardCheck className="w-4 h-4" />,
      order: 30,
      renderView: makeReviewWorkflowView(ctx),
    });

    ctx.registerInspectorPanel({
      id: "workflow-review.gate",
      title: "审核门禁",
      order: 25,
      when: (asset, workspace) => Boolean(asset && workspace),
      Component: makeReviewInspectorPanel(ctx),
    });

    ctx.registerCommand({
      id: "workflow-review.open",
      title: "打开审核门禁 / 切图体检 / Unity 同步台",
      category: "Review",
      run: () => ctx.host.focusView("workflow-review"),
    });
  },
};

export default workflowReviewPlugin;
