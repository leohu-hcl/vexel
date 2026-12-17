export type ScanTriggerMode = "manual" | "watch_notify" | "auto_ingest";
export type DetectMode = "fast" | "strict";
export type LargeFilePolicy = "metadata_only" | "ignore" | "store_full";
export type StorageState = "stored" | "metadata_only";
export type AssetKind = "image" | "psd" | "generic" | "spine" | "sequence" | "audio" | "font";
export type LintSeverity = "error" | "warning" | "info";
export type ChangeType = "added" | "modified" | "deleted" | "renamed";
export type ReviewStatus = "pending" | "approved" | "rejected" | "synced" | "ignored";
export type AgentToolKind = "omp" | "codex" | "claude" | "pi" | "agy";
export type AgentApplyMode = "suggest_only" | "auto_approve_safe" | "auto_apply_all";
export type AgentVerdict = "approve" | "needs_review" | "ignore";
export type AgentRiskLevel = "low" | "medium" | "high";

export interface AgentProfileConfig {
  executable_path: string;
  model: string;
  reasoning_effort?: string;
  extra_args: string;
}

export type OcrModelVariant = "mobile" | "server";

export interface OcrConfig {
  enabled: boolean;
  variant: OcrModelVariant;
  models_dir: string;
  enable_tiling: boolean;
  tile_trigger_px: number;
  tile_size_px: number;
  tile_overlap_px: number;
  min_confidence: number;
  max_lines_in_prompt: number;
  only_reference_images: boolean;
}

export interface OcrTextLine {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
  px_box: [number, number, number, number];
}

export interface OcrImageResult {
  sha256: string;
  engine_key: string;
  image_width: number;
  image_height: number;
  tiled: boolean;
  lines: OcrTextLine[];
  duration_ms: number;
  from_cache: boolean;
  created_at: number;
}

export interface OcrModelFileStatus {
  name: string;
  role: string;
  path: string;
  exists: boolean;
  size_bytes: number;
  expected_bytes: number;
}

export interface OcrStatus {
  enabled: boolean;
  variant: OcrModelVariant;
  engine_key: string;
  models_dir: string;
  ready: boolean;
  files: OcrModelFileStatus[];
  missing_files: string[];
  cached_images: number;
}

export interface AgentReviewConfig {
  enabled: boolean;
  active_tool: AgentToolKind;
  apply_mode: AgentApplyMode;
  attach_images: boolean;
  timeout_secs: number;
  batch_chunk_size: number;
  shared_asset_globs: string[];
  base_prompt: string;
  custom_prompt: string;
  profiles: Record<string, AgentProfileConfig>;
  ocr?: OcrConfig;
}

export interface AgentToolStatus {
  tool: AgentToolKind;
  display_name: string;
  installed: boolean;
  resolved_path: string | null;
  version_hint: string | null;
  supports_model_list: boolean;
  suggested_models: string[];
}

export interface AgentModelOption {
  id: string;
  label: string;
  reasoning_levels?: string[];
  default_reasoning_level?: string;
}

export interface AgentReviewRecord {
  id: number;
  project_id: string;
  rel_path: string;
  content_fingerprint: string;
  tool: string;
  model: string;
  verdict: AgentVerdict;
  risk: AgentRiskLevel;
  summary: string;
  findings: string[];
  suggested_note: string;
  raw_output: string;
  has_raw_output?: boolean;
  applied_status: ReviewStatus | null;
  duration_ms: number;
  created_at: number;
}

export interface AgentTestResult {
  ok: boolean;
  tool: string;
  model: string;
  duration_ms: number;
  output: string;
  error: string | null;
}

export interface AgentStreamEvent {
  ts_ms: number;
  kind: "status" | "tool_start" | "tool_done" | "text_delta" | "stderr" | "usage" | "warning" | string;
  text: string;
  tool_name?: string | null;
  total_tokens?: number | null;
  chunk_index?: number | null;
  chunk_total?: number | null;
}

export interface DirectoryReviewLog {
  raw_output: string;
  execution_log: string;
}

export interface AgentBatchProgressEvent {
  current: number;
  total: number;
  chunk_index: number;
  chunk_total: number;
  rel_path: string;
  ok: boolean;
  record: AgentReviewRecord | null;
  error: string | null;
}

