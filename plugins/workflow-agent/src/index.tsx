import { Bot } from "lucide-react";
import type { VexelPlugin } from "@vexel/sdk";
import { makeAgentWorkflowView } from "./AgentWorkflowView";
import { makeAgentInspectorPanel } from "./AgentInspectorPanel";

const workflowAgentPlugin: VexelPlugin = {
  activate(ctx) {
    ctx.registerActivityRail({
      id: "workflow-agent",
      title: "AI 审图",
      shortLabel: "AI",
      roles: ["agent"],
      handlesIntents: ["agent.openReview"],
      icon: <Bot className="w-4 h-4" />,
      order: 35,
      renderView: makeAgentWorkflowView(ctx),
    });

    ctx.registerInspectorPanel({
      id: "workflow-agent.inspect",
      title: "AI 审图",
      order: 30,
      when: (asset, workspace) => Boolean(asset && workspace),
      Component: makeAgentInspectorPanel(ctx),
    });

    ctx.registerCommand({
      id: "workflow-agent.open",
      title: "打开 AI Agent 多 CLI 联合审图与流监控台",
      category: "AI Agent",
      run: () => ctx.host.focusView("workflow-agent"),
    });
  },
};

export default workflowAgentPlugin;
