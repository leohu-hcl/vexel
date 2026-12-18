import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CheckCheck, ClipboardCheck, X } from "lucide-react";
import { Button, InspectorSection, StatusPill, type StatusTone } from "@vexel/ui-kit";
import type {
  InspectorPanelProps,
  PluginContext,
  ReviewStatus,
} from "@vexel/sdk";
import { emitReviewLocalUpdates, onReviewLocalUpdates } from "./reviewEvents";

interface ReviewRecordView {
  workspaceId: string;
  relPath: string;
  contentHash: string;
  status: ReviewStatus;
  humanNote: string;
  consumerNote: string;
  actor: string;
  updatedMs: number;
}

const STATUS_META: Record<ReviewStatus, { label: string; tone: StatusTone }> = {
  pending: { label: "待审核", tone: "pending" },
  approved: { label: "已放行", tone: "approved" },
  rejected: { label: "需返修", tone: "rejected" },
  synced: { label: "已同步", tone: "synced" },
  ignored: { label: "已忽略", tone: "neutral" },
};

export function makeReviewInspectorPanel(ctx: PluginContext) {
  return function ReviewInspectorPanel({ workspace, asset }: InspectorPanelProps) {
    const [record, setRecord] = useState<ReviewRecordView | null>(null);
    const [note, setNote] = useState("");
    const [saving, setSaving] = useState(false);
    const reqSeqRef = useRef(0);

    const workspaceId = workspace?.id ?? "";
    const relPath = asset?.assetRef.relPath ?? "";
    const contentHash =
      asset?.assetRef.contentHash ??
      (asset ? `live:${asset.sizeBytes}:${asset.modifiedMs}` : "");

    const fetchSingle = useCallback(async () => {
      if (!workspaceId || !relPath) {
        setRecord(null);
        setNote("");
        return;
      }
      const seq = ++reqSeqRef.current;
      try {
        const hit = await ctx.host.call<ReviewRecordView | null>("review", "get", {
          workspaceId,
          relPath,
          contentHash,
        });
        if (seq !== reqSeqRef.current) return;
        setRecord(hit ?? null);
        setNote(hit?.humanNote ?? "");
      } catch {
        if (seq !== reqSeqRef.current) return;
        setRecord(null);
      }
    }, [workspaceId, relPath, contentHash]);

    useEffect(() => {
      if (!workspaceId || !relPath) {
        reqSeqRef.current += 1;
        setRecord(null);
        setNote("");
        return;
      }
      const timer = window.setTimeout(() => {
        void fetchSingle();
      }, 80);
      return () => {
        window.clearTimeout(timer);
      };
    }, [workspaceId, relPath, fetchSingle]);

    useEffect(() => {
      const sub = ctx.host.onEvent("vexel:review-external-change", () => {
        void fetchSingle();
      });
      return () => sub.dispose();
    }, [fetchSingle]);

    useEffect(() => {
      return onReviewLocalUpdates(({ workspaceId: wsId, records }) => {
        if (!workspaceId || !relPath || wsId !== workspaceId) return;
        const normalizedRel = relPath.replace(/\\/g, "/");
        const hit =
          records.find(
            (r) => r.relPath === normalizedRel && (r.contentHash === contentHash || !r.contentHash),
          ) ?? records.find((r) => r.relPath === normalizedRel);
        if (hit) {
          setRecord({
            workspaceId: hit.workspaceId,
            relPath: hit.relPath,
            contentHash: hit.contentHash,
            status: hit.status,
            humanNote: hit.humanNote,
            consumerNote: hit.consumerNote ?? "",
            actor: hit.actor,
            updatedMs: hit.updatedMs,
          });
          setNote(hit.humanNote);
        }
      });
    }, [workspaceId, relPath, contentHash]);

    if (!workspace || !asset) return null;

    const status: ReviewStatus = record?.status ?? "pending";
    const meta = STATUS_META[status];

    const setStatus = async (next: ReviewStatus) => {
      setSaving(true);
      try {
        const saved = await ctx.host.call<ReviewRecordView>("review", "set", {
          workspaceId: workspace.id,
          relPath,
          contentHash: record?.contentHash || contentHash,
          status: next,
          humanNote: note,
          actor: "human",
        });
        setRecord(saved);
        setNote(saved.humanNote ?? note);
        emitReviewLocalUpdates(workspace.id, [saved]);
        ctx.host.toast("success", `${relPath} → ${STATUS_META[next].label}`);
      } catch (err) {
        ctx.host.toast("error", `审核状态保存失败: ${String(err)}`);
      } finally {
        setSaving(false);
      }
    };

    return (
      <InspectorSection
        title="审核门禁"
        right={<StatusPill tone={meta.tone}>{meta.label}</StatusPill>}
      >
        <div className="flex flex-col gap-2">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder="审核/返修备注或九宫格参数…"
            className="w-full rounded-[6px] border border-vx-line bg-vx-surface px-2 py-1.5 text-[11.5px] text-vx-ink placeholder:text-vx-ink-muted resize-none focus:outline-2 focus:outline-vx-studio"
          />
          <div className="grid grid-cols-3 gap-1.5">
            <Button
              size="sm"
              variant="primary"
              disabled={saving}
              icon={<Check className="w-3 h-3" />}
              onClick={() => void setStatus("approved")}
            >
              放行
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={saving}
              icon={<X className="w-3 h-3" />}
              onClick={() => void setStatus("rejected")}
            >
              返修
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={saving}
              icon={<CheckCheck className="w-3 h-3" />}
              onClick={() => void setStatus("synced")}
            >
              同步
            </Button>
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={<ClipboardCheck className="w-3 h-3" />}
            onClick={() => ctx.host.focusView("workflow-review")}
          >
            打开完整审核与同步台
          </Button>
        </div>
      </InspectorSection>
    );
  };
}