export interface AgentBatchSummary {
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  cancelled: boolean;
  batch_summaries: string[];
  errors: string[];
}

export type ReviewIssueSeverity = "p0" | "p1";

export type ReviewIssueCategory =
  | "missing_slice"
  | "wrong_slice"
  | "edge_clipping_0px"
  | "naming_typo"
  | "transparent_waste"
  | "nine_slice"
  | "text_spec_conflict"
  | "other";

export interface NormalizedBBox {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}

export interface DirectoryReviewIssue {
  id: string;
  severity: ReviewIssueSeverity;
  category: ReviewIssueCategory;
  module_path: string;
  target_path: string;
  reference_path: string;
  title: string;
  detail: string;
  fix_action: string;
  source: "deterministic" | "ai" | "hybrid" | "manual" | string;
  target_boxes: NormalizedBBox[];
  reference_boxes: NormalizedBBox[];
  pixel_overlay: "none" | "edge_0px" | "alpha_leak" | "transparent_waste" | string;
  annotated_slice_rel?: string | null;
  annotated_ref_rel?: string | null;
  included: boolean;
}

export interface ReviewStandardConfig {
  check_missing_slices: boolean;
  check_wrong_or_broken_slices: boolean;
  check_edge_clipping_0px: boolean;
  check_naming_typos: boolean;
  check_excessive_transparency: boolean;
  transparent_waste_threshold_pct: number;
  check_nine_slice_friendly: boolean;
  check_font_spec_baked_text_conflict: boolean;
  ignore_ui_logic_and_button_states: boolean;
  ignore_reference_sheet_defects: boolean;
  ignore_i18n_baked_text: boolean;
  ignore_design_spec_copy_diffs: boolean;
  ignore_code_solvable_effects: boolean;
  report_output_dir: string;
  auto_export_bundle: boolean;
  parallel_submodule_workers: number;
  custom_ignore_notes: string;
}

export interface ReexportDirectoryReviewRequest {
  review_id: number;
  issues: DirectoryReviewIssue[];
  output_dir_override?: string | null;
}

export interface DirectoryAgentReviewRecord {
  id: number;
  project_id: string;
  revision_id: string;
  dir_path: string;
  include_subdirs: boolean;
  tool: string;
  model: string;
  overall_verdict: AgentVerdict;
  overall_risk: AgentRiskLevel;
  summary: string;
  missing_assets: string[];
  consistency_issues: string[];
  recommendations: string[];
  art_feedback: string;
  extra_instruction: string;
  item_count: number;
  reviewed_count: number;
  skipped_count: number;
  failed_count: number;
  duration_ms: number;
  created_at: number;
  has_raw_output?: boolean;
  issues?: DirectoryReviewIssue[];
  export_dir?: string;
}

export type DirectoryReviewMode = "auto" | "workspace" | "chunked";

export interface DirectoryReviewRequest {
  project_id: string;
  revision_selector: string;
  dir_path: string;
  include_subdirs: boolean;
  exclude_noise: boolean;
  skip_already_reviewed: boolean;
  extra_instruction: string;
  override_tool?: AgentToolKind | null;
  override_model?: string | null;
  review_mode?: DirectoryReviewMode;
  reference_paths?: string[] | null;
  exclude_references_from_items?: boolean;
  include_linked_projects?: boolean;
  linked_project_paths?: string[] | null;
  review_standard?: ReviewStandardConfig | null;
}

export interface DirectoryReviewRunResult {
  record: DirectoryAgentReviewRecord | null;
  dir_path: string;
  total_in_dir: number;
  reviewed: number;
  skipped: number;
  succeeded: number;
  failed: number;
  cancelled: boolean;
  errors: string[];
}

export interface LintRulesConfig {
  check_dimension_change: boolean;
  check_even_dimensions: boolean;
  check_multiple_of_4: boolean;
  skip_lint_globs: string[];
  align_exempt_globs: string[];
  check_max_resolution: boolean;
  max_resolution_px: number;
  check_max_file_size: boolean;
  max_file_size_kb: number;
  check_filename_chars: boolean;
  warn_non_ascii_filename: boolean;
  check_transparent_margin: boolean;
  transparent_margin_threshold_pct: number;
}

export interface SyncPathMapping {
  source_prefix: string;
  target_dir: string;
  enabled: boolean;
}

