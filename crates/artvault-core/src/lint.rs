use std::path::Path;

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};

use crate::models::{AssetKind, AssetMeta, LintRulesConfig, LintSeverity, LintWarning};

fn normalize_glob_pattern(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    while let Some(rest) = s.strip_prefix('/') {
        s = rest.to_string();
    }
    s
}

fn normalize_rel_path(rel_path: &str) -> String {
    let mut s = rel_path.trim().replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    s.trim_matches('/').to_string()
}

pub fn compile_globs(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for p in patterns {
        let norm = normalize_glob_pattern(p);
        if norm.is_empty() {
            continue;
        }
        if let Ok(g) = GlobBuilder::new(&norm).case_insensitive(true).build() {
            builder.add(g);
        }
        if let Some(dir_prefix) = norm.strip_suffix('/') {
            let trimmed = dir_prefix.trim_end_matches('/');
            if !trimmed.is_empty() {
                let with_star = format!("{}/**", trimmed);
                if let Ok(g) = GlobBuilder::new(&with_star).case_insensitive(true).build() {
                    builder.add(g);
                }
            }
        }
    }
    builder.build().unwrap_or_else(|_| GlobSet::empty())
}

/// Compiled project path ignore matcher supporting:
/// - Standard glob rules (`**/*.tmp`, `**/Thumbs.db`, `UI/废弃/**`, `**/废弃/**`, `UI/废弃/`)
/// - Case-insensitive matching & Windows `\` separator normalization
/// - Literal exact directory prefix & literal any-depth folder segment matching so directory names
///   containing `[...]`, `{...}`, spaces, or CJK match reliably and enable `WalkDir` early pruning.
pub struct PathIgnoreMatcher {
    glob_set: GlobSet,
    exact_dir_prefixes: Vec<String>,
    any_depth_dir_names: Vec<String>,
}

