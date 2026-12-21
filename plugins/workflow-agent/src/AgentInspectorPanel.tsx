import { useEffect, useState } from "react";
import { Bot, Play } from "lucide-react";
import { Button, InspectorSection, StatusPill, type StatusTone } from "@vexel/ui-kit";
import type { InspectorPanelProps, PluginContext } from "@vexel/sdk";
import type { AgentItemReviewRecord, AgentVerdict } from "./types";

const VERDICT_META: Record<AgentVerdict, { label: string; tone: StatusTone }> = {
  approve: { label: "AI 建议放行", tone: "approved" },
  needs_review: { label: "AI 建议复核", tone: "pending" },
  reject: { label: "AI 建议返修", tone: "rejected" },
};

export function makeAgentInspectorPanel(ctx: PluginContext) {
  return function AgentInspectorPanel({ workspace, asset }: InspectorPanelProps) {
    const [latest, setLatest] = useState<AgentItemReviewRecord | null>(null);
    const [running, setRunning] = useState(false);

    const workspaceId = workspace?.id ?? "";
    const relPath = asset?.assetRef.relPath ?? "";

    useEffect(() => {
      if (!workspaceId || !relPath) {
        setLatest(null);
        return;
      }
      let alive = true;
      const timer = window.setTimeout(() => {
        ctx.host
          .call<AgentItemReviewRecord[]>("agent", "listItemReviews", {
            workspaceId,
            relPath,
            limit: 1,
          })
          .then((list) => {
            if (alive) setLatest(list[0] ?? null);
          })
          .catch(() => {
            if (alive) setLatest(null);
          });
      }, 80);
      return () => {
        alive = false;
        window.clearTimeout(timer);
      };
    }, [workspaceId, relPath]);

    if (!workspace || !asset) return null;

    const handleQuickReview = async () => {
      setRunning(true);
      try {
        const sha256 =
          asset.assetRef.locator.kind === "cas" ? asset.assetRef.locator.sha256 : undefined;
        const rec = await ctx.host.call<AgentItemReviewRecord>("agent", "runSingle", {
          workspaceId: workspace.id,
          relPath,
          sha256,
        });
        setLatest(rec);
        ctx.host.toast("success", `AI 审图完成：${VERDICT_META[rec.verdict].label}`);
      } catch (err) {
        ctx.host.toast("error", `AI 审图失败: ${String(err)}`);
      } finally {
        setRunning(false);
      }
    };

    return (
      <InspectorSection
        title="AI 审图"
        right={
          latest ? (
            <StatusPill tone={VERDICT_META[latest.verdict].tone}>
              {VERDICT_META[latest.verdict].label}
            </StatusPill>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-2">
          {latest ? (
            <>
              <p className="text-[11.5px] text-vx-ink-soft leading-relaxed">{latest.summary}</p>
              {latest.findings.length > 0 && (
                <ul className="list-disc pl-4 text-[11px] text-vx-ink-muted">
                  {latest.findings.slice(0, 3).map((f, i) => (
                    <li key={i}>{f}</li>
                  ))}
                </ul>
              )}
              <div className="vx-mono text-[10px] text-vx-ink-muted">
                {latest.tool} · {latest.model} · {(latest.durationMs / 1000).toFixed(1)}s
              </div>
            </>
          ) : (
            <p className="text-[11.5px] text-vx-ink-muted">该资产尚无 AI 审图记录。</p>
          )}
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="primary"
              disabled={running}
              icon={<Play className="w-3 h-3" />}
              onClick={() => void handleQuickReview()}
              className="flex-1"
            >
              {running ? "审阅中…" : "立即 AI 审图"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Bot className="w-3 h-3" />}
              onClick={() => ctx.host.focusView("workflow-agent")}
            >
              控制台
            </Button>
          </div>
        </div>
      </InspectorSection>
    );
  };
}
