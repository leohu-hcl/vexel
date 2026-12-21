export interface CasStorageHealth {
  referencedBlobs: number;
  referencedBytes: number;
  snapshotBlobs: number;
  snapshotBytes: number;
  diskFiles: number;
  diskBytes: number;
  orphanFiles: number;
  orphanBytes: number;
  missingBlobs: number;
  largeCacheFiles: number;
  largeCacheBytes: number;
}

export interface RevisionSummary {
  id: string;
  workspaceId: string;
  seqNo: number;
  label: string;
  note: string;
  triggerKind: string;
  createdMs: number;
  isBaseline: boolean;
  totalFiles: number;
  totalBytes: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
}

export interface CasVerifyReport {
  fullHash: boolean;
  checkedBlobs: number;
  okBlobs: number;
  missingBlobs: string[];
  corruptedBlobs: string[];
  orphanFiles: number;
  orphanBytes: number;
  durationMs: number;
}

export interface CasGcReport {
  removedFiles: number;
  reclaimedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
  durationMs: number;
}
