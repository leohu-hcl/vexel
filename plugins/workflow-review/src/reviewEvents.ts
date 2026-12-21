import type { Disposable, PluginContext } from "@vexel/sdk";
import type { ReviewStatus } from "@vexel/contracts/review";

export interface ReviewRecordUpdate {
  workspaceId: string;
  relPath: string;
  contentHash: string;
  status: ReviewStatus;
  humanNote: string;
  consumerNote?: string;
  actor: string;
  updatedMs: number;
}

export const REVIEW_LOCAL_UPDATED_TOPIC = "review:local-updated";

export function emitReviewLocalUpdates(
  ctx: PluginContext,
  workspaceId: string,
  records: ReviewRecordUpdate[],
): void {
  if (records.length === 0) return;
  ctx.host.events.emit(REVIEW_LOCAL_UPDATED_TOPIC, { workspaceId, records });
}

export function onReviewLocalUpdates(
  ctx: PluginContext,
  handler: (payload: { workspaceId: string; records: ReviewRecordUpdate[] }) => void,
): Disposable {
  return ctx.host.events.on<{ workspaceId: string; records: ReviewRecordUpdate[] }>(
    REVIEW_LOCAL_UPDATED_TOPIC,
    (detail) => {
      if (detail) handler(detail);
    },
  );
}
