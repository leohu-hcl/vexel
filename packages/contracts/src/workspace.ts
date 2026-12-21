import type { AssetEntry, DiffEntry } from "@vexel/sdk";

export interface LocalScanResult {
  workspaceId: string;
  rootPath: string;
  totalFiles: number;
  totalBytes: number;
  directories: string[];
  entries: AssetEntry[];
}

export interface AdhocDiffSummary {
  workspaceId: string;
  mode: "files" | "folders";
  leftLabel: string;
  rightLabel: string;
  items: DiffEntry[];
}

export type LargeCacheState = "cached" | "stale" | "uncached";

export interface LargeCacheProgressEvent {
  transferId: string;
  workspaceId: string;
  relPath: string;
  copiedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  phase: "copying" | "finalizing" | "done" | "up_to_date" | "error" | string;
}

export interface LargeFileCacheResult {
  status: "downloaded" | "updated" | "up_to_date" | string;
  entry: AssetEntry;
  oldShaRemoved: boolean;
  freedBytes: number;
  durationMs: number;
}

export interface LargeCacheEvictReport {
  evictedEntries: number;
  removedBlobs: number;
  reclaimedBytes: number;
}
