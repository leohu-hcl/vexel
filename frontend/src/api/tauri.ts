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
  AssetAnnotation,
  AssetHistoryPoint,
  AuditLogEntry,
  CliInfo,
  CreateAnnotationRequest,
  DiffResult,
  DirectoryAgentReviewRecord,
  DirectoryReviewLog,
  DirectoryReviewRequest,
  DirectoryReviewRunResult,
  ExportProcessOptions,
  ExportResult,
  GcReport,
  GlobalConfig,
  GovernanceReport,
  OcrConfig,
  OcrImageResult,
  OcrModelVariant,
  OcrStatus,
  PixelDiffSummary,
  PollAllSummary,
  Project,
  ProjectConfig,
  ProjectOverviewItem,
  ProjectTagCount,
  PsdRefreshResult,
  ReexportDirectoryReviewRequest,
  ReviewStateRecord,
  ReviewStatus,
  ReviewUpdateRequest,
  Revision,
  RevisionEntry,
  ScanPreviewResult,
  SourceCheckResult,
  StorageStats,
  SyncResult,
  VaultVerifyReport,
  VisualFeatureBackfillResult,
  WebhookConfig,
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

export function reviewExportAssetUrl(
  reviewId: number,
  relSubpath: string,
  cacheBust?: number,
): string {
  const encoded = relSubpath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const suffix = cacheBust ? `?v=${cacheBust}` : "";
  return `${PROTOCOL_BASE}/export/${reviewId}/${encoded}${suffix}`;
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

export async function pickSaveProfilePath(defaultName: string): Promise<string | null> {
  const res = await save({
    title: "导出项目规范包 (.artvault-profile.json)",
    defaultPath: defaultName,
    filters: [{ name: "ArtVault 项目规范包", extensions: ["json"] }],
  });
  return res ?? null;
}

export async function pickOpenProfilePath(): Promise<string | null> {
  const res = await open({
    title: "选择要导入的团队规范包 (.artvault-profile.json)",
    multiple: false,
    filters: [{ name: "ArtVault 项目规范包", extensions: ["json"] }],
  });
  return typeof res === "string" ? res : null;
}

export async function pickImageFile(title = "选择要识别的标注图或图片"): Promise<string | null> {
  const res = await open({
    title,
    multiple: false,
    filters: [
      {
        name: "图片文件",
        extensions: ["png", "jpg", "jpeg", "webp", "bmp", "tga", "tif", "tiff"],
      },
    ],
  });
  return typeof res === "string" ? res : null;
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
  getRevisionEntries: (projectId: string, revisionSelector: string, includeIgnored = false) =>
    invoke<RevisionEntry[]>("get_revision_entries", {
      projectId,
      revisionSelector,
      includeIgnored,
    }),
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
  listAnnotations: (projectId: string, relPath: string) =>
    invoke<AssetAnnotation[]>("list_annotations", { projectId, relPath }),
  addAnnotation: (req: CreateAnnotationRequest) =>
    invoke<AssetAnnotation>("add_annotation", { req }),
  updateAnnotation: (id: number, comment?: string | null, resolved?: boolean | null) =>
    invoke<void>("update_annotation", {
      id,
      comment: comment ?? null,
      resolved: resolved ?? null,
    }),
  deleteAnnotation: (id: number) => invoke<void>("delete_annotation", { id }),
  setAssetTags: (projectId: string, relPath: string, tags: string[]) =>
    invoke<string[]>("set_asset_tags", { projectId, relPath, tags }),
  batchAddAssetTag: (projectId: string, relPaths: string[], tag: string) =>
    invoke<number>("batch_add_asset_tag", { projectId, relPaths, tag }),
  listProjectTags: (projectId: string) =>
    invoke<ProjectTagCount[]>("list_project_tags", { projectId }),
  exportProjectProfile: (projectId: string, outputPath: string) =>
    invoke<string>("export_project_profile", { projectId, outputPath }),
  importProjectProfile: (projectId: string, inputPath: string) =>
    invoke<Project>("import_project_profile", { projectId, inputPath }),
  getWorkspaceOverview: () => invoke<ProjectOverviewItem[]>("get_workspace_overview"),
  pollAllProjectsNow: () => invoke<PollAllSummary>("poll_all_projects_now"),
  testProjectWebhook: (projectName: string, webhook: WebhookConfig) =>
    invoke<string>("test_project_webhook", { projectName, webhook }),
  sendDiffSummaryWebhook: (
    projectId: string,
    fromSelector: string | null,
    toSelector: string,
  ) =>
    invoke<string>("send_diff_summary_webhook", {
      projectId,
      fromSelector,
      toSelector,
    }),
  getAgentReviewRawOutput: (reviewId: number) =>
    invoke<string>("get_agent_review_raw_output", { reviewId }),

  exportFiles: (
    projectId: string,
    revisionSelector: string,
    relPaths: string[] | null,
    outputDir: string,
    flat = false,
    options?: ExportProcessOptions | null,
  ) =>
    invoke<ExportResult>("export_files", {
      projectId,
      revisionSelector,
      relPaths,
      outputDir,
      flat,
      options: options ?? null,
    }),
  syncToTargetProject: (params: {
    projectId: string;
    fromSelector?: string | null;
    revisionSelector: string;
    relPaths?: string[] | null;
    statusFilter?: ReviewStatus | null;
    targetRootOverride?: string | null;
    options?: ExportProcessOptions | null;
    dryRun: boolean;
  }) =>
    invoke<SyncResult>("sync_to_target_project", {
      projectId: params.projectId,
      fromSelector: params.fromSelector ?? null,
      revisionSelector: params.revisionSelector,
      relPaths: params.relPaths ?? null,
      statusFilter: params.statusFilter ?? null,
      targetRootOverride: params.targetRootOverride ?? null,
      options: params.options ?? null,
      dryRun: params.dryRun,
    }),
  generateReport: (
    projectId: string,
    fromSelector: string | null,
    toSelector: string,
    format: "html" | "md",
    outputPath?: string | null,
    onlyRejected = false,
  ) =>
    invoke<string>("generate_report", {
      projectId,
      fromSelector,
      toSelector,
      format,
      outputPath: outputPath ?? null,
      onlyRejected,
    }),
  getStorageStats: () => invoke<StorageStats>("get_storage_stats"),
  runGc: (dryRun: boolean) => invoke<GcReport>("run_gc", { dryRun }),
  verifyVault: (fullHash = false) => invoke<VaultVerifyReport>("verify_vault", { fullHash }),
  getGovernanceReport: (
    projectId: string,
    revisionSelector: string,
    options?: {
      minSimilarityPct?: number;
      crossDirOnly?: boolean;
      excludeSkipLint?: boolean;
    },
  ) =>
    invoke<GovernanceReport>("get_governance_report", {
      projectId,
      revisionSelector,
      minSimilarityPct: options?.minSimilarityPct ?? 92,
      crossDirOnly: options?.crossDirOnly ?? false,
      excludeSkipLint: options?.excludeSkipLint ?? true,
    }),
  backfillVisualFeatures: (projectId: string, revisionSelector: string) =>
    invoke<VisualFeatureBackfillResult>("backfill_visual_features", {
      projectId,
      revisionSelector,
    }),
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
  getDirectoryAgentReviewLog: (reviewId: number) =>
    invoke<DirectoryReviewLog>("get_directory_agent_review_log", { reviewId }),
  runAgentReviewDirectory: (req: DirectoryReviewRequest) =>
    invoke<DirectoryReviewRunResult>("run_agent_review_directory", { req }),
  reexportDirectoryReview: (req: ReexportDirectoryReviewRequest) =>
    invoke<DirectoryAgentReviewRecord>("reexport_directory_review", { req }),
  getOcrStatus: (variant?: OcrModelVariant | null, modelsDir?: string | null) =>
    invoke<OcrStatus>("get_ocr_status", {
      variant: variant ?? null,
      modelsDir: modelsDir ?? null,
    }),
  downloadOcrModels: (
    variant?: OcrModelVariant | null,
    modelsDir?: string | null,
    force = false,
  ) =>
    invoke<OcrStatus>("download_ocr_models", {
      variant: variant ?? null,
      modelsDir: modelsDir ?? null,
      force,
    }),
  runOcrOnFile: (filePath: string, overrideConfig?: OcrConfig | null) =>
    invoke<OcrImageResult>("run_ocr_on_file", {
      filePath,
      overrideConfig: overrideConfig ?? null,
    }),
  runOcrOnAsset: (
    projectId: string,
    revisionSelector: string,
    relPath: string,
    force = false,
  ) =>
    invoke<OcrImageResult>("run_ocr_on_asset", {
      projectId,
      revisionSelector,
      relPath,
      force,
    }),
  clearOcrCache: () => invoke<number>("clear_ocr_cache"),
  revealInExplorer: (targetPath: string, selectFile = false) =>
    invoke<void>("reveal_in_explorer", { targetPath, selectFile }),
  openPathDefault: (targetPath: string) =>
    invoke<void>("open_path_default", { targetPath }),
};
