import type { RevisionSummary } from "@vexel/contracts/versioning";

export type NasTriggerMode = "manual" | "watch_notify" | "auto_ingest";

export interface NasWorkspaceSettings {
  rootPath: string;
  triggerMode: NasTriggerMode;
  pollIntervalMinutes: number;
  stabilityWindowSecs: number;
  largeFileThresholdMb: number;
  ignoreGlobs?: string[];
}

export interface NasHealthResult {
  online: boolean;
  isDir: boolean;
  latencyMs: number;
  normalizedPath: string;
  sampleEntries: number;
  error?: string | null;
}

export interface NasPollResult {
  workspaceId: string;
  workspaceName: string;
  online: boolean;
  triggerMode: NasTriggerMode;
  hasChanges: boolean;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  skippedUnstable: number;
  autoIngestedRevision?: RevisionSummary | null;
  checkedMs: number;
  error?: string | null;
}
