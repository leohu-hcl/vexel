import type { ReviewStatus } from "@vexel/contracts/review";

export interface ReviewRecordView {
  workspaceId: string;
  relPath: string;
  contentHash: string;
  status: ReviewStatus;
  humanNote: string;
  consumerNote: string;
  actor: string;
  updatedMs: number;
}

export type LintSeverity = "error" | "warning" | "info";

export interface LintRules {
  maxFileSizeKb: number;
  requireEvenDimensions: boolean;
  requireMultipleOf4: boolean;
  maxResolution: number;
  maxTransparentMarginPct: number;
  forbidNonAsciiFilename: boolean;
  forbidSpacesOrSpecialChars: boolean;
  skipLintGlobs: string[];
  alignExemptGlobs: string[];
}

export interface LintIssue {
  relPath: string;
  ruleCode: string;
  severity: LintSeverity;
  message: string;
  detail: string;
}

export interface FormatBucket {
  ext: string;
  count: number;
  totalBytes: number;
}

export interface HeavyAssetItem {
  relPath: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  ext: string;
}

export interface DuplicateGroup {
  contentHash: string;
  sizeBytes: number;
  wastedBytes: number;
  paths: string[];
}

export interface AssetGovernanceSummary {
  totalFiles: number;
  totalBytes: number;
  checkedFiles: number;
  skippedFiles: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  healthScore: number;
  duplicateGroupCount: number;
  duplicateWastedBytes: number;
  formatBreakdown: FormatBucket[];
  largestFiles: HeavyAssetItem[];
  duplicateGroups: DuplicateGroup[];
}

export interface LintGovernanceReport {
  workspaceId: string;
  rules: LintRules;
  summary: AssetGovernanceSummary;
  issues: LintIssue[];
}

export interface PathMappingRule {
  sourcePrefix: string;
  targetPrefix: string;
}

export interface ExportSyncConfig {
  targetRoot: string;
  mappings: PathMappingRule[];
  flat: boolean;
  trimTransparent: boolean;
  alignMultipleOf4: boolean;
  writeUnityMeta: boolean;
  backupBeforeOverwrite: boolean;
  autoMarkSynced: boolean;
}

export interface SyncPreviewItem {
  relPath: string;
  targetRelPath: string;
  targetAbsPath: string;
  targetExists: boolean;
  willProcessPng: boolean;
  hasUnityMeta: boolean;
  nineSlice?: [number, number, number, number] | null;
}

export interface SyncPreviewResult {
  workspaceId: string;
  targetRoot: string;
  totalItems: number;
  overwriteCount: number;
  newCount: number;
  metaPatchCount: number;
  items: SyncPreviewItem[];
}

export interface SyncItemOutcome {
  relPath: string;
  targetAbsPath: string;
  status: string;
  unityMetaUpdated: boolean;
  trimmedOrPadded: boolean;
  error?: string | null;
}

export interface SyncExecutionResult {
  workspaceId: string;
  targetRoot: string;
  exportedCount: number;
  overwrittenCount: number;
  skippedIdenticalCount: number;
  failedCount: number;
  unityMetaUpdatedCount: number;
  backupDir?: string | null;
  markedSyncedPaths: string[];
  items: SyncItemOutcome[];
}

export interface SyncHistoryEntry {
  id: string;
  workspaceId: string;
  targetRoot: string;
  exportedCount: number;
  overwrittenCount: number;
  skippedIdenticalCount: number;
  failedCount: number;
  unityMetaUpdatedCount: number;
  backupDir?: string | null;
  createdMs: number;
}

export type WebhookKind = "feishu" | "we_com" | "ding_talk" | "generic";

export interface WebhookConfig {
  enabled: boolean;
  kind: WebhookKind;
  url: string;
}

export interface WebhookSendResult {
  ok: boolean;
  statusCode: number;
  responseBody: string;
  error?: string | null;
}

export interface WorkspaceReviewConfig {
  lintRules: LintRules;
  exportSync: ExportSyncConfig;
  webhook: WebhookConfig;
}

export interface ReportGenerateResult {
  format: string;
  title: string;
  itemCount: number;
  savedPath?: string | null;
  content: string;
}