export interface ExportProcessOptions {
  trim_transparent: boolean;
  pad_align_4: boolean;
  write_unity_meta_border: boolean;
  backup_before_overwrite: boolean;
}

export interface WebhookConfig {
  enabled: boolean;
  provider: "feishu" | "wecom" | "dingtalk" | "generic" | string;
  url: string;
  notify_on_nas_change: boolean;
  notify_on_auto_ingest: boolean;
}

export interface ProjectOverviewItem {
  project_id: string;
  project_name: string;
  source_path: string;
  scan_trigger_mode: ScanTriggerMode;
  revision_count: number;
  baseline_seq: number | null;
  latest_seq: number | null;
  latest_created_at: number | null;
  latest_total_files: number;
  latest_total_bytes: number;
  latest_lint_warnings: number;
  review_progress: ReviewProgress;
  webhook_enabled: boolean;
  has_sync_target: boolean;
}

export interface PollAllSummary {
  checked: number;
  changed_projects: number;
  total_changes: number;
  failed: number;
  message: string;
}

export interface SyncPreviewItem {
  rel_path: string;
  target_rel_path: string;
  target_abs_path: string;
  will_overwrite: boolean;
  already_identical?: boolean;
  meta_border_needs_update?: boolean;
  has_unity_meta: boolean;
  nine_slice_border?: [number, number, number, number];
  skipped_reason?: string;
}

export interface SyncResult {
  dry_run: boolean;
  target_project_root: string;
  backup_dir?: string;
  synced: ExportedFile[];
  meta_updated: string[];
  skipped_identical?: string[];
  skipped_metadata_only: string[];
  missing: string[];
  previews: SyncPreviewItem[];
}

export type LinkedProjectRole = "client_code" | "engine_host" | "docs" | "other";

export interface LinkedProjectConfig {
  name: string;
  path: string;
  role: LinkedProjectRole | string;
  note: string;
  ai_readonly: boolean;
}

export interface ProjectConfig {
  scan_trigger_mode: ScanTriggerMode;
  poll_interval_minutes: number;
  detect_mode: DetectMode;
  stability_window_secs: number;
  include_globs: string[];
  ignore_globs: string[];
  large_file_threshold_mb: number;
  large_file_policy: LargeFilePolicy;
  large_file_extensions: string[];
  large_ext_policy: LargeFilePolicy;
  lint_rules: LintRulesConfig;
  review_standard?: ReviewStandardConfig;
  ai_custom_prompt?: string;
  ai_shared_asset_globs?: string[];
  target_project_root?: string;
  linked_projects?: LinkedProjectConfig[];
  sync_mappings?: SyncPathMapping[];
  default_export_options?: ExportProcessOptions;
  webhook?: WebhookConfig;
}

export interface GlobalConfig {
  vault_root: string | null;
  theme: "dark" | "light" | string;
  default_canvas_bg: "checker" | "dark" | "light" | "gray" | string;
  default_project_config: ProjectConfig;
  agent_review: AgentReviewConfig;
}

export interface Project {
  id: string;
  name: string;
  source_path: string;
  baseline_revision_id: string | null;
  baseline_seq: number | null;
  latest_revision_id: string | null;
  latest_seq: number | null;
  revision_count: number;
  config: ProjectConfig;
  created_at: number;
  updated_at: number;
}

export interface ReviewProgress {
  total: number;
  pending: number;
  approved: number;
  rejected?: number;
  synced: number;
  ignored: number;
}

export interface AssetAnnotation {
  id: number;
  project_id: string;
  rel_path: string;
  content_fingerprint: string;
  seq_no: number;
  kind: "pin" | "rect" | string;
  x: number;
  y: number;
  w: number;
  h: number;
  comment: string;
  resolved: boolean;
  author: string;
  created_at: number;
}

export interface CreateAnnotationRequest {
  project_id: string;
  rel_path: string;
  content_fingerprint: string;
  kind: "pin" | "rect";
  x: number;
  y: number;
  w?: number;
  h?: number;
  comment: string;
  author?: string;
}

export interface RevisionStats {
  total_files: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  metadata_only: number;
  total_bytes: number;
  ingested_bytes: number;
  lint_warnings: number;
  dimension_changed: number;
}

