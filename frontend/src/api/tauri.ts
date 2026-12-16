import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import type {
  AgentBatchSummary,
  AgentModelOption,
  AgentProfileConfig,
  AgentReviewConfig,
  AgentReviewRecord,
  AgentTestResult,
  AgentToolKind,
  AgentToolStatus,
  AssetHistoryPoint,
  AuditLogEntry,
  CliInfo,
  DiffResult,
  DirectoryAgentReviewRecord,
  DirectoryReviewRequest,
  DirectoryReviewRunResult,
  ExportResult,
  GcReport,
  GlobalConfig,
  PixelDiffSummary,
  Project,
  ProjectConfig,
  PsdRefreshResult,
  ReviewStateRecord,
  ReviewStatus,
  ReviewUpdateRequest,
  Revision,
  RevisionEntry,
  ScanPreviewResult,
  SourceCheckResult,
  StorageStats,
  VaultVerifyReport,
} from "../types";

const PROTOCOL_BASE = navigator.userAgent.includes("Windows")
  ? "http://artvault.localhost"
  : "artvault://localhost";

export function thumbUrl(sha256: string): string {
  return `${PROTOCOL_BASE}/thumb/${sha256}`;
}

export function previewUrl(cacheKey: string): string {
  return `${PROTOCOL_BASE}/preview/${cacheKey}`;
}

export function blobUrl(sha256: string, relPath: string): string {
  const filename = relPath.split("/").pop() || "asset.bin";
  return `${PROTOCOL_BASE}/blob/${sha256}/${encodeURIComponent(filename)}`;
}

