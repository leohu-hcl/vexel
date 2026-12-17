use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use chrono::Utc;
use image::{GenericImageView, ImageFormat, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use vexel_kernel::{KernelError, KernelResult};
use vexel_plugin_media::extension_lower;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathMappingRule {
    pub source_prefix: String,
    pub target_prefix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSyncConfig {
    #[serde(default)]
    pub target_root: String,
    #[serde(default)]
    pub mappings: Vec<PathMappingRule>,
    #[serde(default)]
    pub flat: bool,
    #[serde(default)]
    pub trim_transparent: bool,
    #[serde(default)]
    pub align_multiple_of_4: bool,
    #[serde(default = "default_true")]
    pub write_unity_meta: bool,
    #[serde(default = "default_true")]
    pub backup_before_overwrite: bool,
    #[serde(default = "default_true")]
    pub auto_mark_synced: bool,
}

fn default_true() -> bool {
    true
}

impl Default for ExportSyncConfig {
    fn default() -> Self {
        Self {
            target_root: String::new(),
            mappings: Vec::new(),
            flat: false,
            trim_transparent: false,
            align_multiple_of_4: false,
            write_unity_meta: true,
            backup_before_overwrite: true,
            auto_mark_synced: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SyncItemInput {
    pub rel_path: String,
    pub source_path: PathBuf,
    pub content_hash: String,
    pub human_note: String,
    pub nine_slice_override: Option<[u32; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreviewItem {
    pub rel_path: String,
    pub target_rel_path: String,
    pub target_abs_path: String,
    pub target_exists: bool,
    pub will_process_png: bool,
    pub has_unity_meta: bool,
    pub nine_slice: Option<[u32; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreviewResult {
    pub workspace_id: String,
    pub target_root: String,
    pub total_items: usize,
    pub overwrite_count: usize,
    pub new_count: usize,
    pub meta_patch_count: usize,
    pub items: Vec<SyncPreviewItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncItemOutcome {
    pub rel_path: String,
    pub target_abs_path: String,
    pub status: String, // "exported" | "overwritten" | "skipped_identical" | "failed"
    pub unity_meta_updated: bool,
    pub trimmed_or_padded: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncExecutionResult {
    pub workspace_id: String,
    pub target_root: String,
    pub exported_count: usize,
    pub overwritten_count: usize,
    pub skipped_identical_count: usize,
    pub failed_count: usize,
    pub unity_meta_updated_count: usize,
    pub backup_dir: Option<String>,
    pub marked_synced_paths: Vec<String>,
    pub items: Vec<SyncItemOutcome>,
}

fn clean_rel_prefix(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string()
}

pub fn resolve_target_rel_path(
    rel_path: &str,
    mappings: &[PathMappingRule],
    flat: bool,
) -> String {
    let clean = clean_rel_prefix(rel_path);
    if flat {
        return clean
            .rsplit('/')
            .next()
            .unwrap_or(&clean)
            .to_string();
    }

    let mut best_match: Option<(&PathMappingRule, String)> = None;
    let mut best_len = 0usize;

    for rule in mappings {
        let src_prefix = clean_rel_prefix(&rule.source_prefix);
        if src_prefix.is_empty() {
            if best_match.is_none() {
                let dst = clean_rel_prefix(&rule.target_prefix);
                let joined = if dst.is_empty() {
                    clean.clone()
                } else {
                    format!("{dst}/{clean}")
                };
                best_match = Some((rule, joined));
            }
            continue;
        }
        let lower_clean = clean.to_ascii_lowercase();
        let lower_prefix = src_prefix.to_ascii_lowercase();
        let matched_rest = if lower_clean == lower_prefix {
            Some("")
        } else if lower_clean.starts_with(&format!("{lower_prefix}/")) {
            Some(&clean[src_prefix.len() + 1..])
        } else {
            None
        };
        if let Some(rest) = matched_rest {
            if src_prefix.len() >= best_len {
                best_len = src_prefix.len();
                let dst = clean_rel_prefix(&rule.target_prefix);
                let joined = match (dst.is_empty(), rest.is_empty()) {
                    (true, true) => clean.clone(),
                    (true, false) => rest.to_string(),
                    (false, true) => dst,
                    (false, false) => format!("{dst}/{rest}"),
                };
                best_match = Some((rule, joined));
            }
        }
    }

    best_match.map(|(_, mapped)| mapped).unwrap_or(clean)
}

/// Parses Unity 9-slice border `[left, bottom, right, top]` from human notes.
/// Accepts both V2 `[9-Slice Unity L=12 B=14 R=12 T=16]` and V1 `[9-Slice l:12 b:14 r:12 t:16]`.
pub fn parse_nine_slice_from_note(note: &str) -> Option<[u32; 4]> {
    let lower = note.to_ascii_lowercase();
    if !lower.contains("9-slice") && !lower.contains("spriteborder") && !lower.contains("九宫格") {
        return None;
    }

    let extract_val = |key: char| -> Option<u32> {
        let bytes = lower.as_bytes();
        let k = key as u8;
        let mut i = 0usize;
        while i + 2 < bytes.len() {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok && bytes[i] == k && (bytes[i + 1] == b'=' || bytes[i + 1] == b':') {
                let mut j = i + 2;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let start = j;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if j > start {
                    if let Ok(v) = lower[start..j].parse::<u32>() {
                        return Some(v);
                    }
                }
            }
            i += 1;
        }
        None
    };

    let l = extract_val('l')?;
    let b = extract_val('b')?;
    let r = extract_val('r')?;
    let t = extract_val('t')?;
    Some([l, b, r, t])
}

/// Losslessly patches `spriteBorder: {x: L, y: B, z: R, w: T}` inside an existing Unity `.meta` file.
pub fn write_unity_meta_sprite_border(meta_path: &Path, border: [u32; 4]) -> KernelResult<bool> {
    if !meta_path.is_file() {
        return Ok(false);
    }
    let content = fs::read_to_string(meta_path)?;
    let line_ending = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let replacement = format!(
        "{{x: {}, y: {}, z: {}, w: {}}}",
        border[0], border[1], border[2], border[3]
    );

    let mut found = false;
    let mut updated_lines: Vec<String> = Vec::new();
    for raw_line in content.lines() {
        let trimmed = raw_line.trim_start();
        if trimmed.starts_with("spriteBorder:") {
            let indent_len = raw_line.len() - trimmed.len();
            let indent = &raw_line[..indent_len];
            updated_lines.push(format!("{indent}spriteBorder: {replacement}"));
            found = true;
        } else {
            updated_lines.push(raw_line.to_string());
        }
    }

    if !found {
        return Ok(false);
    }

    let mut out = updated_lines.join(line_ending);
    if content.ends_with('\n') {
        out.push_str(line_ending);
    }
    if out == content {
        return Ok(false);
    }
    fs::write(meta_path, out)?;
    Ok(true)
}

/// Reads a PNG file, optionally trims transparent margins (`alpha > 2`) and/or pads centered to 4px multiples.
/// Returns `(encoded_png_bytes, modified)`.
pub fn process_png_for_export(
    source_path: &Path,
    trim_transparent: bool,
    align_multiple_of_4: bool,
) -> KernelResult<(Vec<u8>, bool)> {
    if !trim_transparent && !align_multiple_of_4 {
        return Ok((fs::read(source_path)?, false));
    }
    let img = image::open(source_path)
        .map_err(|e| KernelError::Internal(format!("读取 PNG 失败: {e}")))?;
    let (orig_w, orig_h) = img.dimensions();
    let mut rgba = img.to_rgba8();
    let mut changed = false;

    if trim_transparent && orig_w > 0 && orig_h > 0 {
        let mut min_x = orig_w;
        let mut min_y = orig_h;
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

        if any_opaque {
            let tw = max_x - min_x + 1;
            let th = max_y - min_y + 1;
            if tw < orig_w || th < orig_h {
                let mut cropped = RgbaImage::new(tw, th);
                for y in 0..th {
                    for x in 0..tw {
                        cropped.put_pixel(x, y, *rgba.get_pixel(min_x + x, min_y + y));
                    }
                }
                rgba = cropped;
                changed = true;
            }
        }
    }

    if align_multiple_of_4 {
        let (w, h) = rgba.dimensions();
        let target_w = ((w + 3) / 4) * 4;
        let target_h = ((h + 3) / 4) * 4;
        if target_w != w || target_h != h {
            let offset_x = (target_w - w) / 2;
            let offset_y = (target_h - h) / 2;
            let mut padded = RgbaImage::from_pixel(target_w, target_h, Rgba([0, 0, 0, 0]));
            for y in 0..h {
                for x in 0..w {
                    padded.put_pixel(offset_x + x, offset_y + y, *rgba.get_pixel(x, y));
                }
            }
            rgba = padded;
            changed = true;
        }
    }

    if !changed {
        return Ok((fs::read(source_path)?, false));
    }

    let mut buf = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(rgba)
        .write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| KernelError::Internal(format!("编码 PNG 失败: {e}")))?;
    Ok((buf.into_inner(), true))
}

fn unity_meta_path_for(asset_path: &Path) -> PathBuf {
    let mut os = asset_path.as_os_str().to_os_string();
    os.push(".meta");
    PathBuf::from(os)
}

pub fn preview_sync(
    workspace_id: &str,
    config: &ExportSyncConfig,
    items: &[SyncItemInput],
) -> KernelResult<SyncPreviewResult> {
    let target_root_str = config.target_root.trim();
    if target_root_str.is_empty() {
        return Err(KernelError::InvalidArgument("未配置同步目标目录（targetRoot）".into()));
    }
    let target_root = PathBuf::from(target_root_str);

    let mut preview_items = Vec::with_capacity(items.len());
    let mut overwrite_count = 0usize;
    let mut new_count = 0usize;
    let mut meta_patch_count = 0usize;

    for item in items {
        let target_rel = resolve_target_rel_path(&item.rel_path, &config.mappings, config.flat);
        let target_abs = target_root.join(target_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let target_exists = target_abs.exists();
        if target_exists {
            overwrite_count += 1;
        } else {
            new_count += 1;
        }
        let ext = extension_lower(&item.rel_path);
        let will_process_png = ext == "png" && (config.trim_transparent || config.align_multiple_of_4);
        let nine_slice = item
            .nine_slice_override
            .or_else(|| parse_nine_slice_from_note(&item.human_note));
        let has_unity_meta = unity_meta_path_for(&target_abs).is_file();
        if config.write_unity_meta && has_unity_meta && nine_slice.is_some() {
            meta_patch_count += 1;
        }

        preview_items.push(SyncPreviewItem {
            rel_path: item.rel_path.clone(),
            target_rel_path: target_rel,
            target_abs_path: target_abs.to_string_lossy().to_string(),
            target_exists,
            will_process_png,
            has_unity_meta,
            nine_slice,
        });
    }

    Ok(SyncPreviewResult {
        workspace_id: workspace_id.to_string(),
        target_root: target_root.to_string_lossy().to_string(),
        total_items: preview_items.len(),
        overwrite_count,
        new_count,
        meta_patch_count,
        items: preview_items,
    })
}

pub fn execute_sync(
    workspace_id: &str,
    backup_base_dir: &Path,
    config: &ExportSyncConfig,
    items: &[SyncItemInput],
) -> KernelResult<SyncExecutionResult> {
    let target_root_str = config.target_root.trim();
    if target_root_str.is_empty() {
        return Err(KernelError::InvalidArgument("未配置同步目标目录（targetRoot）".into()));
    }
    let target_root = PathBuf::from(target_root_str);
    fs::create_dir_all(&target_root)?;

    let ts = Utc::now().format("%Y%m%d_%H%M%S").to_string();
    let candidate_backup_dir = backup_base_dir.join(workspace_id).join(&ts);
    let mut backup_created = false;

    let mut exported_count = 0usize;
    let mut overwritten_count = 0usize;
    let mut skipped_identical_count = 0usize;
    let mut failed_count = 0usize;
    let mut unity_meta_updated_count = 0usize;
    let mut marked_synced_paths = Vec::new();
    let mut outcomes = Vec::with_capacity(items.len());

    for item in items {
        let target_rel = resolve_target_rel_path(&item.rel_path, &config.mappings, config.flat);
        let target_abs = target_root.join(target_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let target_abs_str = target_abs.to_string_lossy().to_string();

        if !item.source_path.is_file() {
            failed_count += 1;
            outcomes.push(SyncItemOutcome {
                rel_path: item.rel_path.clone(),
                target_abs_path: target_abs_str,
                status: "failed".into(),
                unity_meta_updated: false,
                trimmed_or_padded: false,
                error: Some(format!("源文件不存在: {}", item.source_path.display())),
            });
            continue;
        }

        let ext = extension_lower(&item.rel_path);
        let (payload_bytes, modified_png) =
            if ext == "png" && (config.trim_transparent || config.align_multiple_of_4) {
                match process_png_for_export(
                    &item.source_path,
                    config.trim_transparent,
                    config.align_multiple_of_4,
                ) {
                    Ok(v) => v,
                    Err(e) => {
                        failed_count += 1;
                        outcomes.push(SyncItemOutcome {
                            rel_path: item.rel_path.clone(),
                            target_abs_path: target_abs_str,
                            status: "failed".into(),
                            unity_meta_updated: false,
                            trimmed_or_padded: false,
                            error: Some(e.to_string()),
                        });
                        continue;
                    }
                }
            } else {
                match fs::read(&item.source_path) {
                    Ok(b) => (b, false),
                    Err(e) => {
                        failed_count += 1;
                        outcomes.push(SyncItemOutcome {
                            rel_path: item.rel_path.clone(),
                            target_abs_path: target_abs_str,
                            status: "failed".into(),
                            unity_meta_updated: false,
                            trimmed_or_padded: false,
                            error: Some(e.to_string()),
                        });
                        continue;
                    }
                }
            };

        let mut existed = false;
        let mut identical = false;
        if target_abs.is_file() {
            existed = true;
            if let Ok(existing_bytes) = fs::read(&target_abs) {
                if existing_bytes == payload_bytes {
                    identical = true;
                }
            }
        }

        let mut item_status = if identical {
            skipped_identical_count += 1;
            "skipped_identical".to_string()
        } else {
            if existed && config.backup_before_overwrite {
                let bak_dst = candidate_backup_dir
                    .join(target_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                if let Some(p) = bak_dst.parent() {
                    let _ = fs::create_dir_all(p);
                }
                if fs::copy(&target_abs, &bak_dst).is_ok() {
                    backup_created = true;
                }
            }

            if let Some(parent) = target_abs.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    failed_count += 1;
                    outcomes.push(SyncItemOutcome {
                        rel_path: item.rel_path.clone(),
                        target_abs_path: target_abs_str,
                        status: "failed".into(),
                        unity_meta_updated: false,
                        trimmed_or_padded: modified_png,
                        error: Some(e.to_string()),
                    });
                    continue;
                }
            }

            if let Err(e) = fs::write(&target_abs, &payload_bytes) {
                failed_count += 1;
                outcomes.push(SyncItemOutcome {
                    rel_path: item.rel_path.clone(),
                    target_abs_path: target_abs_str,
                    status: "failed".into(),
                    unity_meta_updated: false,
                    trimmed_or_padded: modified_png,
                    error: Some(e.to_string()),
                });
                continue;
            }

            if existed {
                overwritten_count += 1;
                "overwritten".to_string()
            } else {
                exported_count += 1;
                "exported".to_string()
            }
        };

        let mut meta_updated = false;
        if config.write_unity_meta {
            if let Some(border) = item
                .nine_slice_override
                .or_else(|| parse_nine_slice_from_note(&item.human_note))
            {
                let meta_path = unity_meta_path_for(&target_abs);
                match write_unity_meta_sprite_border(&meta_path, border) {
                    Ok(true) => {
                        meta_updated = true;
                        unity_meta_updated_count += 1;
                    }
                    Ok(false) => {}
                    Err(e) => {
                        item_status = format!("{item_status}_meta_err");
                        outcomes.push(SyncItemOutcome {
                            rel_path: item.rel_path.clone(),
                            target_abs_path: target_abs_str,
                            status: item_status,
                            unity_meta_updated: false,
                            trimmed_or_padded: modified_png,
                            error: Some(format!("Unity .meta 回写失败: {e}")),
                        });
                        continue;
                    }
                }
            }
        }

        if config.auto_mark_synced {
            marked_synced_paths.push(item.rel_path.clone());
        }

        outcomes.push(SyncItemOutcome {
            rel_path: item.rel_path.clone(),
            target_abs_path: target_abs_str,
            status: item_status,
            unity_meta_updated: meta_updated,
            trimmed_or_padded: modified_png,
            error: None,
        });
    }

    Ok(SyncExecutionResult {
        workspace_id: workspace_id.to_string(),
        target_root: target_root.to_string_lossy().to_string(),
        exported_count,
        overwritten_count,
        skipped_identical_count,
        failed_count,
        unity_meta_updated_count,
        backup_dir: if backup_created {
            Some(candidate_backup_dir.to_string_lossy().to_string())
        } else {
            None
        },
        marked_synced_paths,
        items: outcomes,
    })
}