export interface Revision {
  id: string;
  project_id: string;
  seq_no: number;
  trigger_mode: string;
  note: string;
  tags: string[];
  stats: RevisionStats;
  created_at: number;
  is_baseline: boolean;
  review_progress: ReviewProgress;
}

export interface RevisionRef {
  id: string;
  seq_no: number;
  note: string;
  created_at: number;
}

export interface ImageMeta {
  width: number;
  height: number;
  has_alpha: boolean;
  color_type: string;
  format: string;
  transparent_margin_pct: number | null;
  has_preview?: boolean;
  dhash?: string | null;
  dominant_colors?: string[];
}

export interface PsdMeta {
  width: number;
  height: number;
  channels: number;
  depth: number;
  color_mode: string;
  layer_count: number;
  layer_names: string[];
  preview_source: string;
  has_preview: boolean;
}

export interface AudioMeta {
  format: string;
  duration_secs?: number | null;
  sample_rate?: number | null;
  channels?: number | null;
}

export interface SpineMeta {
  role: string;
  atlas_pages: string[];
  region_count?: number;
  spine_version?: string | null;
  bone_count?: number;
  slot_count?: number;
  skin_names?: string[];
  animation_names?: string[];
}

export interface AssetMeta {
  image?: ImageMeta;
  psd?: PsdMeta;
  audio?: AudioMeta;
  spine?: SpineMeta;
}

export interface LintWarning {
  code: string;
  severity: LintSeverity;
  message: string;
}

export interface RevisionEntry {
  revision_id: string;
  rel_path: string;
  sha256: string;
  size: number;
  source_mtime_ms: number;
  storage_state: StorageState;
  asset_kind: AssetKind;
  mime_type: string;
  meta: AssetMeta;
  lint_warnings: LintWarning[];
  thumb_key: string | null;
  preview_key?: string | null;
  review_status?: ReviewStatus | null;
  human_note?: string;
  consumer_note?: string;
  last_consumer_note?: string | null;
  agent_review?: AgentReviewRecord | null;
  tags?: string[];
  ignored_by_rule?: boolean;
}

export interface ProjectTagCount {
  tag: string;
  count: number;
}

export interface AssetHistoryPoint {
  revision_id: string;
  seq_no: number;
  revision_note: string;
  revision_created_at: number;
  prev_revision_id?: string | null;
  prev_seq_no?: number | null;
  change_type: ChangeType;
  sha256?: string | null;
  size?: number | null;
  storage_state?: StorageState | null;
  width?: number | null;
  height?: number | null;
  thumb_key?: string | null;
  preview_key?: string | null;
}

export interface DiffItem {
  rel_path: string;
  old_path?: string;
  change_type: ChangeType;
  content_fingerprint: string;
  old_sha256?: string;
  new_sha256?: string;
  old_size?: number;
  new_size?: number;
  old_storage_state?: StorageState;
  new_storage_state?: StorageState;
  asset_kind: AssetKind;
  mime_type: string;
  old_meta?: AssetMeta;
  new_meta?: AssetMeta;
  old_thumb_key?: string;
  new_thumb_key?: string;
  old_preview_key?: string;
  new_preview_key?: string;
  dimension_changed: boolean;
  lint_warnings: LintWarning[];
  review_status: ReviewStatus;
  human_note: string;
  consumer_note: string;
  last_consumer_note?: string;
  updated_by?: string;
  updated_at?: number;
  agent_review?: AgentReviewRecord;
  annotations?: AssetAnnotation[];
}

export interface DiffStats {
  total: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  dimension_changed: number;
  with_lint_warnings: number;
  metadata_only: number;
  review_progress: ReviewProgress;
}

export interface DiffResult {
  project_id: string;
  project_name: string;
  from_revision: RevisionRef | null;
  to_revision: RevisionRef;
  stats: DiffStats;
  items: DiffItem[];
}

export interface ScanProgressEvent {
  phase: "walking" | "settling" | "hashing" | "storing" | "committing" | string;
  current: number;
  total: number;
  current_path: string;
}

export interface ScanPreviewItem {
  rel_path: string;
  old_path?: string;
  change_type: ChangeType;
  storage_state: StorageState;
  size: number;
  old_size?: number;
}

export interface ScanPreviewResult {
  project_id: string;
  source_path: string;
  scanned_files: number;
  skipped_unstable: number;
  skipped_ignored: number;
  duration_ms: number;
  has_changes: boolean;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  metadata_only: number;
  estimated_ingest_bytes: number;
  items: ScanPreviewItem[];
}