export function formatRevSeq(seq: number): string {
  return `r${String(seq).padStart(3, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDateTime(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatShortTime(tsMs: number): string {
  const now = new Date();
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    now.getFullYear() === d.getFullYear() &&
    now.getMonth() === d.getMonth() &&
    now.getDate() === d.getDate();
  if (sameDay) {
    return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const yesterday = new Date(now.getTime() - 86400_000);
  const isYest =
    yesterday.getFullYear() === d.getFullYear() &&
    yesterday.getMonth() === d.getMonth() &&
    yesterday.getDate() === d.getDate();
  if (isYest) {
    return `昨天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export async function pickDirectory(title = "选择文件夹"): Promise<string | null> {
  const res = await open({
    directory: true,
    multiple: false,
    title,
  });
  return typeof res === "string" ? res : null;
}

export async function pickSaveReportPath(format: "html" | "md", defaultName: string): Promise<string | null> {
  const res = await save({
    title: "保存变更报告",
    defaultPath: defaultName,
    filters:
      format === "html"
        ? [{ name: "HTML 报告", extensions: ["html"] }]
        : [{ name: "Markdown 变更单", extensions: ["md"] }],
  });
  return res ?? null;
}

export const api = {
  getGlobalConfig: () => invoke<GlobalConfig>("get_global_config"),
  getSuggestedVaultRoot: () => invoke<string>("get_suggested_vault_root"),
  saveGlobalSettings: (config: GlobalConfig) =>
    invoke<GlobalConfig>("save_global_settings", { config }),
  getCliInfo: () => invoke<CliInfo>("get_cli_info"),

  checkSourcePath: (sourcePath: string) =>
    invoke<SourceCheckResult>("check_source_path", { sourcePath }),
  listProjects: () => invoke<Project[]>("list_projects"),
  createProject: (name: string, sourcePath: string, config?: ProjectConfig) =>
    invoke<Project>("create_project", { name, sourcePath, config: config ?? null }),
  updateProject: (projectId: string, name: string, sourcePath: string, config: ProjectConfig) =>
    invoke<Project>("update_project", { projectId, name, sourcePath, config }),
  deleteProject: (projectId: string) => invoke<void>("delete_project", { projectId }),
  setBaseline: (projectId: string, revisionSelector: string) =>
    invoke<Project>("set_baseline", { projectId, revisionSelector }),

  listRevisions: (projectId: string) => invoke<Revision[]>("list_revisions", { projectId }),
  deleteRevision: (projectId: string, revisionSelector: string) =>
    invoke<void>("delete_revision", { projectId, revisionSelector }),
  updateRevisionMeta: (revisionId: string, note: string, tags: string[]) =>
    invoke<void>("update_revision_meta", { revisionId, note, tags }),
  getRevisionEntries: (projectId: string, revisionSelector: string) =>
    invoke<RevisionEntry[]>("get_revision_entries", { projectId, revisionSelector }),
  getAssetHistory: (projectId: string, relPath: string) =>
    invoke<AssetHistoryPoint[]>("get_asset_history", { projectId, relPath }),

  scanPreview: (projectId: string, forceStrict = false) =>
    invoke<ScanPreviewResult>("scan_preview", { projectId, forceStrict }),
  cancelScanOperation: () => invoke<void>("cancel_scan_operation"),
  ingestSnapshot: (
    projectId: string,
    note: string,
    tags: string[],
    forceStrict = false,
    allowEmpty = false,
  ) =>
    invoke<Revision | null>("ingest_snapshot", {
      projectId,
      note,
      tags,
      forceStrict,
      allowEmpty,
    }),
  pullMetadataBlob: (
    projectId: string,
    revisionSelector: string,
    relPath: string,
    force = false,
  ) =>
    invoke<string>("pull_metadata_blob", { projectId, revisionSelector, relPath, force }),
  refreshPsdPreviews: (projectId: string, revisionSelector: string, forceRegenerate = false) =>
    invoke<PsdRefreshResult>("refresh_psd_previews", {
      projectId,
      revisionSelector,
      forceRegenerate,
    }),

  computeDiff: (
    projectId: string,
    fromSelector: string | null,
    toSelector: string,
    statusFilter?: ReviewStatus | null,
  ) =>
    invoke<DiffResult>("compute_diff", {
      projectId,
      fromSelector,
      toSelector,
      statusFilter: statusFilter ?? null,
    }),
  computePixelDiff: (
    oldRelPath: string,
    oldSha256: string,
    newRelPath: string,
    newSha256: string,
    threshold = 2,
  ) =>
    invoke<PixelDiffSummary>("compute_pixel_diff", {
      oldRelPath,
      oldSha256,
      newRelPath,
      newSha256,
      threshold,
    }),

  updateReview: (req: ReviewUpdateRequest) => invoke<ReviewStateRecord>("update_review", { req }),
  batchUpdateReview: (requests: ReviewUpdateRequest[]) =>
    invoke<ReviewStateRecord[]>("batch_update_review", { requests }),
  listAuditLogs: (projectId: string, limit = 200) =>
    invoke<AuditLogEntry[]>("list_audit_logs", { projectId, limit }),
  getAgentReviewRawOutput: (reviewId: number) =>
    invoke<string>("get_agent_review_raw_output", { reviewId }),

  exportFiles: (
    projectId: string,
    revisionSelector: string,
    relPaths: string[] | null,
    outputDir: string,
    flat = false,
  ) =>
    invoke<ExportResult>("export_files", {
      projectId,
      revisionSelector,
      relPaths,
      outputDir,
      flat,
    }),
  generateReport: (
    projectId: string,
    fromSelector: string | null,
    toSelector: string,
    format: "html" | "md",
    outputPath?: string | null,
  ) =>
    invoke<string>("generate_report", {
      projectId,
      fromSelector,
      toSelector,
      format,
      outputPath: outputPath ?? null,
    }),
  getStorageStats: () => invoke<StorageStats>("get_storage_stats"),
  runGc: (dryRun: boolean) => invoke<GcReport>("run_gc", { dryRun }),
  verifyVault: (fullHash = false) => invoke<VaultVerifyReport>("verify_vault", { fullHash }),
  getDefaultAgentBasePrompt: () => invoke<string>("get_default_agent_base_prompt"),
  detectAgentTools: () => invoke<AgentToolStatus[]>("detect_agent_tools"),
  fetchAgentModels: (tool: AgentToolKind, customPath?: string | null) =>
    invoke<AgentModelOption[]>("fetch_agent_models", { tool, customPath: customPath ?? null }),
  testAgentConnection: (
    tool: AgentToolKind,
    profile: AgentProfileConfig,
    timeoutSecs?: number,
  ) =>
    invoke<AgentTestResult>("test_agent_connection", {
      tool,
      profile,
      timeoutSecs: timeoutSecs ?? 45,
    }),
  runAgentReviewItem: (
    projectId: string,
    fromSelector: string | null,
    toSelector: string,
    relPath: string,
    overrideTool?: AgentToolKind | null,
    overrideModel?: string | null,
  ) =>
    invoke<AgentReviewRecord>("run_agent_review_item", {
      projectId,
      fromSelector,
      toSelector,
      relPath,
      overrideTool: overrideTool ?? null,
      overrideModel: overrideModel ?? null,
    }),
  runAgentReviewBatch: (
    projectId: string,
    fromSelector: string | null,
    toSelector: string,
    relPaths: string[],
    overrideTool?: AgentToolKind | null,
    overrideModel?: string | null,
    overrideConfig?: AgentReviewConfig | null,
  ) =>
    invoke<AgentBatchSummary>("run_agent_review_batch", {
      projectId,
      fromSelector,
      toSelector,
      relPaths,
      overrideTool: overrideTool ?? null,
      overrideModel: overrideModel ?? null,
      overrideConfig: overrideConfig ?? null,
    }),
  cancelAgentBatchReview: () => invoke<void>("cancel_agent_batch_review"),
  listDirectoryAgentReviews: (projectId: string) =>
    invoke<DirectoryAgentReviewRecord[]>("list_directory_agent_reviews", { projectId }),
  getDirectoryAgentReviewHistory: (projectId: string, dirPath: string, limit = 10) =>
    invoke<DirectoryAgentReviewRecord[]>("get_directory_agent_review_history", {
      projectId,
      dirPath,
      limit,
    }),
  runAgentReviewDirectory: (req: DirectoryReviewRequest) =>
    invoke<DirectoryReviewRunResult>("run_agent_review_directory", { req }),
  revealInExplorer: (targetPath: string, selectFile = false) =>
    invoke<void>("reveal_in_explorer", { targetPath, selectFile }),
};
