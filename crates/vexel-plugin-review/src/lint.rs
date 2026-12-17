use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use globset::{Glob, GlobSet, GlobSetBuilder};
use image::GenericImageView;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use vexel_kernel::{AssetEntry, AssetKind};
use vexel_plugin_media::extension_lower;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LintSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LintRules {
    /// Max single file size in KB (0 = disabled).
    #[serde(default = "default_max_file_size_kb")]
    pub max_file_size_kb: u64,
    /// Require even width and height for images.
    #[serde(default = "default_true")]
    pub require_even_dimensions: bool,
    /// Require width and height to be multiples of 4 (ETC2/ASTC/DXT friendly).
    #[serde(default)]
    pub require_multiple_of_4: bool,
    /// Max single edge resolution in pixels (0 = disabled).
    #[serde(default = "default_max_resolution")]
    pub max_resolution: u32,
    /// Max transparent border area ratio in % (0 = disabled, e.g. 35 = warn if >35% wasted alpha margin).
    #[serde(default = "default_max_transparent_margin_pct")]
    pub max_transparent_margin_pct: u32,
    /// Forbid non-ASCII characters (such as CJK) in filenames/paths.
    #[serde(default = "default_true")]
    pub forbid_non_ascii_filename: bool,
    /// Forbid spaces and unsafe punctuation in paths.
    #[serde(default = "default_true")]
    pub forbid_spaces_or_special_chars: bool,
    /// Globs completely skipped from lint checks.
    #[serde(default)]
    pub skip_lint_globs: Vec<String>,
    /// Globs exempt from even/4px dimension alignment checks (e.g. UI slices or 9-slice buttons).
    #[serde(default)]
    pub align_exempt_globs: Vec<String>,
}

fn default_max_file_size_kb() -> u64 {
    2048
}
fn default_max_resolution() -> u32 {
    2048
}
fn default_max_transparent_margin_pct() -> u32 {
    40
}
fn default_true() -> bool {
    true
}