export interface PixelDiffSummary {
  width: number;
  height: number;
  old_width: number;
  old_height: number;
  changed_pixels: number;
  total_pixels: number;
  changed_pct: number;
  png_base64: string;
}

export interface StorageStats {
  vault_root: string;
  total_projects: number;
  total_revisions: number;
  total_unique_blobs: number;
  total_entry_references: number;
  actual_disk_bytes: number;
  logical_bytes: number;
  saved_bytes: number;
  thumbs_bytes: number;
}

export interface AuditLogEntry {
  id: number;
  project_id: string;
  rel_path: string;
  content_fingerprint: string;
  from_status: string | null;
  to_status: string;
  note: string;
  actor: string;
  created_at: number;
}

export interface ExportedFile {
  rel_path: string;
  output_path: string;
  sha256: string;
  size: number;
}

export interface ExportResult {
  output_dir: string;
  exported: ExportedFile[];
  skipped_metadata_only: string[];
  missing: string[];
}

export interface SourceCheckResult {
  accessible: boolean;
  is_dir: boolean;
  normalized_path: string;
  sample_entries: number;
  error: string | null;
}

export interface ReviewUpdateRequest {
  project_id: string;
  rel_path: string;
  content_fingerprint: string;
  status?: ReviewStatus | null;
  human_note?: string | null;
  consumer_note?: string | null;
  actor: string;
}

export interface ReviewStateRecord {
  project_id: string;
  rel_path: string;
  content_fingerprint: string;
  status: ReviewStatus;
  human_note: string;
  consumer_note: string;
  updated_by: string;
  updated_at: number;
}

export interface CliInfo {
  cli_path: string;
  cli_exists: boolean;
  vault_root: string | null;
}

export interface PsdRefreshResult {
  total: number;
  upgraded: number;
  failed: number;
}

export interface NasChangeNotice {
  project_id: string;
  project_name: string;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  total: number;
}

export interface AutoIngestNotice {
  project_id: string;
  project_name: string;
  seq_no: number;
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
}

export interface GcReport {
  dry_run: boolean;
  removed_db_blobs: number;
  removed_object_files: number;
  removed_thumb_files: number;
  removed_preview_files: number;
  removed_tmp_files: number;
  freed_bytes: number;
}

export interface VaultVerifyReport {
  checked_blobs: number;
  missing_files: string[];
  size_mismatches: string[];
  hash_mismatches: string[];
  ok: boolean;
}

export interface DuplicateAssetItem {
  rel_path: string;
  sha256: string;
  size: number;
  width?: number;
  height?: number;
  thumb_key?: string;
}

export interface ExactDuplicateGroup {
  sha256: string;
  file_size: number;
  wasted_bytes: number;
  items: DuplicateAssetItem[];
}

export interface SimilarAssetGroup {
  anchor_dhash: string;
  max_distance: number;
  similarity_pct: number;
  items: DuplicateAssetItem[];
}

export interface DirectoryBudgetItem {
  dir_path: string;
  file_count: number;
  image_count: number;
  disk_bytes: number;
  delta_disk_bytes: number;
  vram_rgba32_bytes: number;
  vram_astc_4x4_bytes: number;
  vram_astc_6x6_bytes: number;
}

export interface RevisionTrendPoint {
  seq_no: number;
  created_at: number;
  total_files: number;
  total_bytes: number;
  note: string;
}

export interface GovernanceReport {
  project_id: string;
  revision_seq: number;
  compare_seq?: number;
  total_files: number;
  total_images: number;
  indexed_visual_images: number;
  unindexed_visual_images: number;
  total_disk_bytes: number;
  total_vram_rgba32_bytes: number;
  total_vram_astc_4x4_bytes: number;
  total_vram_astc_6x6_bytes: number;
  exact_duplicate_groups: ExactDuplicateGroup[];
  exact_duplicate_wasted_bytes: number;
  similar_groups: SimilarAssetGroup[];
  directory_budgets: DirectoryBudgetItem[];
  revision_trend: RevisionTrendPoint[];
}

export interface VisualFeatureBackfillResult {
  total_candidates: number;
  updated: number;
  skipped: number;
  failed: number;
}
