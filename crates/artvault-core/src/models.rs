use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanTriggerMode {
    Manual,
    WatchNotify,
    AutoIngest,
}

impl Default for ScanTriggerMode {
    fn default() -> Self {
        Self::Manual
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DetectMode {
    Fast,
    Strict,
}

impl Default for DetectMode {
    fn default() -> Self {
        Self::Fast
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LargeFilePolicy {
    MetadataOnly,
    Ignore,
    StoreFull,
}

impl Default for LargeFilePolicy {
    fn default() -> Self {
        Self::MetadataOnly
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LintRulesConfig {
    pub check_dimension_change: bool,
    pub check_even_dimensions: bool,
    pub check_multiple_of_4: bool,
    pub skip_lint_globs: Vec<String>,
    pub align_exempt_globs: Vec<String>,
    pub check_max_resolution: bool,
    pub max_resolution_px: u32,
    pub check_max_file_size: bool,
    pub max_file_size_kb: u64,
    pub check_filename_chars: bool,
    pub warn_non_ascii_filename: bool,
    pub check_transparent_margin: bool,
    pub transparent_margin_threshold_pct: f32,
}

impl Default for LintRulesConfig {
    fn default() -> Self {
        Self {
            check_dimension_change: true,
            check_even_dimensions: true,
            check_multiple_of_4: true,
            skip_lint_globs: Vec::new(),
            align_exempt_globs: Vec::new(),
            check_max_resolution: true,
            max_resolution_px: 2048,
            check_max_file_size: true,
            max_file_size_kb: 1024,
            check_filename_chars: true,
            warn_non_ascii_filename: false,
            check_transparent_margin: false,
            transparent_margin_threshold_pct: 35.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SyncPathMapping {
    /// NAS relative folder prefix (e.g. "UI/Icon" or "" as root catch-all)
    pub source_prefix: String,
    /// Target engine project relative folder (e.g. "Assets/Art/UI/Icon")
    pub target_dir: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl Default for SyncPathMapping {
    fn default() -> Self {
        Self {
            source_prefix: String::new(),
            target_dir: String::new(),
            enabled: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ExportProcessOptions {
    /// Trim outer transparent padding (alpha <= 2) on exported PNGs without mutating CAS blobs
    pub trim_transparent: bool,
    /// Center-pad exported PNGs with transparent pixels to nearest multiple of 4
    pub pad_align_4: bool,
    /// Losslessly update `spriteBorder` in existing Unity `.meta` files if 9-slice note exists
    pub write_unity_meta_border: bool,
    /// Copy overwritten target files into `<vault_root>/sync_backups/` before replacing
    pub backup_before_overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct WebhookConfig {
    pub enabled: bool,
    /// "feishu" | "wecom" | "dingtalk" | "generic"
    pub provider: String,
    pub url: String,
    pub notify_on_nas_change: bool,
    pub notify_on_auto_ingest: bool,
}

impl Default for WebhookConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "feishu".to_string(),
            url: String::new(),
            notify_on_nas_change: true,
            notify_on_auto_ingest: true,
        }
    }
}

/// Shareable, sanitized team project rule profile (`.artvault-profile.json`).
/// Deliberately omits machine-specific absolute paths (`source_path`, `target_project_root`) and Webhook secrets.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectProfileBundle {
    pub schema_version: u32,
    pub exported_at: i64,
    pub source_project_name: String,
    pub include_globs: Vec<String>,
    pub ignore_globs: Vec<String>,
    pub large_file_threshold_mb: u64,
    pub large_file_policy: LargeFilePolicy,
    pub large_file_extensions: Vec<String>,
    pub large_ext_policy: LargeFilePolicy,
    pub lint_rules: LintRulesConfig,
    #[serde(default)]
    pub review_standard: ReviewStandardConfig,
    pub ai_custom_prompt: String,
    pub ai_shared_asset_globs: Vec<String>,
    pub sync_mappings: Vec<SyncPathMapping>,
    pub default_export_options: ExportProcessOptions,
}

impl Default for ProjectProfileBundle {
    fn default() -> Self {
        let def = ProjectConfig::default();
        Self {
            schema_version: 1,
            exported_at: 0,
            source_project_name: String::new(),
            include_globs: def.include_globs,
            ignore_globs: def.ignore_globs,
            large_file_threshold_mb: def.large_file_threshold_mb,
            large_file_policy: def.large_file_policy,
            large_file_extensions: def.large_file_extensions,
            large_ext_policy: def.large_ext_policy,
            lint_rules: def.lint_rules,
            review_standard: def.review_standard,
            ai_custom_prompt: def.ai_custom_prompt,
            ai_shared_asset_globs: def.ai_shared_asset_globs,
            sync_mappings: def.sync_mappings,
            default_export_options: def.default_export_options,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectOverviewItem {
    pub project_id: String,
    pub project_name: String,
    pub source_path: String,
    pub scan_trigger_mode: ScanTriggerMode,
    pub revision_count: usize,
    pub baseline_seq: Option<i64>,
    pub latest_seq: Option<i64>,
    pub latest_created_at: Option<i64>,
    pub latest_total_files: usize,
    pub latest_total_bytes: u64,
    pub latest_lint_warnings: usize,
    pub review_progress: ReviewProgress,
    pub webhook_enabled: bool,
    pub has_sync_target: bool,
}

fn default_linked_role() -> String {
    "client_code".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LinkedProjectConfig {
    /// Human-readable project label (e.g. "Daifugo-Client").
    pub name: String,
    /// Local directory path (e.g. "D:\\_work\\projects\\Daifugo-Client").
    pub path: String,
    /// Role hint: "client_code" | "engine_host" | "docs" | "other".
    #[serde(default = "default_linked_role")]
    pub role: String,
    /// Optional note explaining what the AI reviewer can verify inside this project.
    pub note: String,
    /// Whether this linked project is exposed read-only to AI Agent reviews.
    #[serde(default = "default_true")]
    pub ai_readonly: bool,
}

impl Default for LinkedProjectConfig {
    fn default() -> Self {
        Self {
            name: String::new(),
            path: String::new(),
            role: default_linked_role(),
            note: String::new(),
            ai_readonly: true,
        }
    }
}

fn default_transparent_waste_pct() -> f32 {
    45.0
}

fn default_parallel_submodule_workers() -> usize {
    2
}

/// Structured art-slice acceptance standard: explicitly specifies P0 blockers, P1 improvements,
/// Project-level structured UI art review standard: defines P0/P1 delivery checks
/// (completeness, slice-vs-reference discrepancies, naming typos) and out-of-scope
/// noise suppression so teams get a crisp, engineering-ready acceptance list.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ReviewStandardConfig {
    /// P0: Missing slices present in mockup/annotation sheets but absent from dir + shared + host
    /// (including discrepancies between mockup and annotation sheet asset coverage).
    #[serde(default = "default_true")]
    pub check_missing_slices: bool,
    /// P0: Wrong/broken slices (mismatch with mockup/annotation, empty/corrupted PNG, clipped subject
    /// or unsplit composite). Does NOT flag artistic alpha/transparency, `temporary` filenames,
    /// or baked text/content that matches the mockup as designed.
    #[serde(default = "default_true")]
    pub check_wrong_or_broken_slices: bool,
    /// P1 (off by default): 0px edge touching on icons/buttons/elements.
    #[serde(default)]
    pub check_edge_clipping_0px: bool,
    /// P1: Filename spelling typos, host naming conflicts, or inverted open/close semantics.
    #[serde(default = "default_true")]
    pub check_naming_typos: bool,
    /// P1 (off by default): Excessive transparent padding waste (>= transparent_waste_threshold_pct%).
    #[serde(default)]
    pub check_excessive_transparency: bool,
    #[serde(default = "default_transparent_waste_pct")]
    pub transparent_waste_threshold_pct: f32,
    /// P1 (off by default): 9-slice friendliness for stretchable panels/bars/buttons.
    #[serde(default)]
    pub check_nine_slice_friendly: bool,
    /// P1: Flag conflict when annotation sheet gives programmatic font specs AND a baked text PNG
    /// (or when annotation and mockup disagree on text-slice vs code-font handling).
    #[serde(default = "default_true")]
    pub check_font_spec_baked_text_conflict: bool,

    // Explicit Ignore / Noise-Suppression Rules
    /// Ignore UI interaction logic, button visibility, and tab highlight states (controlled by code).
    #[serde(default = "default_true")]
    pub ignore_ui_logic_and_button_states: bool,
    /// Ignore export/layout quirks on mockup/annotation sheets themselves (e.g. annotation layer left visible),
    /// while still flagging real resource-coverage discrepancies between mockup and annotation sheets.
    #[serde(default = "default_true")]
    pub ignore_reference_sheet_defects: bool,
    /// Ignore general i18n baked text unless font-spec conflict above is triggered.
    #[serde(default = "default_true")]
    pub ignore_i18n_baked_text: bool,
    /// Ignore design-doc copy/field/numeric disagreements (never mix into artist fix list).
    #[serde(default = "default_true")]
    pub ignore_design_spec_copy_diffs: bool,
    /// Ignore effects easily handled in code/Shader (solid divider lines, tint/greyscale, button scale).
    #[serde(default = "default_true")]
    pub ignore_code_solvable_effects: bool,

    /// Optional custom root folder for exported review report bundles (`""` => `<vault_root>/review_reports`).
    #[serde(default)]
    pub report_output_dir: String,
    /// Automatically export standardized output directory (`report.html`, `report.md`, `report.json`, `annotated/`) after review.
    #[serde(default = "default_true")]
    pub auto_export_bundle: bool,
    /// Number of concurrent submodule workspace workers for multi-subfolder directory reviews (1..=4).
    #[serde(default = "default_parallel_submodule_workers")]
    pub parallel_submodule_workers: usize,
    /// Extra project-specific rules or exceptions appended to the standard rubric.
    #[serde(default)]
    pub custom_ignore_notes: String,
}

impl Default for ReviewStandardConfig {
    fn default() -> Self {
        Self {
            check_missing_slices: true,
            check_wrong_or_broken_slices: true,
            check_edge_clipping_0px: false,
            check_naming_typos: true,
            check_excessive_transparency: false,
            transparent_waste_threshold_pct: default_transparent_waste_pct(),
            check_nine_slice_friendly: false,
            check_font_spec_baked_text_conflict: true,
            ignore_ui_logic_and_button_states: true,
            ignore_reference_sheet_defects: true,
            ignore_i18n_baked_text: true,
            ignore_design_spec_copy_diffs: true,
            ignore_code_solvable_effects: true,
            report_output_dir: String::new(),
            auto_export_bundle: true,
            parallel_submodule_workers: default_parallel_submodule_workers(),
            custom_ignore_notes: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectConfig {
    pub scan_trigger_mode: ScanTriggerMode,
    pub poll_interval_minutes: u32,
    pub detect_mode: DetectMode,
    pub stability_window_secs: u64,
    pub include_globs: Vec<String>,
    pub ignore_globs: Vec<String>,
    pub large_file_threshold_mb: u64,
    pub large_file_policy: LargeFilePolicy,
    pub large_file_extensions: Vec<String>,
    pub large_ext_policy: LargeFilePolicy,
    pub lint_rules: LintRulesConfig,
    /// Structured art-slice review standard (P0/P1 checklist, ignore list, export & concurrency settings).
    #[serde(default)]
    pub review_standard: ReviewStandardConfig,
    /// Optional project-specific AI review guidelines appended to global `custom_prompt`.
    #[serde(default)]
    pub ai_custom_prompt: String,
    /// Optional project-specific shared asset globs overriding global `shared_asset_globs` when non-empty.
    #[serde(default)]
    pub ai_shared_asset_globs: Vec<String>,
    /// Optional local Unity / Unreal / Cocos project root directory for one-click sync.
    #[serde(default)]
    pub target_project_root: String,
    /// Linked external local projects (e.g. UPM client code repos, engine hosts, design docs)
    /// exposed as read-only reference context during AI Agent reviews.
    #[serde(default)]
    pub linked_projects: Vec<LinkedProjectConfig>,
    /// Ordered directory prefix mappings from NAS relative path to target engine directory.
    #[serde(default)]
    pub sync_mappings: Vec<SyncPathMapping>,
    /// Default preprocessing flags used by export & sync pipelines.
    #[serde(default)]
    pub default_export_options: ExportProcessOptions,
    /// Strictly opt-in team chat webhook configuration (Feishu / WeCom / DingTalk / Generic).
    #[serde(default)]
    pub webhook: WebhookConfig,
}

impl Default for ProjectConfig {
    fn default() -> Self {
        Self {
            scan_trigger_mode: ScanTriggerMode::Manual,
            poll_interval_minutes: 15,
            detect_mode: DetectMode::Fast,
            stability_window_secs: 5,
            include_globs: Vec::new(),
            ignore_globs: vec![
                "**/Thumbs.db".to_string(),
                "**/.DS_Store".to_string(),
                "**/desktop.ini".to_string(),
                "**/~$*".to_string(),
                "**/*.tmp".to_string(),
                "**/*.bak".to_string(),
                "**/.git/**".to_string(),
            ],
            large_file_threshold_mb: 50,
            large_file_policy: LargeFilePolicy::MetadataOnly,
            large_file_extensions: vec![
                ".psd".to_string(),
                ".psb".to_string(),
                ".ai".to_string(),
                ".mp4".to_string(),
                ".mov".to_string(),
                ".zip".to_string(),
                ".rar".to_string(),
                ".7z".to_string(),
            ],
            large_ext_policy: LargeFilePolicy::MetadataOnly,
            lint_rules: LintRulesConfig::default(),
            review_standard: ReviewStandardConfig::default(),
            ai_custom_prompt: String::new(),
            ai_shared_asset_globs: Vec::new(),
            target_project_root: String::new(),
            linked_projects: Vec::new(),
            sync_mappings: Vec::new(),
            default_export_options: ExportProcessOptions {
                trim_transparent: false,
                pad_align_4: false,
                write_unity_meta_border: true,
                backup_before_overwrite: true,
            },
            webhook: WebhookConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentToolKind {
    Omp,
    Codex,
    Claude,
    Pi,
    Agy,
}

impl AgentToolKind {
    pub fn all() -> &'static [AgentToolKind] {
        &[
            AgentToolKind::Omp,
            AgentToolKind::Codex,
            AgentToolKind::Claude,
            AgentToolKind::Pi,
            AgentToolKind::Agy,
        ]
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Omp => "omp",
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Pi => "pi",
            Self::Agy => "agy",
        }
    }

    pub fn display_name(&self) -> &'static str {
        match self {
            Self::Omp => "OMP",
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
            Self::Pi => "Pi",
            Self::Agy => "Antigravity (agy)",
        }
    }

    pub fn default_bin(&self) -> &'static str {
        match self {
            Self::Omp => "omp",
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Pi => "pi",
            Self::Agy => "agy",
        }
    }
}

impl Default for AgentToolKind {
    fn default() -> Self {
        Self::Agy
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentApplyMode {
    SuggestOnly,
    AutoApproveSafe,
    AutoApplyAll,
}

impl Default for AgentApplyMode {
    fn default() -> Self {
        Self::SuggestOnly
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentProfileConfig {
    pub executable_path: String,
    pub model: String,
    /// Optional reasoning/thinking effort override (`""` = follow tool/model default;
    /// e.g. `"none"`, `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`, `"ultra"`).
    pub reasoning_effort: String,
    pub extra_args: String,
}

pub const DEFAULT_BASE_REVIEW_PROMPT: &str = "你是面向程序 UI 接入的资源验收助手。请审核下面这次从 NAS 美术目录拉取的资源变更，核心核对【所需切图有没有给齐、切图与效果图/标注图是否存在差异、文件名英文拼写或命名冲突有无问题】。\n\n核心原则：美术效果图怎么设计，我们就怎么用——不评判美观与设计效果（如半透明/羽化/造型不对称）、不排斥文件名含 temporary 的正式交付切图、不审效果图固有内容/错字本身对错、不关注交互逻辑也不纠结 open/close、on/off 等按钮/箭头的动作或状态命名语义。\n\n判定准则：\n- approve + low：所需切图齐全、与效果图/标注图一致、无空图/错图，可安全放行给 Unity 同步流程。\n- needs_review + medium/high：存在漏切、切图与效果图/标注图明显不符/导错/导坏、或存在文件名拼写笔误/命名冲突需人工确认。\n- ignore + low：仅作核验依据、无需进入 UI 工程的效果图/标注图/设计说明图。";

fn default_base_review_prompt() -> String {
    DEFAULT_BASE_REVIEW_PROMPT.to_string()
}

fn default_batch_chunk_size() -> usize {
    30
}

fn default_shared_asset_globs() -> Vec<String> {
    vec![
        "**/General/**".to_string(),
        "**/Common/**".to_string(),
        "**/Shared/**".to_string(),
        "**/Public/**".to_string(),
        "**/公共/**".to_string(),
        "**/通用/**".to_string(),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum OcrModelVariant {
    #[default]
    Mobile,
    Server,
}

impl OcrModelVariant {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mobile => "mobile",
            Self::Server => "server",
        }
    }

    pub fn engine_key(&self) -> &'static str {
        match self {
            Self::Mobile => "pp-ocrv5-mobile",
            Self::Server => "pp-ocrv5-server",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "mobile" | "fast" | "lite" => Some(Self::Mobile),
            "server" | "accurate" | "high" => Some(Self::Server),
            _ => None,
        }
    }
}

fn default_true_ocr() -> bool {
    true
}

fn default_ocr_tile_trigger_px() -> u32 {
    1800
}

fn default_ocr_tile_size_px() -> u32 {
    1280
}

fn default_ocr_tile_overlap_px() -> u32 {
    200
}

fn default_ocr_min_confidence() -> f32 {
    0.60
}

fn default_ocr_max_lines_in_prompt() -> usize {
    200
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct OcrConfig {
    /// Automatically extract text from reference/annotation sheets during Agent reviews when models are installed.
    #[serde(default = "default_true_ocr")]
    pub enabled: bool,
    /// PP-OCRv5 model size: `mobile` (~21 MB, fast CPU) or `server` (~165 MB, highest accuracy).
    #[serde(default)]
    pub variant: OcrModelVariant,
    /// Optional custom directory storing PP-OCRv5 ONNX weights & dict (`""` = `<config_dir>/models/pp-ocrv5`).
    pub models_dir: String,
    /// Enable sliding-window tiling for tall/large UI annotation sheets so small 10-14px text stays sharp.
    #[serde(default = "default_true_ocr")]
    pub enable_tiling: bool,
    /// Trigger tiling when `max(width, height) > tile_trigger_px`.
    #[serde(default = "default_ocr_tile_trigger_px")]
    pub tile_trigger_px: u32,
    /// Tile window side length in pixels.
    #[serde(default = "default_ocr_tile_size_px")]
    pub tile_size_px: u32,
    /// Overlap between adjacent tiles in pixels (prevents splitting text lines at tile borders).
    #[serde(default = "default_ocr_tile_overlap_px")]
    pub tile_overlap_px: u32,
    /// Minimum recognition confidence (0.0 - 1.0) to keep a text line.
    #[serde(default = "default_ocr_min_confidence")]
    pub min_confidence: f32,
    /// Cap lines injected per reference sheet in Agent prompts.
    #[serde(default = "default_ocr_max_lines_in_prompt")]
    pub max_lines_in_prompt: usize,
    /// Only auto-OCR reference/annotation/mockup sheets during reviews (instead of every tiny slice).
    #[serde(default = "default_true_ocr")]
    pub only_reference_images: bool,
}

impl Default for OcrConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            variant: OcrModelVariant::Mobile,
            models_dir: String::new(),
            enable_tiling: true,
            tile_trigger_px: default_ocr_tile_trigger_px(),
            tile_size_px: default_ocr_tile_size_px(),
            tile_overlap_px: default_ocr_tile_overlap_px(),
            min_confidence: default_ocr_min_confidence(),
            max_lines_in_prompt: default_ocr_max_lines_in_prompt(),
            only_reference_images: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrTextLine {
    pub text: String,
    pub confidence: f32,
    /// Normalized [0..1] bounding box in the full original image.
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// Pixel coordinates `[x1, y1, x2, y2]` in the full original image.
    pub px_box: [u32; 4],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrImageResult {
    pub sha256: String,
    pub engine_key: String,
    pub image_width: u32,
    pub image_height: u32,
    pub tiled: bool,
    pub lines: Vec<OcrTextLine>,
    pub duration_ms: u64,
    #[serde(default)]
    pub from_cache: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrModelFileStatus {
    pub name: String,
    pub role: String,
    pub path: String,
    pub exists: bool,
    pub size_bytes: u64,
    pub expected_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrStatus {
    pub enabled: bool,
    pub variant: OcrModelVariant,
    pub engine_key: String,
    pub models_dir: String,
    pub ready: bool,
    pub files: Vec<OcrModelFileStatus>,
    pub missing_files: Vec<String>,
    pub cached_images: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentReviewConfig {
    pub enabled: bool,
    pub active_tool: AgentToolKind,
    pub apply_mode: AgentApplyMode,
    pub attach_images: bool,
    pub timeout_secs: u64,
    /// Max items per unified batch review: `0` = never split (entire selection in one batch),
    /// `1` = strict single-item review, `>1` = unified batch unless exceeding this cap.
    #[serde(default = "default_batch_chunk_size")]
    pub batch_chunk_size: usize,
    #[serde(default = "default_shared_asset_globs")]
    pub shared_asset_globs: Vec<String>,
    #[serde(default = "default_base_review_prompt")]
    pub base_prompt: String,
    pub custom_prompt: String,
    pub profiles: std::collections::HashMap<String, AgentProfileConfig>,
    #[serde(default)]
    pub ocr: OcrConfig,
}

impl Default for AgentReviewConfig {
    fn default() -> Self {
        let mut profiles = std::collections::HashMap::new();
        for kind in AgentToolKind::all() {
            profiles.insert(kind.as_str().to_string(), AgentProfileConfig::default());
        }
        Self {
            enabled: true,
            active_tool: AgentToolKind::Agy,
            apply_mode: AgentApplyMode::SuggestOnly,
            attach_images: true,
            timeout_secs: 120,
            batch_chunk_size: default_batch_chunk_size(),
            shared_asset_globs: default_shared_asset_globs(),
            base_prompt: default_base_review_prompt(),
            custom_prompt: String::new(),
            profiles,
            ocr: OcrConfig::default(),
        }
    }
}

impl AgentReviewConfig {
    /// Merge project-level AI review overrides on top of global settings.
    pub fn merged_with_project(&self, project_cfg: &ProjectConfig) -> Self {
        let mut merged = self.clone();
        let proj_prompt = project_cfg.ai_custom_prompt.trim();
        if !proj_prompt.is_empty() {
            if merged.custom_prompt.trim().is_empty() {
                merged.custom_prompt = proj_prompt.to_string();
            } else {
                merged.custom_prompt = format!(
                    "{}\n\n【当前项目专属规范】\n{}",
                    merged.custom_prompt.trim(),
                    proj_prompt
                );
            }
        }
        if !project_cfg.ai_shared_asset_globs.is_empty() {
            merged.shared_asset_globs = project_cfg.ai_shared_asset_globs.clone();
        }
        merged
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentToolStatus {
    pub tool: AgentToolKind,
    pub display_name: String,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub version_hint: Option<String>,
    pub supports_model_list: bool,
    pub suggested_models: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentModelOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_level: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentVerdict {
    Approve,
    NeedsReview,
    Ignore,
}

impl AgentVerdict {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::NeedsReview => "needs_review",
            Self::Ignore => "ignore",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "approve" | "approved" | "pass" | "ok" => Self::Approve,
            "ignore" | "ignored" | "skip" => Self::Ignore,
            _ => Self::NeedsReview,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRiskLevel {
    Low,
    Medium,
    High,
}

impl AgentRiskLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "low" => Self::Low,
            "high" => Self::High,
            _ => Self::Medium,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentReviewRecord {
    pub id: i64,
    pub project_id: String,
    pub rel_path: String,
    pub content_fingerprint: String,
    pub tool: String,
    pub model: String,
    pub verdict: AgentVerdict,
    pub risk: AgentRiskLevel,
    pub summary: String,
    pub findings: Vec<String>,
    pub suggested_note: String,
    pub raw_output: String,
    #[serde(default)]
    pub has_raw_output: bool,
    pub applied_status: Option<ReviewStatus>,
    pub duration_ms: u64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewIssueSeverity {
    P0,
    P1,
}

impl Default for ReviewIssueSeverity {
    fn default() -> Self {
        Self::P1
    }
}

impl ReviewIssueSeverity {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::P0 => "p0",
            Self::P1 => "p1",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "p0" | "blocker" | "critical" | "high" | "error" => Self::P0,
            _ => Self::P1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewIssueCategory {
    MissingSlice,
    WrongSlice,
    #[serde(rename = "edge_clipping_0px")]
    EdgeClipping0px,
    NamingTypo,
    TransparentWaste,
    NineSlice,
    TextSpecConflict,
    Other,
}

impl Default for ReviewIssueCategory {
    fn default() -> Self {
        Self::Other
    }
}

impl ReviewIssueCategory {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::MissingSlice => "missing_slice",
            Self::WrongSlice => "wrong_slice",
            Self::EdgeClipping0px => "edge_clipping_0px",
            Self::NamingTypo => "naming_typo",
            Self::TransparentWaste => "transparent_waste",
            Self::NineSlice => "nine_slice",
            Self::TextSpecConflict => "text_spec_conflict",
            Self::Other => "other",
        }
    }

    pub fn label_zh(&self) -> &'static str {
        match self {
            Self::MissingSlice => "没切图 / 漏切",
            Self::WrongSlice => "切图不对 / 破损",
            Self::EdgeClipping0px => "0px 贴边",
            Self::NamingTypo => "命名拼写 / 冲突",
            Self::TransparentWaste => "透明留白过大",
            Self::NineSlice => "九宫格不友好",
            Self::TextSpecConflict => "程序字与文字切图冲突",
            Self::Other => "其他切图问题",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "missing_slice" | "missing" | "missing_asset" | "leak" => Self::MissingSlice,
            "wrong_slice" | "broken_slice" | "wrong" | "placeholder" | "alpha_leak" | "broken" => {
                Self::WrongSlice
            }
            "edge_clipping_0px" | "edge_0px" | "0px" | "edge_clip" => Self::EdgeClipping0px,
            "naming_typo" | "typo" | "naming" | "naming_conflict" => Self::NamingTypo,
            "transparent_waste" | "transparent_margin" | "padding_waste" => Self::TransparentWaste,
            "nine_slice" | "9slice" | "9_slice" => Self::NineSlice,
            "text_spec_conflict" | "font_spec_conflict" | "baked_text_conflict" => {
                Self::TextSpecConflict
            }
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct NormalizedBBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub label: String,
}

impl Default for NormalizedBBox {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            w: 0.0,
            h: 0.0,
            label: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct DirectoryReviewIssue {
    pub id: String,
    pub severity: ReviewIssueSeverity,
    pub category: ReviewIssueCategory,
    pub module_path: String,
    pub target_path: String,
    pub reference_path: String,
    pub title: String,
    pub detail: String,
    pub fix_action: String,
    /// "deterministic" | "ai" | "hybrid" | "manual"
    pub source: String,
    pub target_boxes: Vec<NormalizedBBox>,
    pub reference_boxes: Vec<NormalizedBBox>,
    /// "none" | "edge_0px" | "alpha_leak" | "transparent_waste"
    pub pixel_overlay: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotated_slice_rel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotated_ref_rel: Option<String>,
    #[serde(default = "default_true")]
    pub included: bool,
}

impl Default for DirectoryReviewIssue {
    fn default() -> Self {
        Self {
            id: String::new(),
            severity: ReviewIssueSeverity::P1,
            category: ReviewIssueCategory::Other,
            module_path: String::new(),
            target_path: String::new(),
            reference_path: String::new(),
            title: String::new(),
            detail: String::new(),
            fix_action: String::new(),
            source: "ai".to_string(),
            target_boxes: Vec::new(),
            reference_boxes: Vec::new(),
            pixel_overlay: "none".to_string(),
            annotated_slice_rel: None,
            annotated_ref_rel: None,
            included: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryExportBundleResult {
    pub export_dir: String,
    pub html_path: String,
    pub markdown_path: String,
    pub json_path: String,
    pub p0_count: usize,
    pub p1_count: usize,
    pub annotated_slice_count: usize,
    pub annotated_ref_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReexportDirectoryReviewRequest {
    pub review_id: i64,
    pub issues: Vec<DirectoryReviewIssue>,
    #[serde(default)]
    pub output_dir_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryAgentReviewRecord {
    pub id: i64,
    pub project_id: String,
    pub revision_id: String,
    pub dir_path: String,
    pub include_subdirs: bool,
    pub tool: String,
    pub model: String,
    pub overall_verdict: AgentVerdict,
    pub overall_risk: AgentRiskLevel,
    pub summary: String,
    pub missing_assets: Vec<String>,
    pub consistency_issues: Vec<String>,
    pub recommendations: Vec<String>,
    pub art_feedback: String,
    pub extra_instruction: String,
    pub item_count: usize,
    pub reviewed_count: usize,
    pub skipped_count: usize,
    pub failed_count: usize,
    pub duration_ms: u64,
    pub created_at: i64,
    #[serde(default)]
    pub has_raw_output: bool,
    #[serde(default)]
    pub issues: Vec<DirectoryReviewIssue>,
    #[serde(default)]
    pub export_dir: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DirectoryReviewLog {
    pub raw_output: String,
    pub execution_log: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentStreamEvent {
    pub ts_ms: i64,
    /// "status" | "tool_start" | "tool_done" | "text_delta" | "stderr" | "usage" | "warning"
    pub kind: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_total: Option<usize>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DirectoryReviewMode {
    /// Automatically pick Workspace mode for tool-capable coding agents (Codex/Claude/Agy)
    /// and module-anchored Chunked mode for non-tool CLIs (OMP/Pi).
    #[default]
    Auto,
    /// Mount the real directory tree (plus matched parent reference sheets) as a read-only
    /// workspace and let the coding agent autonomously browse & inspect in one unified session.
    Workspace,
    /// Split slices into module-anchored chunks, attaching every module's own + matched parent
    /// reference images to each chunk.
    Chunked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryReviewRequest {
    pub project_id: String,
    pub revision_selector: String,
    pub dir_path: String,
    #[serde(default = "default_true")]
    pub include_subdirs: bool,
    #[serde(default = "default_true")]
    pub exclude_noise: bool,
    #[serde(default = "default_true")]
    pub skip_already_reviewed: bool,
    #[serde(default)]
    pub extra_instruction: String,
    #[serde(default)]
    pub override_tool: Option<AgentToolKind>,
    #[serde(default)]
    pub override_model: Option<String>,
    /// Execution mode: auto (default), workspace (single-session agent), or chunked.
    #[serde(default)]
    pub review_mode: DirectoryReviewMode,
    /// Optional explicit list of reference/spec/annotation rel_paths (may include parent-dir refs).
    /// When `None`, ArtVault auto-detects reference assets across the directory and its parent.
    #[serde(default)]
    pub reference_paths: Option<Vec<String>>,
    /// When true (default), reference images act strictly as inspection anchors and are excluded
    /// from the slice review queue (no slice-level quota or slice-level warnings on spec sheets).
    #[serde(default = "default_true")]
    pub exclude_references_from_items: bool,
    /// Whether to include configured `linked_projects` (`ai_readonly == true`) as read-only context.
    #[serde(default = "default_true")]
    pub include_linked_projects: bool,
    /// Optional explicit subset of linked project paths for this review run.
    #[serde(default)]
    pub linked_project_paths: Option<Vec<String>>,
    /// Optional per-run override for the review standard (falls back to `project.config.review_standard`).
    #[serde(default)]
    pub review_standard: Option<ReviewStandardConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentTestResult {
    pub ok: bool,
    pub tool: String,
    pub model: String,
    pub duration_ms: u64,
    pub output: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GlobalConfig {
    pub vault_root: Option<String>,
    pub theme: String,
    pub default_canvas_bg: String,
    pub default_project_config: ProjectConfig,
    pub agent_review: AgentReviewConfig,
}

impl Default for GlobalConfig {
    fn default() -> Self {
        Self {
            vault_root: None,
            theme: "dark".to_string(),
            default_canvas_bg: "checker".to_string(),
            default_project_config: ProjectConfig::default(),
            agent_review: AgentReviewConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageState {
    Stored,
    MetadataOnly,
}

impl StorageState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Stored => "stored",
            Self::MetadataOnly => "metadata_only",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "metadata_only" => Self::MetadataOnly,
            _ => Self::Stored,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Image,
    Psd,
    Generic,
    // Reserved for Phase 2+ handlers:
    Spine,
    Sequence,
    Audio,
    Font,
}

impl AssetKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Psd => "psd",
            Self::Generic => "generic",
            Self::Spine => "spine",
            Self::Sequence => "sequence",
            Self::Audio => "audio",
            Self::Font => "font",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "image" => Self::Image,
            "psd" => Self::Psd,
            "spine" => Self::Spine,
            "sequence" => Self::Sequence,
            "audio" => Self::Audio,
            "font" => Self::Font,
            _ => Self::Generic,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageMeta {
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
    pub color_type: String,
    pub format: String,
    pub transparent_margin_pct: Option<f32>,
    #[serde(default)]
    pub has_preview: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dhash: Option<String>,
    #[serde(default)]
    pub dominant_colors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PsdMeta {
    pub width: u32,
    pub height: u32,
    pub channels: u16,
    pub depth: u16,
    pub color_mode: String,
    pub layer_count: usize,
    #[serde(default)]
    pub layer_names: Vec<String>,
    pub preview_source: String,
    pub has_preview: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioMeta {
    pub format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_secs: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpineMeta {
    pub role: String,
    #[serde(default)]
    pub atlas_pages: Vec<String>,
    #[serde(default)]
    pub region_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spine_version: Option<String>,
    #[serde(default)]
    pub bone_count: usize,
    #[serde(default)]
    pub slot_count: usize,
    #[serde(default)]
    pub skin_names: Vec<String>,
    #[serde(default)]
    pub animation_names: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AssetMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub psd: Option<PsdMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<AudioMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spine: Option<SpineMeta>,
}

impl AssetMeta {
    pub fn has_rendered_preview(&self) -> bool {
        self.psd.as_ref().map(|p| p.has_preview).unwrap_or(false)
            || self.image.as_ref().map(|i| i.has_preview).unwrap_or(false)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LintSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LintWarning {
    pub code: String,
    pub severity: LintSeverity,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeType {
    Added,
    Modified,
    Deleted,
    Renamed,
}

impl ChangeType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Modified => "modified",
            Self::Deleted => "deleted",
            Self::Renamed => "renamed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewStatus {
    Pending,
    Approved,
    Rejected,
    Synced,
    Ignored,
}

impl ReviewStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Synced => "synced",
            Self::Ignored => "ignored",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "pending" => Some(Self::Pending),
            "approved" => Some(Self::Approved),
            "rejected" => Some(Self::Rejected),
            "synced" => Some(Self::Synced),
            "ignored" => Some(Self::Ignored),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReviewProgress {
    pub total: usize,
    pub pending: usize,
    pub approved: usize,
    #[serde(default)]
    pub rejected: usize,
    pub synced: usize,
    pub ignored: usize,
}

fn default_pin_kind() -> String {
    "pin".to_string()
}

fn default_human_author() -> String {
    "human".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetAnnotation {
    pub id: i64,
    pub project_id: String,
    pub rel_path: String,
    pub content_fingerprint: String,
    pub seq_no: i64,
    pub kind: String, // "pin" | "rect"
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub comment: String,
    pub resolved: bool,
    pub author: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateAnnotationRequest {
    pub project_id: String,
    pub rel_path: String,
    pub content_fingerprint: String,
    #[serde(default = "default_pin_kind")]
    pub kind: String,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub w: f64,
    #[serde(default)]
    pub h: f64,
    pub comment: String,
    #[serde(default = "default_human_author")]
    pub author: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RevisionStats {
    pub total_files: usize,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub metadata_only: usize,
    pub total_bytes: u64,
    pub ingested_bytes: u64,
    pub lint_warnings: usize,
    pub dimension_changed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub source_path: String,
    pub baseline_revision_id: Option<String>,
    pub baseline_seq: Option<i64>,
    pub latest_revision_id: Option<String>,
    pub latest_seq: Option<i64>,
    pub revision_count: usize,
    pub config: ProjectConfig,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Revision {
    pub id: String,
    pub project_id: String,
    pub seq_no: i64,
    pub trigger_mode: String,
    pub note: String,
    pub tags: Vec<String>,
    pub stats: RevisionStats,
    pub created_at: i64,
    pub is_baseline: bool,
    pub review_progress: ReviewProgress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevisionRef {
    pub id: String,
    pub seq_no: i64,
    pub note: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevisionEntry {
    pub revision_id: String,
    pub rel_path: String,
    pub sha256: String,
    pub size: u64,
    pub source_mtime_ms: i64,
    pub storage_state: StorageState,
    pub asset_kind: AssetKind,
    pub mime_type: String,
    pub meta: AssetMeta,
    pub lint_warnings: Vec<LintWarning>,
    pub thumb_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_status: Option<ReviewStatus>,
    #[serde(default)]
    pub human_note: String,
    #[serde(default)]
    pub consumer_note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_consumer_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_review: Option<AgentReviewRecord>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub ignored_by_rule: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectTagCount {
    pub tag: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetHistoryPoint {
    pub revision_id: String,
    pub seq_no: i64,
    pub revision_note: String,
    pub revision_created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_revision_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_seq_no: Option<i64>,
    pub change_type: ChangeType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_state: Option<StorageState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumb_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffItem {
    pub rel_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub change_type: ChangeType,
    pub content_fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_storage_state: Option<StorageState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_storage_state: Option<StorageState>,
    pub asset_kind: AssetKind,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_meta: Option<AssetMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_meta: Option<AssetMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_thumb_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_thumb_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_preview_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_preview_key: Option<String>,
    pub dimension_changed: bool,
    pub lint_warnings: Vec<LintWarning>,
    pub review_status: ReviewStatus,
    pub human_note: String,
    pub consumer_note: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_consumer_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_review: Option<AgentReviewRecord>,
    #[serde(default)]
    pub annotations: Vec<AssetAnnotation>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DiffStats {
    pub total: usize,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub dimension_changed: usize,
    pub with_lint_warnings: usize,
    pub metadata_only: usize,
    pub review_progress: ReviewProgress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffResult {
    pub project_id: String,
    pub project_name: String,
    pub from_revision: Option<RevisionRef>,
    pub to_revision: RevisionRef,
    pub stats: DiffStats,
    pub items: Vec<DiffItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanProgressEvent {
    pub phase: String,
    pub current: usize,
    pub total: usize,
    pub current_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanPreviewItem {
    pub rel_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub change_type: ChangeType,
    pub storage_state: StorageState,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanPreviewResult {
    pub project_id: String,
    pub source_path: String,
    pub scanned_files: usize,
    pub skipped_unstable: usize,
    pub skipped_ignored: usize,
    pub duration_ms: u64,
    pub has_changes: bool,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub metadata_only: usize,
    pub estimated_ingest_bytes: u64,
    pub items: Vec<ScanPreviewItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PixelDiffSummary {
    pub width: u32,
    pub height: u32,
    pub old_width: u32,
    pub old_height: u32,
    pub changed_pixels: u64,
    pub total_pixels: u64,
    pub changed_pct: f64,
    pub png_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageStats {
    pub vault_root: String,
    pub total_projects: usize,
    pub total_revisions: usize,
    pub total_unique_blobs: usize,
    pub total_entry_references: usize,
    pub actual_disk_bytes: u64,
    pub logical_bytes: u64,
    pub saved_bytes: u64,
    pub thumbs_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditLogEntry {
    pub id: i64,
    pub project_id: String,
    pub rel_path: String,
    pub content_fingerprint: String,
    pub from_status: Option<String>,
    pub to_status: String,
    pub note: String,
    pub actor: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedFile {
    pub rel_path: String,
    pub output_path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportResult {
    pub output_dir: String,
    pub exported: Vec<ExportedFile>,
    pub skipped_metadata_only: Vec<String>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncPreviewItem {
    pub rel_path: String,
    pub target_rel_path: String,
    pub target_abs_path: String,
    pub will_overwrite: bool,
    #[serde(default)]
    pub already_identical: bool,
    #[serde(default)]
    pub meta_border_needs_update: bool,
    pub has_unity_meta: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nine_slice_border: Option<[u32; 4]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncResult {
    pub dry_run: bool,
    pub target_project_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_dir: Option<String>,
    pub synced: Vec<ExportedFile>,
    pub meta_updated: Vec<String>,
    #[serde(default)]
    pub skipped_identical: Vec<String>,
    pub skipped_metadata_only: Vec<String>,
    pub missing: Vec<String>,
    pub previews: Vec<SyncPreviewItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceCheckResult {
    pub accessible: bool,
    pub is_dir: bool,
    pub normalized_path: String,
    pub sample_entries: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewUpdateRequest {
    pub project_id: String,
    pub rel_path: String,
    pub content_fingerprint: String,
    pub status: Option<ReviewStatus>,
    pub human_note: Option<String>,
    pub consumer_note: Option<String>,
    pub actor: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewStateRecord {
    pub project_id: String,
    pub rel_path: String,
    pub content_fingerprint: String,
    pub status: ReviewStatus,
    pub human_note: String,
    pub consumer_note: String,
    pub updated_by: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GcReport {
    pub dry_run: bool,
    pub removed_db_blobs: usize,
    pub removed_object_files: usize,
    pub removed_thumb_files: usize,
    pub removed_preview_files: usize,
    pub removed_tmp_files: usize,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VaultVerifyReport {
    pub checked_blobs: usize,
    pub missing_files: Vec<String>,
    pub size_mismatches: Vec<String>,
    pub hash_mismatches: Vec<String>,
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateAssetItem {
    pub rel_path: String,
    pub sha256: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumb_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExactDuplicateGroup {
    pub sha256: String,
    pub file_size: u64,
    pub wasted_bytes: u64,
    pub items: Vec<DuplicateAssetItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarAssetGroup {
    pub anchor_dhash: String,
    pub max_distance: u32,
    pub similarity_pct: u8,
    pub items: Vec<DuplicateAssetItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryBudgetItem {
    pub dir_path: String,
    pub file_count: usize,
    pub image_count: usize,
    pub disk_bytes: u64,
    pub delta_disk_bytes: i64,
    pub vram_rgba32_bytes: u64,
    pub vram_astc_4x4_bytes: u64,
    pub vram_astc_6x6_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevisionTrendPoint {
    pub seq_no: i64,
    pub created_at: i64,
    pub total_files: usize,
    pub total_bytes: u64,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GovernanceReport {
    pub project_id: String,
    pub revision_seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compare_seq: Option<i64>,
    pub total_files: usize,
    pub total_images: usize,
    pub indexed_visual_images: usize,
    pub unindexed_visual_images: usize,
    pub total_disk_bytes: u64,
    pub total_vram_rgba32_bytes: u64,
    pub total_vram_astc_4x4_bytes: u64,
    pub total_vram_astc_6x6_bytes: u64,
    pub exact_duplicate_groups: Vec<ExactDuplicateGroup>,
    pub exact_duplicate_wasted_bytes: u64,
    pub similar_groups: Vec<SimilarAssetGroup>,
    pub directory_budgets: Vec<DirectoryBudgetItem>,
    pub revision_trend: Vec<RevisionTrendPoint>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VisualFeatureBackfillResult {
    pub total_candidates: usize,
    pub updated: usize,
    pub skipped: usize,
    pub failed: usize,
}