impl PathIgnoreMatcher {
    pub fn new(patterns: &[String]) -> Self {
        let mut builder = GlobSetBuilder::new();
        let mut exact_dir_prefixes = Vec::new();
        let mut any_depth_dir_names = Vec::new();

        for raw in patterns {
            let norm = normalize_glob_pattern(raw);
            if norm.is_empty() {
                continue;
            }

            if let Some(dir_prefix) = norm.strip_suffix('/') {
                let trimmed = dir_prefix.trim_end_matches('/');
                if !trimmed.is_empty() {
                    let with_star = format!("{}/**", trimmed);
                    if let Ok(g) = GlobBuilder::new(&with_star).case_insensitive(true).build() {
                        builder.add(g);
                    }
                }
            } else if let Ok(g) = GlobBuilder::new(&norm).case_insensitive(true).build() {
                builder.add(g);
            }

            let dir_body = norm
                .strip_suffix("/**")
                .or_else(|| norm.strip_suffix('/'))
                .map(|s| s.trim_end_matches('/'));
            if let Some(body) = dir_body {
                if !body.is_empty() {
                    if let Some(seg) = body.strip_prefix("**/") {
                        if !seg.is_empty()
                            && !seg.contains('/')
                            && !seg.contains('*')
                            && !seg.contains('?')
                        {
                            let lower = seg.to_lowercase();
                            if !any_depth_dir_names.contains(&lower) {
                                any_depth_dir_names.push(lower);
                            }
                        }
                    } else if !body.contains('*') && !body.contains('?') {
                        let lower = body.to_lowercase();
                        if !exact_dir_prefixes.contains(&lower) {
                            exact_dir_prefixes.push(lower);
                        }
                    }
                }
            }
        }

        Self {
            glob_set: builder.build().unwrap_or_else(|_| GlobSet::empty()),
            exact_dir_prefixes,
            any_depth_dir_names,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.glob_set.is_empty()
            && self.exact_dir_prefixes.is_empty()
            && self.any_depth_dir_names.is_empty()
    }

    /// Match a file relative path against ignore rules.
    pub fn is_ignored(&self, rel_path: &str) -> bool {
        if self.is_empty() {
            return false;
        }
        let norm = normalize_rel_path(rel_path);
        if norm.is_empty() {
            return false;
        }
        let lower = norm.to_lowercase();

        for prefix in &self.exact_dir_prefixes {
            if lower == *prefix
                || (lower.starts_with(prefix.as_str())
                    && lower.as_bytes().get(prefix.len()) == Some(&b'/'))
            {
                return true;
            }
        }

        if !self.any_depth_dir_names.is_empty() {
            if let Some((dir_part, _)) = lower.rsplit_once('/') {
                for seg in dir_part.split('/') {
                    if self.any_depth_dir_names.iter().any(|n| n == seg) {
                        return true;
                    }
                }
            }
        }

        self.glob_set.is_match(&norm)
    }

    /// Match a directory relative path for safe `WalkDir` early subtree pruning.
    pub fn is_dir_ignored(&self, rel_dir: &str) -> bool {
        if self.exact_dir_prefixes.is_empty() && self.any_depth_dir_names.is_empty() {
            return false;
        }
        let norm = normalize_rel_path(rel_dir);
        if norm.is_empty() {
            return false;
        }
        let lower = norm.to_lowercase();

        for prefix in &self.exact_dir_prefixes {
            if lower == *prefix
                || (lower.starts_with(prefix.as_str())
                    && lower.as_bytes().get(prefix.len()) == Some(&b'/'))
            {
                return true;
            }
        }

        if !self.any_depth_dir_names.is_empty() {
            for seg in lower.split('/') {
                if self.any_depth_dir_names.iter().any(|n| n == seg) {
                    return true;
                }
            }
        }

        false
    }
}

/// Compile user-authored lint exemption globs:
/// - Normalizes Windows `\` to `/`
/// - Case-insensitive matching (e.g. `*mockup*` matches `UI_Mockup.png`)
/// - Patterns without `/` automatically match at any directory depth (`pattern` and `**/{pattern}`)
pub fn compile_lint_globs(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for raw in patterns {
        let normalized = raw.trim().replace('\\', "/");
        if normalized.is_empty() {
            continue;
        }
        if let Ok(g) = GlobBuilder::new(&normalized).case_insensitive(true).build() {
            builder.add(g);
        }
        if !normalized.contains('/') {
            let nested = format!("**/{}", normalized);
            if let Ok(g) = GlobBuilder::new(&nested).case_insensitive(true).build() {
                builder.add(g);
            }
        }
    }
    builder.build().unwrap_or_else(|_| GlobSet::empty())
}

pub struct CompiledLintRules<'a> {
    pub rules: &'a LintRulesConfig,
    skip_set: GlobSet,
    align_exempt_set: GlobSet,
}

impl<'a> CompiledLintRules<'a> {
    pub fn new(rules: &'a LintRulesConfig) -> Self {
        Self {
            rules,
            skip_set: compile_lint_globs(&rules.skip_lint_globs),
            align_exempt_set: compile_lint_globs(&rules.align_exempt_globs),
        }
    }

    pub fn is_skipped(&self, rel_path: &str) -> bool {
        if self.skip_set.is_empty() {
            return false;
        }
        let normalized = rel_path.replace('\\', "/");
        self.skip_set.is_match(&normalized)
    }

    pub fn evaluate(
        &self,
        rel_path: &str,
        size: u64,
        asset_kind: AssetKind,
        meta: &AssetMeta,
    ) -> Vec<LintWarning> {
        if self.is_skipped(rel_path) {
            return Vec::new();
        }

        let rules = self.rules;
        let mut warnings = Vec::new();
        let normalized = rel_path.replace('\\', "/");
        let filename = Path::new(&normalized)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&normalized);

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
                let is_exempt = !self.align_exempt_set.is_empty()
                    && self.align_exempt_set.is_match(&normalized);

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
}

