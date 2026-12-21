import type { AssetEntry, DiffEntry } from "@vexel/sdk";
import type { RevisionSummary } from "@vexel/contracts/versioning";

export interface SnapshotConfig {
  workspaceId: string;
  largeFileThresholdMb: number;
  stabilityWindowSecs: number;
  ignoreGlobs: string[];
  baselineRevId?: string | null;
}

export interface SnapshotScanPreview {
  workspaceId: string;
  hasChanges: boolean;
  totalFiles: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  skippedUnstable: number;
  skippedIgnored: number;
  estimatedIngestBytes: number;
  durationMs: number;
  items: DiffEntry[];
}

export interface SnapshotCreateResult {
  created: boolean;
  revision?: RevisionSummary | null;
  skippedUnstable: number;
  skippedIgnored: number;
  newBlobs: number;
  dedupBlobs: number;
  durationMs: number;
}

export interface SnapshotDiffStats {
  total: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  dimensionChanged: number;
}

export interface SnapshotDiffResult {
  workspaceId: string;
  fromRev?: RevisionSummary | null;
  toRev: RevisionSummary;
  stats: SnapshotDiffStats;
  items: DiffEntry[];
}

export interface FileHistoryPoint {
  revisionId: string;
  seqNo: number;
  label: string;
  note: string;
  createdMs: number;
  change: "added" | "modified" | "deleted" | "renamed";
  asset: AssetEntry;
}

export interface SnapshotStats {
  workspaceId: string;
  revisionCount: number;
  baselineRevId?: string | null;
  casBlobCount: number;
  casTotalBytes: number;
}
