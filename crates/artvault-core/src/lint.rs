use std::path::Path;

use globset::{Glob, GlobSet, GlobSetBuilder};

use crate::models::{AssetKind, AssetMeta, LintRulesConfig, LintSeverity, LintWarning};

pub fn compile_globs(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for p in patterns {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(g) = Glob::new(trimmed) {
            builder.add(g);
        }
    }
    builder.build().unwrap_or_else(|_| GlobSet::empty())
}

pub fn evaluate_lint_rules(
    rel_path: &str,
    size: u64,
    asset_kind: AssetKind,
    meta: &AssetMeta,
    rules: &LintRulesConfig,
) -> Vec<LintWarning> {
    let mut warnings = Vec::new();
    let filename = Path::new(rel_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(rel_path);

    // 1. Filename checks
    if rules.check_filename_chars {
        let has_space = filename.contains(' ');
        let bad_chars: Vec<char> = filename
            .chars()
            .filter(|c| matches!(c, '#' | '%' | '&' | '+' | '[' | ']' | '?' | '*'))
            .collect();
        if has_space || !bad_chars.is_empty() {
            warnings.push(LintWarning {
                code: "FILENAME_INVALID_CHARS".into(),
                severity: LintSeverity::Warning,
                message: format!("文件名包含空格或特殊字符: {}", filename),
            });
        }
    }

    if rules.warn_non_ascii_filename && !filename.is_ascii() {
        warnings.push(LintWarning {
            code: "FILENAME_NON_ASCII".into(),
            severity: LintSeverity::Info,
            message: format!("文件名包含非 ASCII 字符（中文/全角符号）: {}", filename),
        });
    }

    // 2. Image-specific checks
    if asset_kind == AssetKind::Image {
        if rules.check_max_file_size {
            let max_bytes = rules.max_file_size_kb * 1024;
            if size > max_bytes {
                warnings.push(LintWarning {
                    code: "MAX_FILE_SIZE_EXCEEDED".into(),
                    severity: LintSeverity::Warning,
                    message: format!(
                        "单文件体积 {:.1} KB 超过阈值 {} KB",
                        size as f64 / 1024.0,
                        rules.max_file_size_kb
                    ),
                });
            }
        }

        if let Some(img) = &meta.image {
            let exempt = compile_globs(&rules.align_exempt_globs);
            let is_exempt = exempt.is_match(rel_path);

            if !is_exempt {
                let odd = img.width % 2 != 0 || img.height % 2 != 0;
                let not_m4 = img.width % 4 != 0 || img.height % 4 != 0;

                if rules.check_even_dimensions && odd {
                    warnings.push(LintWarning {
                        code: "NON_EVEN_DIMENSIONS".into(),
                        severity: LintSeverity::Warning,
                        message: format!("宽高非偶数: {}×{}", img.width, img.height),
                    });
                }
                if rules.check_multiple_of_4 && not_m4 {
                    warnings.push(LintWarning {
                        code: "NOT_MULTIPLE_OF_4".into(),
                        severity: LintSeverity::Info,
                        message: format!(
                            "宽高非 4 的倍数 ({}×{})，可能影响纹理压缩",
                            img.width, img.height
                        ),
                    });
                }
            }

            if rules.check_max_resolution
                && (img.width > rules.max_resolution_px || img.height > rules.max_resolution_px)
            {
                warnings.push(LintWarning {
                    code: "MAX_RESOLUTION_EXCEEDED".into(),
                    severity: LintSeverity::Warning,
                    message: format!(
                        "分辨率 {}×{} 超过单边上限 {}px",
                        img.width, img.height, rules.max_resolution_px
                    ),
                });
            }

            if rules.check_transparent_margin {
                if let Some(pct) = img.transparent_margin_pct {
                    if pct >= rules.transparent_margin_threshold_pct {
                        warnings.push(LintWarning {
                            code: "EXCESSIVE_TRANSPARENT_MARGIN".into(),
                            severity: LintSeverity::Info,
                            message: format!(
                                "透明冗余留白占比 {:.1}%（阈值 {:.0}%）",
                                pct, rules.transparent_margin_threshold_pct
                            ),
                        });
                    }
                }
            }
        }
    }

    warnings
}
