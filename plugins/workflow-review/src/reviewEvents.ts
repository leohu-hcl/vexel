import type { ReviewStatus } from "@vexel/sdk";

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

const EVENT_NAME = "vexel:review-local-updated";

export function emitReviewLocalUpdates(
  workspaceId: string,
  records: ReviewRecordUpdate[],
): void {
  if (typeof window === "undefined" || records.length === 0) return;
  window.dispatchEvent(
    new CustomEvent(EVENT_NAME, { detail: { workspaceId, records } }),
  );
}

export function onReviewLocalUpdates(
  handler: (payload: { workspaceId: string; records: ReviewRecordUpdate[] }) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<{ workspaceId: string; records: ReviewRecordUpdate[] }>)
      .detail;
    if (detail) handler(detail);
  };
  window.addEventListener(EVENT_NAME, listener);
  return () => window.removeEventListener(EVENT_NAME, listener);
}