impl Default for LintRules {
    fn default() -> Self {
        Self {
            max_file_size_kb: default_max_file_size_kb(),
            require_even_dimensions: true,
            require_multiple_of_4: false,
            max_resolution: default_max_resolution(),
            max_transparent_margin_pct: default_max_transparent_margin_pct(),
            forbid_non_ascii_filename: true,
            forbid_spaces_or_special_chars: true,
            skip_lint_globs: Vec::new(),
            align_exempt_globs: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LintIssue {
    pub rel_path: String,
    pub rule_code: String,
    pub severity: LintSeverity,
    pub message: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatBucket {
    pub ext: String,
    pub count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeavyAssetItem {
    pub rel_path: String,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub content_hash: String,
    pub size_bytes: u64,
    pub wasted_bytes: u64,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetGovernanceSummary {
    pub total_files: usize,
    pub total_bytes: u64,
    pub checked_files: usize,
    pub skipped_files: usize,
    pub error_count: usize,
    pub warning_count: usize,
    pub info_count: usize,
    pub health_score: u32,
    pub duplicate_group_count: usize,
    pub duplicate_wasted_bytes: u64,
    pub format_breakdown: Vec<FormatBucket>,
    pub largest_files: Vec<HeavyAssetItem>,
    pub duplicate_groups: Vec<DuplicateGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LintGovernanceReport {
    pub workspace_id: String,
    pub rules: LintRules,
    pub summary: AssetGovernanceSummary,
    pub issues: Vec<LintIssue>,
}

fn compile_globs(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for raw in patterns {
        let p = raw.trim().replace('\\', "/");
        if p.is_empty() {
            continue;
        }
        if let Ok(g) = Glob::new(&p) {
            builder.add(g);
        }
        if !p.starts_with("**/") {
            if let Ok(g) = Glob::new(&format!("**/{p}")) {
                builder.add(g);
            }
        }
    }
    builder.build().unwrap_or_else(|_| GlobSet::empty())
}

fn is_invalid_path_char(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '#' | '%' | '&' | '{' | '}' | '<' | '>' | '*' | '?' | '$' | '!' | '\'' | '"' | ':' | '@' | '+' | '`' | '|' | '='
    )
}

/// Computes what percentage of pixels lie outside the tight non-transparent bounding box (`alpha > 2`).
pub fn compute_transparent_margin_pct(path: &Path) -> Option<(u32, u32, u32, u32, u32)> {
    let img = image::open(path).ok()?;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return None;
    }
    let rgba = img.to_rgba8();
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut any_opaque = false;

    for (x, y, px) in rgba.enumerate_pixels() {
        if px.0[3] > 2 {
            any_opaque = true;
            if x < min_x {
                min_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if x > max_x {
                max_x = x;
            }
            if y > max_y {
                max_y = y;
            }
        }
    }

    if !any_opaque {
        return Some((100, w, h, 0, 0));
    }

    let tight_w = max_x - min_x + 1;
    let tight_h = max_y - min_y + 1;
    let total_area = (w as u64) * (h as u64);
    let tight_area = (tight_w as u64) * (tight_h as u64);
    let wasted = total_area.saturating_sub(tight_area);
    let pct = ((wasted * 100) / total_area.max(1)) as u32;
    Some((pct, w, h, tight_w, tight_h))
}

fn lint_single_entry(
    entry: &AssetEntry,
    disk_path: Option<PathBuf>,
    rules: &LintRules,
    align_exempt: &GlobSet,
) -> Vec<LintIssue> {
    let mut out = Vec::new();
    let rel = entry.asset_ref.rel_path.replace('\\', "/");
    let file_name = rel.rsplit('/').next().unwrap_or(&rel);
    let ext = extension_lower(&rel);

    if rules.forbid_spaces_or_special_chars && rel.chars().any(is_invalid_path_char) {
        out.push(LintIssue {
            rel_path: rel.clone(),
            rule_code: "FILENAME_INVALID_CHARS".into(),
            severity: LintSeverity::Warning,
            message: "路径包含空格或引擎不安全字符".into(),
            detail: format!("建议将 `{file_name}` 规范化为小写字母、数字与下划线"),
        });
    }

    if rules.forbid_non_ascii_filename && !rel.is_ascii() {
        out.push(LintIssue {
            rel_path: rel.clone(),
            rule_code: "FILENAME_NON_ASCII".into(),
            severity: LintSeverity::Warning,
            message: "路径包含非 ASCII（中文或全角）字符".into(),
            detail: format!("跨平台打包或引擎导表可能触发编码问题：`{rel}`"),
        });
    }

    if rules.max_file_size_kb > 0 {
        let limit_bytes = rules.max_file_size_kb.saturating_mul(1024);
        if entry.size_bytes > limit_bytes {
            let actual_kb = (entry.size_bytes + 1023) / 1024;
            out.push(LintIssue {
                rel_path: rel.clone(),
                rule_code: "MAX_FILE_SIZE_EXCEEDED".into(),
                severity: LintSeverity::Error,
                message: format!("文件体积超标 ({actual_kb} KB > {} KB)", rules.max_file_size_kb),
                detail: "请压缩贴图、拆分大图集或调整该类资源的体积阈值".into(),
            });
        }
    }

    let is_image_like = entry.kind == AssetKind::Image
        || matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "tga" | "bmp" | "gif");

    if is_image_like {
        if let (Some(w), Some(h)) = (entry.width, entry.height) {
            if rules.max_resolution > 0 && (w > rules.max_resolution || h > rules.max_resolution) {
                out.push(LintIssue {
                    rel_path: rel.clone(),
                    rule_code: "MAX_RESOLUTION_EXCEEDED".into(),
                    severity: LintSeverity::Error,
                    message: format!(
                        "分辨率超限 ({w}×{h}，上限 {}px)",
                        rules.max_resolution
                    ),
                    detail: "建议缩放到规范最大边长以内，避免移动端显存暴涨".into(),
                });
            }

            let is_exempt = align_exempt.is_match(&rel);
            if !is_exempt {
                if rules.require_multiple_of_4 && (w % 4 != 0 || h % 4 != 0) {
                    out.push(LintIssue {
                        rel_path: rel.clone(),
                        rule_code: "NOT_MULTIPLE_OF_4".into(),
                        severity: LintSeverity::Warning,
                        message: format!("尺寸非 4 的倍数 ({w}×{h})"),
                        detail: "ETC2/ASTC/DXT 硬件压缩要求 4px 对齐；导出时可启用自动 4px 补齐".into(),
                    });
                } else if rules.require_even_dimensions && (w % 2 != 0 || h % 2 != 0) {
                    out.push(LintIssue {
                        rel_path: rel.clone(),
                        rule_code: "NON_EVEN_DIMENSIONS".into(),
                        severity: LintSeverity::Warning,
                        message: format!("尺寸包含奇数边 ({w}×{h})"),
                        detail: "奇数分辨率易引起 UI 半像素采样发虚或 Mipmap 偏移".into(),
                    });
                }
            }
        }

        if rules.max_transparent_margin_pct > 0
            && matches!(ext.as_str(), "png" | "webp" | "tga")
            && entry.size_bytes <= 16 * 1024 * 1024
        {
            if let Some(path) = disk_path {
                if let Some((pct, w, h, tw, th)) = compute_transparent_margin_pct(&path) {
                    if pct > rules.max_transparent_margin_pct {
                        out.push(LintIssue {
                            rel_path: rel.clone(),
                            rule_code: "EXCESSIVE_TRANSPARENT_MARGIN".into(),
                            severity: LintSeverity::Info,
                            message: format!(
                                "四周透明留白占比过高 ({pct}% > {}%)",
                                rules.max_transparent_margin_pct
                            ),
                            detail: format!(
                                "原图 {w}×{h}，有效像素包围盒 {tw}×{th}；同步导出时可一键透明裁边"
                            ),
                        });
                    }
                }
            }
        }
    }

    out
}

pub fn run_lint_and_governance<F>(
    workspace_id: &str,
    entries: &[AssetEntry],
    resolve_path: F,
    rules: &LintRules,
) -> LintGovernanceReport
where
    F: Fn(&AssetEntry) -> Option<PathBuf> + Sync,
{
    let skip_set = compile_globs(&rules.skip_lint_globs);
    let align_exempt = compile_globs(&rules.align_exempt_globs);

    let mut total_bytes = 0u64;
    let mut format_map: BTreeMap<String, (usize, u64)> = BTreeMap::new();
    let mut hash_map: HashMap<String, (u64, Vec<String>)> = HashMap::new();
    let mut heavy_list: Vec<HeavyAssetItem> = Vec::with_capacity(entries.len());

    let mut to_check: Vec<&AssetEntry> = Vec::with_capacity(entries.len());
    let mut skipped_files = 0usize;

    for e in entries {
        total_bytes = total_bytes.saturating_add(e.size_bytes);
        let rel = e.asset_ref.rel_path.replace('\\', "/");
        let ext = {
            let ex = extension_lower(&rel);
            if ex.is_empty() {
                "(none)".to_string()
            } else {
                ex
            }
        };
        let bucket = format_map.entry(ext.clone()).or_insert((0, 0));
        bucket.0 += 1;
        bucket.1 = bucket.1.saturating_add(e.size_bytes);

        heavy_list.push(HeavyAssetItem {
            rel_path: rel.clone(),
            size_bytes: e.size_bytes,
            width: e.width,
            height: e.height,
            ext,
        });

        if let Some(hash) = e.asset_ref.content_hash.as_deref() {
            if !hash.is_empty() && !hash.starts_with("meta:") && !hash.starts_with("live:") {
                let entry_slot = hash_map
                    .entry(hash.to_string())
                    .or_insert_with(|| (e.size_bytes, Vec::new()));
                entry_slot.1.push(rel.clone());
            }
        }

        if skip_set.is_match(&rel) {
            skipped_files += 1;
        } else {
            to_check.push(e);
        }
    }

    let mut issues: Vec<LintIssue> = to_check
        .par_iter()
        .flat_map(|entry| {
            let disk_path = resolve_path(entry);
            lint_single_entry(entry, disk_path, rules, &align_exempt)
        })
        .collect();

    issues.sort_by(|a, b| {
        let sev_rank = |s: LintSeverity| match s {
            LintSeverity::Error => 0,
            LintSeverity::Warning => 1,
            LintSeverity::Info => 2,
        };
        sev_rank(a.severity)
            .cmp(&sev_rank(b.severity))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
            .then_with(|| a.rule_code.cmp(&b.rule_code))
    });

    let mut error_count = 0usize;
    let mut warning_count = 0usize;
    let mut info_count = 0usize;
    for issue in &issues {
        match issue.severity {
            LintSeverity::Error => error_count += 1,
            LintSeverity::Warning => warning_count += 1,
            LintSeverity::Info => info_count += 1,
        }
    }

    heavy_list.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    heavy_list.truncate(20);

    let mut duplicate_groups: Vec<DuplicateGroup> = hash_map
        .into_iter()
        .filter_map(|(content_hash, (size_bytes, mut paths))| {
            if paths.len() <= 1 {
                return None;
            }
            paths.sort();
            let wasted_bytes = size_bytes.saturating_mul((paths.len() - 1) as u64);
            Some(DuplicateGroup {
                content_hash,
                size_bytes,
                wasted_bytes,
                paths,
            })
        })
        .collect();
    duplicate_groups.sort_by(|a, b| b.wasted_bytes.cmp(&a.wasted_bytes));
    let duplicate_wasted_bytes: u64 = duplicate_groups.iter().map(|g| g.wasted_bytes).sum();

    let mut format_breakdown: Vec<FormatBucket> = format_map
        .into_iter()
        .map(|(ext, (count, total_bytes))| FormatBucket {
            ext,
            count,
            total_bytes,
        })
        .collect();
    format_breakdown.sort_by(|a, b| b.total_bytes.cmp(&a.total_bytes));

    let checked_files = to_check.len();
    let health_score = if checked_files == 0 {
        100
    } else {
        let penalty = (error_count * 8 + warning_count * 3 + info_count) as f64
            / (checked_files.max(1) as f64)
            * 25.0;
        (100.0 - penalty).clamp(0.0, 100.0).round() as u32
    };

    LintGovernanceReport {
        workspace_id: workspace_id.to_string(),
        rules: rules.clone(),
        summary: AssetGovernanceSummary {
            total_files: entries.len(),
            total_bytes,
            checked_files,
            skipped_files,
            error_count,
            warning_count,
            info_count,
            health_score,
            duplicate_group_count: duplicate_groups.len(),
            duplicate_wasted_bytes,
            format_breakdown,
            largest_files: heavy_list,
            duplicate_groups,
        },
        issues,
    }
}
