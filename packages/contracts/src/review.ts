import type { AssetEntry } from "@vexel/sdk";

export type ReviewStatus = "pending" | "approved" | "rejected" | "synced" | "ignored";

export interface ReviewQueueItem {
  relPath: string;
  prevRelPath?: string | null;
  change: string;
  contentHash: string;
  asset: AssetEntry;
  oldAsset?: AssetEntry | null;
  status: ReviewStatus;
  humanNote: string;
  consumerNote: string;
  actor: string;
  updatedMs: number;
}

export interface ReviewListStats {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  synced: number;
  ignored: number;
}

export interface ReviewListResult {
  workspaceId: string;
  scope: string;
  stats: ReviewListStats;
  items: ReviewQueueItem[];
}
