import { ClipboardCheck } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import type { ReviewStatus } from "@vexel/contracts/review";
import { emitReviewLocalUpdates, type ReviewRecordUpdate } from "./reviewEvents";
import { makeReviewWorkflowView } from "./ReviewWorkflowView";
import { makeReviewInspectorPanel } from "./ReviewInspectorPanel";

interface ApplyReviewVerdictPayload {
  workspaceId: string;
  relPath: string;
  contentHash: string;
  status: ReviewStatus;
  humanNote?: string;
  consumerNote?: string;
  actor?: string;
}

const workflowReviewPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "workflow-review",
      title: "审核门禁",
      shortLabel: "审核",
      roles: ["review"],
      handlesIntents: ["review.openGate"],
      icon: <ClipboardCheck className="w-4 h-4" />,
      order: 30,
      renderView: makeReviewWorkflowView(ctx),
    });

    ctx.registerIntent("review.applyVerdict", async (raw) => {
      const payload = raw as ApplyReviewVerdictPayload | undefined;
      if (!payload?.workspaceId || !payload.relPath || !payload.status) return;
      const saved = await ctx.host.call<ReviewRecordUpdate>("review", "set", {
        workspaceId: payload.workspaceId,
        relPath: payload.relPath,
        contentHash: payload.contentHash ?? "",
        status: payload.status,
        humanNote: payload.humanNote,
        consumerNote: payload.consumerNote,
        actor: payload.actor ?? "agent",
      });
      emitReviewLocalUpdates(ctx, payload.workspaceId, [saved]);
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