pub fn evaluate_lint_rules(
    rel_path: &str,
    size: u64,
    asset_kind: AssetKind,
    meta: &AssetMeta,
    rules: &LintRulesConfig,
) -> Vec<LintWarning> {
    CompiledLintRules::new(rules).evaluate(rel_path, size, asset_kind, meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ImageMeta;

    fn sample_large_odd_meta() -> AssetMeta {
        AssetMeta {
            image: Some(ImageMeta {
                width: 2401,
                height: 1825,
                format: "PNG".into(),
                color_type: "Rgba8".into(),
                has_alpha: true,
                transparent_margin_pct: Some(50.0),
                has_preview: false,
                dhash: None,
                dominant_colors: Vec::new(),
            }),
            ..Default::default()
        }
    }

    #[test]
    fn skip_lint_globs_bypasses_all_static_checks() {
        let mut rules = LintRulesConfig::default();
        rules.warn_non_ascii_filename = true;
        rules.check_transparent_margin = true;
        rules.skip_lint_globs = vec![
            "*标注*".into(),
            "**/*效果图*".into(),
            "*mockup*".into(),
            r"UI\ref\**".into(),
        ];
        let compiled = CompiledLintRules::new(&rules);
        let meta = sample_large_odd_meta();

        // Matching bare glob, nested glob, case-insensitive, and backslash folder
        assert!(compiled.evaluate("UI/mod/面板标注.png", 2_000_000, AssetKind::Image, &meta).is_empty());
        assert!(compiled.evaluate("UI/mod/界面效果图 01.png", 2_000_000, AssetKind::Image, &meta).is_empty());
        assert!(compiled.evaluate("UI/mod/Lobby_Mockup.png", 2_000_000, AssetKind::Image, &meta).is_empty());
        assert!(compiled.evaluate("UI/ref/spec_v1.png", 2_000_000, AssetKind::Image, &meta).is_empty());
        assert!(compiled.is_skipped("UI/mod/面板标注.png"));

        // Normal slice is still checked
        assert!(!compiled.is_skipped("UI/mod/btn_ok.png"));
        let warns = compiled.evaluate("UI/mod/btn_ok.png", 2_000_000, AssetKind::Image, &meta);
        assert!(warns.iter().any(|w| w.code == "MAX_FILE_SIZE_EXCEEDED"));
        assert!(warns.iter().any(|w| w.code == "NON_EVEN_DIMENSIONS"));
        assert!(warns.iter().any(|w| w.code == "MAX_RESOLUTION_EXCEEDED"));
    }

    #[test]
    fn path_ignore_matcher_handles_dirs_brackets_cjk_and_pruning() {
        let patterns = vec![
            "UI/废弃/**".to_string(),
            "风格测试素材/".to_string(),
            "**/TempDraft/**".to_string(),
            r"UI\[切图] 旧版\**".to_string(),
            "**/*.tmp".to_string(),
        ];
        let matcher = PathIgnoreMatcher::new(&patterns);

        // Exact directory prefix matches nested files & directory pruning
        assert!(matcher.is_ignored("UI/废弃/段位升降/rank_01.png"));
        assert!(matcher.is_ignored("ui/废弃/a.png"));
        assert!(matcher.is_dir_ignored("UI/废弃"));
        assert!(matcher.is_dir_ignored("UI/废弃/段位升降"));
        // Prefix boundary safety: UI/废弃2 must NOT be ignored
        assert!(!matcher.is_ignored("UI/废弃2/btn.png"));
        assert!(!matcher.is_dir_ignored("UI/废弃2"));

        // Trailing-slash directory rule
        assert!(matcher.is_ignored("风格测试素材/concept_01.png"));
        assert!(matcher.is_dir_ignored("风格测试素材"));
        assert!(!matcher.is_ignored("UI/风格测试素材/concept_01.png"));

        // Any-depth folder name rule (case-insensitive)
        assert!(matcher.is_ignored("TempDraft/a.png"));
        assert!(matcher.is_ignored("UI/和风/tempdraft/sub/b.png"));
        assert!(matcher.is_dir_ignored("UI/和风/tempdraft"));
        // File named TempDraft without being inside a TempDraft dir should not match dir rule
        assert!(!matcher.is_ignored("UI/TempDraft"));

        // Literal ASCII bracket folder names (must not be misparsed as glob char class)
        assert!(matcher.is_ignored("UI/[切图] 旧版/btn_ok.png"));
        assert!(matcher.is_dir_ignored("UI/[切图] 旧版"));

        // Standard file glob still works
        assert!(matcher.is_ignored("UI/和风/cache.tmp"));
        assert!(!matcher.is_ignored("UI/和风/btn_ok.png"));
    }
}
