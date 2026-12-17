use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::agent_review::{
    collect_directory_references, is_noise_asset_path, plan_workspace_submodules,
    stage_entry_into_workspace,
};
use crate::config::load_global_config;
use crate::db::Database;
use crate::error::{Result, VaultError};
use crate::handler::ImageHandler;
use crate::lint::compile_globs;
use crate::models::{
    AgentReviewConfig, AgentRiskLevel, AgentVerdict, AssetKind, DirectoryAgentReviewRecord,
    DirectoryExportBundleResult, DirectoryReviewIssue, LinkedProjectConfig, NormalizedBBox,
    OcrImageResult, OcrTextLine, ReviewIssueCategory, ReviewIssueSeverity, ReviewStandardConfig,
    RevisionEntry, StorageState,
};
use crate::review_precheck::{
    analyze_image_pixels, build_review_standard_prompt_section, merge_and_normalize_issues,
    run_directory_precheck, SlicePixelMetrics,
};
use crate::storage::{blob_path, existing_preview_path};
use crate::VaultEngine;

static SYSTEM_FONTDB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();

fn shared_fontdb() -> Arc<resvg::usvg::fontdb::Database> {
    SYSTEM_FONTDB
        .get_or_init(|| {
            let mut db = resvg::usvg::fontdb::Database::new();
            db.load_system_fonts();
            Arc::new(db)
        })
        .clone()
}

fn sanitize_path_segment(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if matches!(
            ch,
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n' | '\t'
        ) {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let cleaned = out.trim_matches(|c| c == '.' || c == '_' || c == ' ');
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned.chars().take(64).collect()
    }
}

fn filename_of(rel_path: &str) -> &str {
    rel_path.rsplit('/').next().unwrap_or(rel_path)
}

fn stem_of(rel_path: &str) -> &str {
    let fname = filename_of(rel_path);
    fname.rsplit_once('.').map(|(s, _)| s).unwrap_or(fname)
}

fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_html(s: &str) -> String {
    escape_xml(s)
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut t: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        t.push('…');
        t
    }
}

/// Build clean, high-signal Chinese artist fix feedback containing ONLY `included == true` issues.
pub fn build_artist_feedback_from_issues(
    dir_path: &str,
    issues: &[DirectoryReviewIssue],
) -> String {
    let active: Vec<&DirectoryReviewIssue> = issues.iter().filter(|i| i.included).collect();
    if active.is_empty() {
        return String::new();
    }
    let p0s: Vec<&DirectoryReviewIssue> = active
        .iter()
        .copied()
        .filter(|i| i.severity == ReviewIssueSeverity::P0)
        .collect();
    let p1s: Vec<&DirectoryReviewIssue> = active
        .iter()
        .copied()
        .filter(|i| i.severity == ReviewIssueSeverity::P1)
        .collect();

    let dir_label = if dir_path.trim().is_empty() {
        "根目录"
    } else {
        dir_path.trim()
    };

    let mut out = String::new();
    out.push_str(&format!(
        "【{} 美术切图验收整改单】共 {} 项（P0 阻断 {} 项 / P1 建议 {} 项）\n",
        dir_label,
        active.len(),
        p0s.len(),
        p1s.len()
    ));

    if !p0s.is_empty() {
        out.push_str("\n■ P0 阻断项（必须修改/补齐）\n");
        for iss in &p0s {
            let loc = if !iss.target_path.is_empty() {
                iss.target_path.as_str()
            } else if !iss.reference_path.is_empty() {
                iss.reference_path.as_str()
            } else {
                iss.module_path.as_str()
            };
            out.push_str(&format!(
                "- [{}] [{}] {}（{}）\n",
                iss.id,
                iss.category.label_zh(),
                iss.title,
                loc
            ));
            if !iss.fix_action.trim().is_empty() {
                out.push_str(&format!("  修改建议：{}\n", iss.fix_action.trim()));
            } else if !iss.detail.trim().is_empty() {
                out.push_str(&format!("  说明：{}\n", iss.detail.trim()));
            }
        }
    }

    if !p1s.is_empty() {
        out.push_str("\n■ P1 建议优化项（非阻断）\n");
        for iss in &p1s {
            let loc = if !iss.target_path.is_empty() {
                iss.target_path.as_str()
            } else if !iss.reference_path.is_empty() {
                iss.reference_path.as_str()
            } else {
                iss.module_path.as_str()
            };
            out.push_str(&format!(
                "- [{}] [{}] {}（{}）\n",
                iss.id,
                iss.category.label_zh(),
                iss.title,
                loc
            ));
            if !iss.fix_action.trim().is_empty() {
                out.push_str(&format!("  修改建议：{}\n", iss.fix_action.trim()));
            }
        }
    }

    out.trim_end().to_string()
}

fn load_entry_rgba(vault_root: &Path, entry: &RevisionEntry) -> Option<RgbaImage> {
    if entry.asset_kind == AssetKind::Image && entry.storage_state != StorageState::MetadataOnly {
        let bp = blob_path(vault_root, &entry.sha256);
        if bp.exists() {
            if let Ok((img, _)) = ImageHandler::decode_to_rgba(&entry.rel_path, &bp) {
                return Some(img.to_rgba8());
            }
        }
    }
    if let Some(pk) = &entry.preview_key {
        if let Some(p) = existing_preview_path(vault_root, pk) {
            if let Ok((img, _)) = ImageHandler::decode_to_rgba("preview.png", &p) {
                return Some(img.to_rgba8());
            }
        }
    }
    None
}

fn fill_checkerboard(canvas: &mut RgbaImage, rx: u32, ry: u32, rw: u32, rh: u32, tile: u32) {
    let c1 = Rgba([30u8, 35, 44, 255]);
    let c2 = Rgba([42u8, 49, 61, 255]);
    let (cw, ch) = canvas.dimensions();
    let x_end = (rx + rw).min(cw);
    let y_end = (ry + rh).min(ch);
    for y in ry..y_end {
        for x in rx..x_end {
            let checker = (((x - rx) / tile) + ((y - ry) / tile)) % 2 == 0;
            canvas.put_pixel(x, y, if checker { c1 } else { c2 });
        }
    }
}

fn blend_rgba(dst: Rgba<u8>, src: Rgba<u8>) -> Rgba<u8> {
    let sa = src[3] as u32;
    if sa == 0 {
        return dst;
    }
    if sa == 255 {
        return src;
    }
    let inv = 255 - sa;
    let r = (src[0] as u32 * sa + dst[0] as u32 * inv + 127) / 255;
    let g = (src[1] as u32 * sa + dst[1] as u32 * inv + 127) / 255;
    let b = (src[2] as u32 * sa + dst[2] as u32 * inv + 127) / 255;
    Rgba([r as u8, g as u8, b as u8, 255])
}

fn composite_image_onto_canvas(canvas: &mut RgbaImage, img: &RgbaImage, ox: u32, oy: u32) {
    let (cw, ch) = canvas.dimensions();
    let (iw, ih) = img.dimensions();
    for y in 0..ih {
        let dy = oy + y;
        if dy >= ch {
            break;
        }
        for x in 0..iw {
            let dx = ox + x;
            if dx >= cw {
                break;
            }
            let src = *img.get_pixel(x, y);
            let dst = *canvas.get_pixel(dx, dy);
            canvas.put_pixel(dx, dy, blend_rgba(dst, src));
        }
    }
}

fn tint_rect(canvas: &mut RgbaImage, rx: u32, ry: u32, rw: u32, rh: u32, color: Rgba<u8>) {
    let (cw, ch) = canvas.dimensions();
    let x_end = rx.saturating_add(rw).min(cw);
    let y_end = ry.saturating_add(rh).min(ch);
    for y in ry.min(ch)..y_end {
        for x in rx.min(cw)..x_end {
            let dst = *canvas.get_pixel(x, y);
            canvas.put_pixel(x, y, blend_rgba(dst, color));
        }
    }
}

fn render_svg_overlay_onto_canvas(canvas: &mut RgbaImage, svg_markup: &str) {
    let (w, h) = canvas.dimensions();
    let mut opt = resvg::usvg::Options::default();
    opt.fontdb = shared_fontdb();
    opt.font_family = "Microsoft YaHei".to_string();

    let Ok(tree) = resvg::usvg::Tree::from_str(svg_markup, &opt) else {
        return;
    };
    let Some(mut pixmap) = resvg::tiny_skia::Pixmap::new(w, h) else {
        return;
    };
    resvg::render(&tree, resvg::tiny_skia::Transform::identity(), &mut pixmap.as_mut());

    // tiny_skia produces premultiplied RGBA; composite cleanly onto opaque canvas
    let data = pixmap.data();
    for y in 0..h {
        let row_off = (y as usize) * (w as usize) * 4;
        for x in 0..w {
            let idx = row_off + (x as usize) * 4;
            let sa = data[idx + 3] as u32;
            if sa == 0 {
                continue;
            }
            let dst = *canvas.get_pixel(x, y);
            let inv = 255 - sa;
            let r = (data[idx] as u32 + (dst[0] as u32 * inv + 127) / 255).min(255) as u8;
            let g = (data[idx + 1] as u32 + (dst[1] as u32 * inv + 127) / 255).min(255) as u8;
            let b = (data[idx + 2] as u32 + (dst[2] as u32 * inv + 127) / 255).min(255) as u8;
            canvas.put_pixel(x, y, Rgba([r, g, b, 255]));
        }
    }
}

fn is_fullscreen_box(b: &NormalizedBBox) -> bool {
    b.w >= 0.94 && b.h >= 0.94
}

fn append_bbox_svg(
    svg: &mut String,
    boxes: &[NormalizedBBox],
    img_x: u32,
    img_y: u32,
    disp_w: u32,
    disp_h: u32,
    stroke_hex: &str,
    default_prefix: &str,
) {
    let max_right = (img_x + disp_w) as f32 - 4.0;
    for (idx, b) in boxes.iter().enumerate() {
        if b.w <= 0.002 || b.h <= 0.002 {
            continue;
        }

        if is_fullscreen_box(b) {
            let inset = 8.0f32;
            let rx = img_x as f32 + inset;
            let ry = img_y as f32 + inset;
            let rw = (disp_w as f32 - inset * 2.0).max(24.0);
            let rh = (disp_h as f32 - inset * 2.0).max(24.0);
            svg.push_str(&format!(
                "<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" rx=\"6\" fill=\"{}\" fill-opacity=\"0.06\" stroke=\"{}\" stroke-width=\"3\" stroke-dasharray=\"10,6\"/>",
                rx, ry, rw, rh, stroke_hex, stroke_hex
            ));
            let tag_text = if b.label.trim().is_empty() {
                format!("{} 全屏区域", default_prefix)
            } else {
                format!("{} 全屏：{}", default_prefix, truncate_str(b.label.trim(), 24))
            };
            let char_w = 13.0f32;
            let pill_w = (tag_text.chars().count() as f32 * char_w + 20.0)
                .clamp(120.0, (disp_w as f32 - 28.0).max(120.0));
            let pill_h = 26.0f32;
            let pill_x = (img_x as f32 + (disp_w as f32 - pill_w) * 0.5).max(img_x as f32 + 12.0);
            let pill_y = img_y as f32 + 14.0;
            svg.push_str(&format!(
                "<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" rx=\"5\" fill=\"{}\" fill-opacity=\"0.92\"/>",
                pill_x, pill_y, pill_w, pill_h, stroke_hex
            ));
            svg.push_str(&format!(
                "<text x=\"{:.1}\" y=\"{:.1}\" fill=\"#FFFFFF\" font-size=\"12.5\" font-weight=\"700\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
                pill_x + 10.0,
                pill_y + 17.5,
                escape_xml(&tag_text)
            ));
            continue;
        }

        let x0 = b.x.clamp(0.0, 0.99);
        let y0 = b.y.clamp(0.0, 0.99);
        let bw = b.w.clamp(0.01, 1.0 - x0);
        let bh = b.h.clamp(0.01, 1.0 - y0);

        let rx = img_x as f32 + x0 * disp_w as f32;
        let ry = img_y as f32 + y0 * disp_h as f32;
        let rw = (bw * disp_w as f32).max(16.0);
        let rh = (bh * disp_h as f32).max(16.0);

        svg.push_str(&format!(
            "<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" rx=\"4\" fill=\"{}\" fill-opacity=\"0.14\" stroke=\"{}\" stroke-width=\"3\"/>",
            rx, ry, rw, rh, stroke_hex, stroke_hex
        ));

        let tag_text = if b.label.trim().is_empty() {
            format!("{} #{}", default_prefix, idx + 1)
        } else {
            format!("{} {}", default_prefix, truncate_str(b.label.trim(), 18))
        };
        let char_w = 13.0f32;
        let pill_w = (tag_text.chars().count() as f32 * char_w + 16.0).clamp(52.0, 320.0);
        let pill_h = 22.0f32;
        let pill_y = if ry >= pill_h + 4.0 { ry - pill_h - 2.0 } else { ry + 4.0 };
        let pill_x = rx.min((max_right - pill_w).max(4.0)).max(4.0);

        svg.push_str(&format!(
            "<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" rx=\"4\" fill=\"{}\"/>",
            pill_x, pill_y, pill_w, pill_h, stroke_hex
        ));
        svg.push_str(&format!(
            "<text x=\"{:.1}\" y=\"{:.1}\" fill=\"#FFFFFF\" font-size=\"12\" font-weight=\"700\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
            pill_x + 7.0,
            pill_y + 15.5,
            escape_xml(&tag_text)
        ));
    }
}

// ---------------------------------------------------------------------------
// Deterministic Reference Bounding-Box Refinement (OCR + Pixel + Template Match)
// ---------------------------------------------------------------------------

fn bbox_iou(a: (f32, f32, f32, f32), b: (f32, f32, f32, f32)) -> f32 {
    let ix1 = a.0.max(b.0);
    let iy1 = a.1.max(b.1);
    let ix2 = (a.0 + a.2).min(b.0 + b.2);
    let iy2 = (a.1 + a.3).min(b.1 + b.3);
    let iw = (ix2 - ix1).max(0.0);
    let ih = (iy2 - iy1).max(0.0);
    let inter = iw * ih;
    let union = (a.2 * a.3) + (b.2 * b.3) - inter;
    if union <= 1e-6 { 0.0 } else { inter / union }
}

fn center_dist(a: (f32, f32, f32, f32), b: (f32, f32, f32, f32)) -> f32 {
    let ax = a.0 + a.2 * 0.5;
    let ay = a.1 + a.3 * 0.5;
    let bx = b.0 + b.2 * 0.5;
    let by = b.1 + b.3 * 0.5;
    ((ax - bx).powi(2) + (ay - by).powi(2)).sqrt()
}

fn normalize_text_for_match(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '「' | '」' | '『' | '』' | '“' | '”' | '"' | '\'' | ':' | '：' | '（' | '）' | '(' | ')' | '·'))
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Extract quoted text snippets (`「...」`, `“...”`, `"..."`) and explicit `Lv.N` level anchors.
fn extract_anchor_phrases(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let pairs = [('「', '」'), ('『', '』'), ('“', '”'), ('"', '"')];
    let chars: Vec<char> = text.chars().collect();
    for (open, close) in pairs {
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == open {
                if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == close) {
                    let seg: String = chars[i + 1..i + 1 + rel_end].iter().collect();
                    let trimmed = seg.trim();
                    let len = trimmed.chars().count();
                    if (2..=14).contains(&len)
                        && !trimmed.ends_with(".png")
                        && !trimmed.ends_with(".jpg")
                        && !trimmed.contains('/')
                        && !out.iter().any(|x| x == trimmed)
                    {
                        out.push(trimmed.to_string());
                    }
                    i += rel_end + 2;
                    continue;
                }
            }
            i += 1;
        }
    }
    // Also detect explicit `Lv.1` .. `Lv.9` anchors (e.g. "各等级标题（Lv.1~Lv.4）左侧")
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for idx in 0..bytes.len().saturating_sub(3) {
        if &bytes[idx..idx + 3] == b"lv." && bytes[idx + 3].is_ascii_digit() {
            let token = format!("lv.{}", bytes[idx + 3] as char);
            if !out.iter().any(|x| x.eq_ignore_ascii_case(&token)) {
                out.push(token);
            }
        }
    }
    out
}

fn is_font_spec_label(label: &str) -> bool {
    let l = label.to_ascii_lowercase();
    ["规格", "字体", "程序字", "font", "spec", "字号", "颜色", "描边"]
        .iter()
        .any(|k| l.contains(k))
}

fn is_font_spec_ocr_line(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    [
        "px", "像素", "颜色", "色值", "描边", "发光", "渐变", "regular", "bold", "medium",
        "extrabold", "semibold", "noto", "sans", "楷書", "楷书", "無料", "解星", "加粗",
        "ffffff", "fffff", "000000",
    ]
    .iter()
    .any(|k| l.contains(k))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SideRelation {
    LeftOf,
    RightOf,
}

fn detect_side_relation(text: &str) -> Option<SideRelation> {
    if text.contains("左侧") || text.contains("左边") || text.contains("左旁") {
        Some(SideRelation::LeftOf)
    } else if text.contains("右侧") || text.contains("右边") || text.contains("右旁") {
        Some(SideRelation::RightOf)
    } else {
        None
    }
}

fn ocr_line_matches_phrase(line_text: &str, phrase: &str) -> bool {
    let ln = normalize_text_for_match(line_text);
    let pn = normalize_text_for_match(phrase);
    if pn.chars().count() < 2 || ln.is_empty() {
        return false;
    }
    if ln.contains(&pn) {
        return true;
    }
    // Handle common CJK simplified/traditional/kanji OCR confusions (e.g. 紹介 vs 绍介, 契約 vs 契约)
    let p_chars: Vec<char> = pn.chars().collect();
    if p_chars.len() >= 2 {
        let matched = p_chars.iter().filter(|&&c| ln.contains(c)).count();
        if p_chars.len() == 2 && matched == 1 && ln.chars().count() <= 4 {
            // Only accept 1/2 overlap for known kanji-simplified pairs
            let pairs = [('紹', '绍'), ('約', '约'), ('契', '契'), ('達', '达'), ('済', '济')];
            return p_chars.iter().any(|&pc| {
                pairs.iter().any(|&(a, b)| {
                    (pc == a && ln.contains(b)) || (pc == b && ln.contains(a))
                })
            });
        }
        if p_chars.len() >= 3 && matched * 3 >= p_chars.len() * 2 {
            return true;
        }
    }
    false
}

/// Refine a font-spec callout box by snapping to the contiguous cluster of OCR font-spec lines nearby.
fn try_snap_font_spec_box(
    b: &NormalizedBBox,
    detail: &str,
    ocr_lines: &[OcrTextLine],
) -> Option<(f32, f32, f32, f32)> {
    let orig = (b.x, b.y, b.w, b.h);
    let detail_lower = detail.to_ascii_lowercase();

    // Collect nearby OCR lines that look like font specification metadata
    let mut candidates: Vec<&OcrTextLine> = ocr_lines
        .iter()
        .filter(|l| {
            let rect = (l.x, l.y, l.w, l.h);
            let dx = ((l.x + l.w * 0.5) - (b.x + b.w * 0.5)).abs();
            let dy = ((l.y + l.h * 0.5) - (b.y + b.h * 0.5)).abs();
            if dx > 0.14 || dy > 0.14 {
                return false;
            }
            if !is_font_spec_ocr_line(&l.text) {
                return false;
            }
            // Prefer lines overlapping or vertically near the AI box
            bbox_iou(orig, rect) > 0.0 || center_dist(orig, rect) <= 0.14
        })
        .collect();

    if candidates.is_empty() {
        return None;
    }

    // Pick seed line closest to AI box center (with bonus if its token appears in detail, e.g. "46px" / "ffffff")
    candidates.sort_by(|a, b_ln| {
        let bonus = |t: &str| -> f32 {
            let tl = t.to_ascii_lowercase();
            if (tl.contains("46") && detail_lower.contains("46"))
                || (tl.contains("px") && detail_lower.contains("px"))
                || (tl.contains("regular") && detail_lower.contains("regular"))
                || (tl.contains("ffff") && detail_lower.contains("ffff"))
            {
                -0.03
            } else {
                0.0
            }
        };
        let da = center_dist(orig, (a.x, a.y, a.w, a.h)) + bonus(&a.text);
        let db = center_dist(orig, (b_ln.x, b_ln.y, b_ln.w, b_ln.h)) + bonus(&b_ln.text);
        da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
    });

    let seed = candidates[0];
    let mut cluster: Vec<&OcrTextLine> = vec![seed];
    // Expand vertically to adjacent left-aligned font-spec lines
    let mut changed = true;
    while changed {
        changed = false;
        let min_y = cluster.iter().map(|l| l.y).fold(f32::INFINITY, f32::min);
        let max_y = cluster
            .iter()
            .map(|l| l.y + l.h)
            .fold(f32::NEG_INFINITY, f32::max);
        let base_x = seed.x;
        for &cand in &candidates {
            if cluster.iter().any(|c| std::ptr::eq(*c, cand)) {
                continue;
            }
            let x_aligned = (cand.x - base_x).abs() <= 0.035;
            let y_close = cand.y <= max_y + 0.018 && (cand.y + cand.h) >= min_y - 0.018;
            if x_aligned && y_close {
                cluster.push(cand);
                changed = true;
            }
        }
    }

    let x1 = cluster.iter().map(|l| l.x).fold(f32::INFINITY, f32::min);
    let y1 = cluster.iter().map(|l| l.y).fold(f32::INFINITY, f32::min);
    let x2 = cluster
        .iter()
        .map(|l| l.x + l.w)
        .fold(f32::NEG_INFINITY, f32::max);
    let y2 = cluster
        .iter()
        .map(|l| l.y + l.h)
        .fold(f32::NEG_INFINITY, f32::max);

    let pad_x = 0.006f32;
    let pad_y = 0.005f32;
    let nx = (x1 - pad_x).clamp(0.0, 0.98);
    let ny = (y1 - pad_y).clamp(0.0, 0.98);
    let nw = ((x2 + pad_x) - nx).clamp(0.015, 1.0 - nx);
    let nh = ((y2 + pad_y) - ny).clamp(0.012, 1.0 - ny);
    Some((nx, ny, nw, nh))
}

/// Scan `ref_rgba` horizontally on the left or right of an OCR text line to find a compact icon blob.
fn find_adjacent_icon_box_in_pixels(
    ref_rgba: &RgbaImage,
    anchor: &OcrTextLine,
    side: SideRelation,
    hint_box: &NormalizedBBox,
) -> Option<(f32, f32, f32, f32)> {
    let (rw, rh) = ref_rgba.dimensions();
    if rw < 64 || rh < 64 {
        return None;
    }

    let ax1 = (anchor.x * rw as f32).floor().max(0.0) as i32;
    let ay1 = (anchor.y * rh as f32).floor().max(0.0) as i32;
    let ax2 = ((anchor.x + anchor.w) * rw as f32).ceil().min(rw as f32) as i32;
    let ay2 = ((anchor.y + anchor.h) * rh as f32).ceil().min(rh as f32) as i32;
    let ah = (ay2 - ay1).max(10);

    let band_pad_y = (ah / 3).max(4);
    let by1 = (ay1 - band_pad_y).max(0) as u32;
    let by2 = (ay2 + band_pad_y).min(rh as i32) as u32;
    if by2 <= by1 + 4 {
        return None;
    }

    // Search span covers both just outside the OCR line AND inside the anchor's leading/trailing edge
    // (because OCR engines sometimes group a small bullet icon + text into one wide line box).
    let ext_w = (ah as f32 * 2.0).max(hint_box.w * rw as f32 * 1.2).ceil() as i32;
    let (sx1, sx2) = match side {
        SideRelation::LeftOf => ((ax1 - ext_w).max(0) as u32, ax2.min(rw as i32) as u32),
        SideRelation::RightOf => (ax1.max(0) as u32, (ax2 + ext_w).min(rw as i32) as u32),
    };
    if sx2 <= sx1 + 8 {
        return None;
    }

    // Per-column local background RGB from the top & bottom margin rows at each column x:
    // vertical borders/frames have ~0 delta against their own top/bottom border pixels, while
    // horizontal header bars also cancel out cleanly—leaving only isolated icons and text strokes.
    let span_w = (sx2 - sx1) as usize;
    let mut col_bg: Vec<[i32; 3]> = Vec::with_capacity(span_w);
    for x in sx1..sx2 {
        let p_top = ref_rgba.get_pixel(x, by1);
        let p_bot = ref_rgba.get_pixel(x, by2 - 1);
        col_bg.push([
            (p_top[0] as i32 + p_bot[0] as i32) / 2,
            (p_top[1] as i32 + p_bot[1] as i32) / 2,
            (p_top[2] as i32 + p_bot[2] as i32) / 2,
        ]);
    }

    // Build per-column foreground density within the inner text height band
    let iy1 = (ay1 - 2).max(by1 as i32) as u32;
    let iy2 = (ay2 + 2).min(by2 as i32) as u32;
    let mut col_active = vec![false; span_w];
    for (ci, x) in (sx1..sx2).enumerate() {
        let bg = col_bg[ci];
        let mut fg_px = 0u32;
        for y in iy1..iy2 {
            let p = ref_rgba.get_pixel(x, y);
            let dist = (p[0] as i32 - bg[0]).abs()
                + (p[1] as i32 - bg[1]).abs()
                + (p[2] as i32 - bg[2]).abs();
            if dist >= 95 {
                fg_px += 1;
            }
        }
        if fg_px >= 2 {
            col_active[ci] = true;
        }
    }

    // Extract connected horizontal foreground segments (bridging tiny 1px gaps inside strokes)
    let mut segs: Vec<(u32, u32)> = Vec::new();
    let mut i = 0usize;
    while i < span_w {
        if col_active[i] {
            let start = i;
            let mut end = i;
            while end + 1 < span_w {
                if col_active[end + 1] {
                    end += 1;
                } else if end + 2 < span_w && col_active[end + 2] {
                    end += 2;
                } else {
                    break;
                }
            }
            segs.push((sx1 + start as u32, sx1 + end as u32));
            i = end + 1;
        } else {
            i += 1;
        }
    }

    if segs.is_empty() {
        return None;
    }

    let min_icon_w = (ah as f32 * 0.45).max(8.0) as u32;
    let max_icon_w = (ah as f32 * 1.85).max(20.0) as u32;

    // Pick the compact icon segment closest to the text on the requested side
    let chosen: Option<(u32, u32)> = match side {
        SideRelation::LeftOf => {
            // Case 1: a compact segment strictly left of ax1 (classic separate icon left of OCR box)
            let outside = segs
                .iter()
                .rev()
                .find(|&&(s0, s1)| {
                    let sw = s1 - s0 + 1;
                    s1 <= (ax1 as u32).saturating_add(4)
                        && sw >= min_icon_w
                        && sw <= max_icon_w
                        && (ax1 as u32).saturating_sub(s1) <= (ah as u32 * 2)
                })
                .copied();
            if outside.is_some() {
                outside
            } else if segs.len() >= 2 {
                // Case 2: OCR grouped `[icon] [gap>=3px] [text]` inside [ax1..ax2] — take the leftmost compact segment!
                let (s0, s1) = segs[0];
                let (n0, _) = segs[1];
                let sw = s1 - s0 + 1;
                let gap = n0.saturating_sub(s1);
                if sw >= min_icon_w && sw <= max_icon_w && gap >= 3 {
                    Some((s0, s1))
                } else {
                    None
                }
            } else {
                None
            }
        }
        SideRelation::RightOf => {
            let outside = segs
                .iter()
                .find(|&&(s0, s1)| {
                    let sw = s1 - s0 + 1;
                    s0 + 4 >= ax2 as u32
                        && sw >= min_icon_w
                        && sw <= max_icon_w
                        && s0.saturating_sub(ax2 as u32) <= (ah as u32 * 2)
                })
                .copied();
            if outside.is_some() {
                outside
            } else if segs.len() >= 2 {
                let (s0, s1) = *segs.last().unwrap();
                let (_, p1) = segs[segs.len() - 2];
                let sw = s1 - s0 + 1;
                let gap = s0.saturating_sub(p1);
                if sw >= min_icon_w && sw <= max_icon_w && gap >= 3 {
                    Some((s0, s1))
                } else {
                    None
                }
            } else {
                None
            }
        }
    };

    let (ix0, ix1) = chosen?;
    // Measure tight vertical bounds of foreground pixels in [ix0..=ix1]
    let mut min_y = by2;
    let mut max_y = by1;
    for y in by1..by2 {
        for x in ix0..=ix1 {
            let bg = col_bg[(x - sx1) as usize];
            let p = ref_rgba.get_pixel(x, y);
            let dist = (p[0] as i32 - bg[0]).abs()
                + (p[1] as i32 - bg[1]).abs()
                + (p[2] as i32 - bg[2]).abs();
            if dist >= 95 {
                min_y = min_y.min(y);
                max_y = max_y.max(y);
            }
        }
    }
    if max_y <= min_y + 4 {
        return None;
    }

    let pad = 4.0f32;
    let nx = ((ix0 as f32 - pad) / rw as f32).clamp(0.0, 0.99);
    let ny = ((min_y as f32 - pad) / rh as f32).clamp(0.0, 0.99);
    let nw = (((ix1 - ix0 + 1) as f32 + pad * 2.0) / rw as f32).clamp(0.01, 1.0 - nx);
    let nh = (((max_y - min_y + 1) as f32 + pad * 2.0) / rh as f32).clamp(0.01, 1.0 - ny);
    Some((nx, ny, nw, nh))
}

/// Local multi-scale alpha-masked template matching to snap a drifted box onto an existing slice inside `ref_rgba`.
fn try_template_match_slice_in_ref(
    ref_rgba: &RgbaImage,
    target_rgba: &RgbaImage,
    hint: &NormalizedBBox,
) -> Option<(f32, f32, f32, f32)> {
    let (rw, rh) = ref_rgba.dimensions();
    let (sw, sh) = target_rgba.dimensions();
    if rw < 64 || rh < 64 || sw < 12 || sh < 12 {
        return None;
    }

    // Downscale reference so its long edge is ~540px for <15ms search
    let down_scale = (540.0 / rw.max(rh) as f32).min(0.5);
    let rdw = ((rw as f32 * down_scale).round() as u32).max(32);
    let rdh = ((rh as f32 * down_scale).round() as u32).max(32);
    let ref_small = DynamicImage::ImageRgba8(ref_rgba.clone())
        .resize_exact(rdw, rdh, FilterType::Triangle)
        .to_rgba8();

    // Candidate scales of target_rgba relative to full-res ref_rgba
    let mut scales: Vec<f32> = Vec::new();
    let est_w = (hint.w * rw as f32) / sw as f32;
    let est_h = (hint.h * rh as f32) / sh as f32;
    let est = (est_w + est_h) * 0.5;
    if (0.25..=1.25).contains(&est) {
        scales.push(est);
    }
    if (rw as f32 / rh as f32) < 0.75 {
        // Portrait 1:1 mockup (e.g. 1080x2400)
        scales.push(1.0);
    } else {
        // Landscape annotation sheet containing a scaled-down phone preview (~50%-65%)
        scales.extend([0.50, 0.556, 0.60, 0.65]);
    }
    scales.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    scales.dedup_by(|a, b| (*a - *b).abs() < 0.04);

    let hint_cx = (hint.x + hint.w * 0.5) * rdw as f32;
    let hint_cy = (hint.y + hint.h * 0.5) * rdh as f32;
    let win_dx = (0.14 * rdw as f32).max(24.0);
    let win_dy = (0.20 * rdh as f32).max(32.0);

    let mut global_best: Option<(f32, f32, f32, f32, f32)> = None; // (mae, nx, ny, nw, nh)
    let mut orig_pos_mae: f32 = 999.0;

    for scale in scales {
        let tw = ((sw as f32 * scale * down_scale).round() as u32).max(6);
        let th = ((sh as f32 * scale * down_scale).round() as u32).max(6);
        if tw >= rdw || th >= rdh {
            continue;
        }
        let tpl = DynamicImage::ImageRgba8(target_rgba.clone())
            .resize_exact(tw, th, FilterType::Triangle)
            .to_rgba8();

        // Collect sampled opaque pixels (up to ~240 samples for speed)
        let stride = ((tw * th) / 240).max(1) as usize;
        let mut samples: Vec<(u32, u32, u8, u8, u8)> = Vec::new();
        for (idx, (x, y, px)) in tpl.enumerate_pixels().enumerate() {
            if idx % stride == 0 && px[3] >= 180 {
                samples.push((x, y, px[0], px[1], px[2]));
            }
        }
        if samples.len() < 12 {
            continue;
        }

        let eval_at = |ox: u32, oy: u32| -> f32 {
            let mut sum = 0u32;
            for &(sx, sy, sr, sg, sb) in &samples {
                let rp = ref_small.get_pixel(ox + sx, oy + sy);
                sum += sr.abs_diff(rp[0]) as u32
                    + sg.abs_diff(rp[1]) as u32
                    + sb.abs_diff(rp[2]) as u32;
            }
            sum as f32 / (samples.len() as f32 * 3.0)
        };

        // Measure MAE at the AI's original hint center for comparison
        let orig_ox = ((hint_cx - tw as f32 * 0.5).round() as i32)
            .clamp(0, (rdw - tw) as i32) as u32;
        let orig_oy = ((hint_cy - th as f32 * 0.5).round() as i32)
            .clamp(0, (rdh - th) as i32) as u32;
        orig_pos_mae = orig_pos_mae.min(eval_at(orig_ox, orig_oy));

        let x_min = ((hint_cx - win_dx - tw as f32 * 0.5).floor() as i32).max(0) as u32;
        let x_max = ((hint_cx + win_dx - tw as f32 * 0.5).ceil() as i32)
            .clamp(0, (rdw - tw) as i32) as u32;
        let y_min = ((hint_cy - win_dy - th as f32 * 0.5).floor() as i32).max(0) as u32;
        let y_max = ((hint_cy + win_dy - th as f32 * 0.5).ceil() as i32)
            .clamp(0, (rdh - th) as i32) as u32;

        // Coarse pass (step 2) + fine 1px refinement around best
        let mut best_local = (f32::INFINITY, orig_ox, orig_oy);
        for oy in (y_min..=y_max).step_by(2) {
            for ox in (x_min..=x_max).step_by(2) {
                let mae = eval_at(ox, oy);
                if mae < best_local.0 {
                    best_local = (mae, ox, oy);
                }
            }
        }
        let fx0 = best_local.1.saturating_sub(2).max(x_min);
        let fx1 = (best_local.1 + 2).min(x_max);
        let fy0 = best_local.2.saturating_sub(2).max(y_min);
        let fy1 = (best_local.2 + 2).min(y_max);
        for oy in fy0..=fy1 {
            for ox in fx0..=fx1 {
                let mae = eval_at(ox, oy);
                if mae < best_local.0 {
                    best_local = (mae, ox, oy);
                }
            }
        }

        let nx = (best_local.1 as f32 / rdw as f32).clamp(0.0, 0.99);
        let ny = (best_local.2 as f32 / rdh as f32).clamp(0.0, 0.99);
        let nw = (tw as f32 / rdw as f32).clamp(0.01, 1.0 - nx);
        let nh = (th as f32 / rdh as f32).clamp(0.01, 1.0 - ny);
        if global_best.map(|g| best_local.0 < g.0).unwrap_or(true) {
            global_best = Some((best_local.0, nx, ny, nw, nh));
        }
    }

    let (best_mae, nx, ny, nw, nh) = global_best?;
    // Only snap when the template match is genuinely confident and improves upon the AI's original box
    if best_mae < 44.0 && (orig_pos_mae - best_mae >= 6.0 || orig_pos_mae > 50.0) {
        Some((nx, ny, nw, nh))
    } else {
        None
    }
}

/// Refine drifted `reference_boxes` for a single issue using OCR anchors, local pixel contrast, and slice template matching.
pub(crate) fn refine_issue_reference_boxes(
    issue: &mut DirectoryReviewIssue,
    ref_rgba: &RgbaImage,
    target_rgba: Option<&RgbaImage>,
    ocr_opt: Option<&OcrImageResult>,
) {
    if issue.category == ReviewIssueCategory::NamingTypo || issue.reference_boxes.is_empty() {
        return;
    }

    let combined_text = format!("{} {} {}", issue.title, issue.detail, issue.fix_action);
    let anchors = extract_anchor_phrases(&combined_text);
    let global_side = detect_side_relation(&combined_text);
    let ocr_lines: &[OcrTextLine] = ocr_opt.map(|o| o.lines.as_slice()).unwrap_or(&[]);

    for b in &mut issue.reference_boxes {
        if is_fullscreen_box(b) || b.w <= 0.002 || b.h <= 0.002 {
            continue;
        }
        let orig = (b.x, b.y, b.w, b.h);

        // 1. Font-spec callout boxes -> snap tightly to nearby OCR font-spec line cluster
        if !ocr_lines.is_empty() && is_font_spec_label(&b.label) {
            if let Some((nx, ny, nw, nh)) = try_snap_font_spec_box(b, &issue.detail, ocr_lines) {
                b.x = nx;
                b.y = ny;
                b.w = nw;
                b.h = nh;
                continue;
            }
        }

        // 2. OCR text-anchor snapping (both directional icon-beside-text and direct quoted text)
        if !ocr_lines.is_empty() {
            let label_anchors = extract_anchor_phrases(&b.label);
            let search_phrases: Vec<&String> = label_anchors.iter().chain(anchors.iter()).collect();
            let side = detect_side_relation(&b.label).or(global_side);

            let best_anchor: Option<&OcrTextLine> = search_phrases
                .iter()
                .flat_map(|phrase| {
                    ocr_lines.iter().filter(move |ln| {
                        ocr_line_matches_phrase(&ln.text, phrase)
                            && center_dist(orig, (ln.x, ln.y, ln.w, ln.h)) <= 0.22
                    })
                })
                .min_by(|a, b_ln| {
                    let da = center_dist(orig, (a.x, a.y, a.w, a.h));
                    let db = center_dist(orig, (b_ln.x, b_ln.y, b_ln.w, b_ln.h));
                    da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
                });

            if let Some(anchor_line) = best_anchor {
                if let Some(rel_side) = side {
                    // Icon to the left/right of anchor text (e.g. sakura icon left of "Lv.1" or "紹介")
                    if let Some((nx, ny, nw, nh)) =
                        find_adjacent_icon_box_in_pixels(ref_rgba, anchor_line, rel_side, b)
                    {
                        b.x = nx;
                        b.y = ny;
                        b.w = nw;
                        b.h = nh;
                        continue;
                    }
                } else {
                    // Direct text target (e.g. 「使用中」 badge or 「已完成结契」 art text)
                    let a_rect = (anchor_line.x, anchor_line.y, anchor_line.w, anchor_line.h);
                    let iou = bbox_iou(orig, a_rect);
                    // Only intervene when the AI box missed or barely overlapped the matched text
                    if iou < 0.12 {
                        let pad_x = if target_rgba.is_some() {
                            (anchor_line.w * 0.75).clamp(0.008, 0.025)
                        } else {
                            (anchor_line.w * 0.15).clamp(0.006, 0.02)
                        };
                        let pad_y = if target_rgba.is_some() {
                            (anchor_line.h * 0.45).clamp(0.008, 0.03)
                        } else {
                            (anchor_line.h * 0.18).clamp(0.006, 0.02)
                        };
                        let nx = (anchor_line.x - pad_x).clamp(0.0, 0.98);
                        let ny = (anchor_line.y - pad_y).clamp(0.0, 0.98);
                        let nw = ((anchor_line.w + pad_x * 2.0)).clamp(0.015, 1.0 - nx);
                        let nh = ((anchor_line.h + pad_y * 2.0)).clamp(0.015, 1.0 - ny);
                        b.x = nx;
                        b.y = ny;
                        b.w = nw;
                        b.h = nh;
                        continue;
                    }
                }
            }
        }

        // 3. Local multi-scale alpha-masked template matching when we have the actual slice pixels
        if let Some(t_rgba) = target_rgba {
            if !is_font_spec_label(&b.label) {
                if let Some((nx, ny, nw, nh)) = try_template_match_slice_in_ref(ref_rgba, t_rgba, b)
                {
                    b.x = nx;
                    b.y = ny;
                    b.w = nw;
                    b.h = nh;
                }
            }
        }
    }
}

fn load_ocr_for_ref_entry(
    vault_root: &Path,
    ref_entry: &RevisionEntry,
    memo: &mut HashMap<String, Option<OcrImageResult>>,
) -> Option<OcrImageResult> {
    if let Some(cached) = memo.get(&ref_entry.sha256) {
        return cached.clone();
    }

    let app_cfg = load_global_config().ok();
    let ocr_cfg = app_cfg
        .as_ref()
        .map(|c| c.agent_review.ocr.clone())
        .unwrap_or_default();

    // 1. Fast path: read existing SQLite ocr_cache (never triggers inference if already cached)
    let db_path = vault_root.join("vault.db");
    if db_path.is_file() {
        if let Ok(db) = Database::open_fast(&db_path) {
            let preferred_key = ocr_cfg.variant.engine_key();
            let mut try_keys: Vec<&str> = vec![preferred_key, "pp-ocrv5-server", "pp-ocrv5-mobile"];
            try_keys.dedup();
            for ek in try_keys {
                if let Ok(Some(mut res)) = db.get_ocr_cache(&ref_entry.sha256, ek) {
                    let min_conf = ocr_cfg.min_confidence.clamp(0.0, 1.0);
                    res.lines.retain(|l| l.confidence >= min_conf);
                    memo.insert(ref_entry.sha256.clone(), Some(res.clone()));
                    return Some(res);
                }
            }
        }
    }

    // 2. Fallback: if OCR is enabled & local models are ready, run once on the ref image and cache it
    if ocr_cfg.enabled && crate::ocr::is_ocr_ready(&ocr_cfg) {
        let bp = blob_path(vault_root, &ref_entry.sha256);
        let file_opt = if bp.is_file() {
            Some(bp)
        } else {
            ref_entry
                .preview_key
                .as_deref()
                .and_then(|pk| existing_preview_path(vault_root, pk))
        };
        if let Some(img_path) = file_opt {
            if let Ok(mut res) = crate::ocr::run_ocr_on_file(&img_path, &ocr_cfg) {
                res.sha256 = ref_entry.sha256.clone();
                if db_path.is_file() {
                    if let Ok(db) = Database::open_fast(&db_path) {
                        let _ = db.save_ocr_cache(&res);
                    }
                }
                memo.insert(ref_entry.sha256.clone(), Some(res.clone()));
                return Some(res);
            }
        }
    }

    memo.insert(ref_entry.sha256.clone(), None);
    None
}

/// Render a standalone annotated PNG for a problem slice (`annotated/slices/P0-01_xxx.png`).
pub fn render_annotated_slice_png(
    vault_root: &Path,
    entry: &RevisionEntry,
    issue: &DirectoryReviewIssue,
    metrics_opt: Option<&SlicePixelMetrics>,
    out_path: &Path,
) -> Result<bool> {
    let Some(orig_rgba) = load_entry_rgba(vault_root, entry) else {
        return Ok(false);
    };
    let (orig_w, orig_h) = orig_rgba.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Ok(false);
    }

    // Compute pixel metrics on the fly when needed for deterministic overlays
    let computed_metrics = if metrics_opt.is_none()
        && matches!(
            issue.pixel_overlay.as_str(),
            "edge_0px" | "alpha_leak" | "transparent_waste"
        ) {
        let bp = blob_path(vault_root, &entry.sha256);
        if bp.exists() {
            analyze_image_pixels(&entry.rel_path, &bp)
        } else {
            None
        }
    } else {
        None
    };
    let metrics = metrics_opt.or(computed_metrics.as_ref());

    // Scale display image: downscale huge slices (cap 1400px), upscale tiny icons (<= 96px) by 2x-3x
    let max_dim = orig_w.max(orig_h);
    let (disp_rgba, scale_note): (RgbaImage, String) = if max_dim > 1400 {
        let dyn_img = DynamicImage::ImageRgba8(orig_rgba.clone());
        let resized = dyn_img.resize(1400, 1400, FilterType::Triangle).to_rgba8();
        (resized, "缩略预览".to_string())
    } else if max_dim <= 64 {
        let dyn_img = DynamicImage::ImageRgba8(orig_rgba.clone());
        let resized = dyn_img
            .resize_exact(orig_w * 3, orig_h * 3, FilterType::Nearest)
            .to_rgba8();
        (resized, "3× 像素放大".to_string())
    } else if max_dim <= 120 {
        let dyn_img = DynamicImage::ImageRgba8(orig_rgba.clone());
        let resized = dyn_img
            .resize_exact(orig_w * 2, orig_h * 2, FilterType::Nearest)
            .to_rgba8();
        (resized, "2× 像素放大".to_string())
    } else {
        (orig_rgba.clone(), "1:1".to_string())
    };
    let (disp_w, disp_h) = disp_rgba.dimensions();

    let pad = 28u32;
    let footer_h = 74u32;
    let stage_w = (disp_w + pad * 2).max(620);
    let stage_h = (disp_h + pad * 2).max(200);
    let canvas_w = stage_w;
    let canvas_h = stage_h + footer_h;

    let mut canvas = RgbaImage::from_pixel(canvas_w, canvas_h, Rgba([18, 21, 28, 255]));
    let img_x = (stage_w - disp_w) / 2;
    let img_y = (stage_h - disp_h) / 2;

    // 1. Dark checkerboard behind the image bounds so white/transparent UI slices are unmistakable
    fill_checkerboard(&mut canvas, img_x, img_y, disp_w, disp_h, 12);

    // 2. Composite the slice pixels
    composite_image_onto_canvas(&mut canvas, &disp_rgba, img_x, img_y);

    // 3. Apply deterministic pixel overlays
    let mut extra_overlay_svg = String::new();
    let mut overlay_badge: Option<String> = None;

    match issue.pixel_overlay.as_str() {
        "alpha_leak" => {
            // Highlight every pixel with 0 < alpha < 255 in vivid magenta (#FF1EC8)
            let mut leak_count = 0u64;
            for y in 0..disp_h {
                let sy = ((y as u64 * orig_h as u64) / disp_h.max(1) as u64).min((orig_h - 1) as u64) as u32;
                for x in 0..disp_w {
                    let sx = ((x as u64 * orig_w as u64) / disp_w.max(1) as u64).min((orig_w - 1) as u64) as u32;
                    let a = orig_rgba.get_pixel(sx, sy)[3];
                    if a > 0 && a < 255 {
                        leak_count += 1;
                        let dst = *canvas.get_pixel(img_x + x, img_y + y);
                        canvas.put_pixel(
                            img_x + x,
                            img_y + y,
                            blend_rgba(dst, Rgba([255, 30, 200, 195])),
                        );
                    }
                }
            }
            let raw_cnt = metrics.map(|m| m.semi_transparent_pixels).unwrap_or(leak_count);
            overlay_badge = Some(format!("洋红高亮 = 半透明透底区域 ({} px)", raw_cnt));
        }
        "edge_0px" => {
            if let Some(m) = metrics {
                let bar = 5u32;
                let red = Rgba([239, 68, 68, 230]);
                if m.touching_top {
                    tint_rect(&mut canvas, img_x, img_y.saturating_sub(bar), disp_w, bar + 2, red);
                }
                if m.touching_bottom {
                    tint_rect(&mut canvas, img_x, img_y + disp_h - 2, disp_w, bar + 2, red);
                }
                if m.touching_left {
                    tint_rect(&mut canvas, img_x.saturating_sub(bar), img_y, bar + 2, disp_h, red);
                }
                if m.touching_right {
                    tint_rect(&mut canvas, img_x + disp_w - 2, img_y, bar + 2, disp_h, red);
                }
                overlay_badge = Some(format!("红条 = 0px 贴边侧（{}）", m.touching_edges_label()));
            }
        }
        "transparent_waste" => {
            if let Some(m) = metrics {
                if let Some((bx0, by0, bx1, by1)) = m.tight_bbox {
                    let sx = disp_w as f32 / orig_w as f32;
                    let sy = disp_h as f32 / orig_h as f32;
                    let tx0 = (bx0 as f32 * sx).floor() as u32;
                    let ty0 = (by0 as f32 * sy).floor() as u32;
                    let tx1 = (((bx1 + 1) as f32 * sx).ceil() as u32).min(disp_w);
                    let ty1 = (((by1 + 1) as f32 * sy).ceil() as u32).min(disp_h);
                    let waste_tint = Rgba([239, 68, 68, 46]);
                    // Shade the 4 wasted transparent bands outside tight bbox
                    tint_rect(&mut canvas, img_x, img_y, disp_w, ty0, waste_tint);
                    tint_rect(&mut canvas, img_x, img_y + ty1, disp_w, disp_h.saturating_sub(ty1), waste_tint);
                    tint_rect(&mut canvas, img_x, img_y + ty0, tx0, ty1.saturating_sub(ty0), waste_tint);
                    tint_rect(
                        &mut canvas,
                        img_x + tx1,
                        img_y + ty0,
                        disp_w.saturating_sub(tx1),
                        ty1.saturating_sub(ty0),
                        waste_tint,
                    );
                    extra_overlay_svg.push_str(&format!(
                        "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"none\" stroke=\"#22C55E\" stroke-width=\"2.5\"/>",
                        img_x + tx0,
                        img_y + ty0,
                        tx1.saturating_sub(tx0).max(2),
                        ty1.saturating_sub(ty0).max(2),
                    ));
                    overlay_badge = Some(format!(
                        "绿框 = 有效内容 {}×{} · 透明浪费 {:.0}%",
                        bx1 - bx0 + 1,
                        by1 - by0 + 1,
                        m.transparent_waste_pct
                    ));
                }
            }
        }
        _ => {}
    }

    // 4. Build vector SVG overlay: canvas frame + target_boxes + overlay legend + footer bar
    let sev_hex = if issue.severity == ReviewIssueSeverity::P0 {
        "#EF4444"
    } else {
        "#F59E0B"
    };
    let sev_text = if issue.severity == ReviewIssueSeverity::P0 {
        "P0 阻断"
    } else {
        "P1 建议"
    };

    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\">",
        canvas_w, canvas_h, canvas_w, canvas_h
    );

    // Subtle canvas-boundary dashed frame around the slice
    svg.push_str(&format!(
        "<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" fill=\"none\" stroke=\"#64748B\" stroke-width=\"1.5\" stroke-dasharray=\"5,4\"/>",
        img_x as f32 - 0.5,
        img_y as f32 - 0.5,
        disp_w as f32 + 1.0,
        disp_h as f32 + 1.0
    ));

    svg.push_str(&extra_overlay_svg);

    // Draw AI/deterministic target_boxes:
    // - skip duplicate tight_bbox box if transparent_waste already drew green box
    // - skip bounding boxes for pure filename issues (naming_typo) so whole-slice amber frames don't add noise
    if issue.pixel_overlay != "transparent_waste"
        && issue.category != ReviewIssueCategory::NamingTypo
    {
        append_bbox_svg(
            &mut svg,
            &issue.target_boxes,
            img_x,
            img_y,
            disp_w,
            disp_h,
            sev_hex,
            &issue.id,
        );
    }

    // Top-right overlay legend badge if present
    if let Some(badge) = overlay_badge {
        let bw = (badge.chars().count() as f32 * 12.0 + 22.0).clamp(120.0, (canvas_w - 24) as f32);
        let bx = (canvas_w as f32 - bw - 12.0).max(12.0);
        svg.push_str(&format!(
            "<rect x=\"{:.1}\" y=\"8\" width=\"{:.1}\" height=\"22\" rx=\"5\" fill=\"#0F172A\" fill-opacity=\"0.88\" stroke=\"{}\" stroke-width=\"1\"/>",
            bx, bw, sev_hex
        ));
        svg.push_str(&format!(
            "<text x=\"{:.1}\" y=\"23\" fill=\"#F8FAFC\" font-size=\"11.5\" font-weight=\"600\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
            bx + 10.0,
            escape_xml(&badge)
        ));
    }

    // Bottom caption panel
    let fy = stage_h;
    svg.push_str(&format!(
        "<rect x=\"0\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"#0F172A\"/>",
        fy, canvas_w, footer_h
    ));
    svg.push_str(&format!(
        "<line x1=\"0\" y1=\"{}\" x2=\"{}\" y2=\"{}\" stroke=\"{}\" stroke-width=\"2\"/>",
        fy, canvas_w, fy, sev_hex
    ));
    // Severity pill
    svg.push_str(&format!(
        "<rect x=\"14\" y=\"{}\" width=\"64\" height=\"22\" rx=\"4\" fill=\"{}\"/>",
        fy + 12,
        sev_hex
    ));
    svg.push_str(&format!(
        "<text x=\"22\" y=\"{}\" fill=\"#FFFFFF\" font-size=\"12\" font-weight=\"700\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
        fy + 27,
        sev_text
    ));
    // Title
    let max_title_chars = ((canvas_w.saturating_sub(110)) / 14).max(24) as usize;
    let headline = format!("[{}] {}", issue.id, truncate_str(&issue.title, max_title_chars));
    svg.push_str(&format!(
        "<text x=\"88\" y=\"{}\" fill=\"#F8FAFC\" font-size=\"14\" font-weight=\"700\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
        fy + 28,
        escape_xml(&headline)
    ));
    // Subtitle: filename + dimensions + fix hint
    let max_sub_chars = ((canvas_w.saturating_sub(32)) / 11).max(36) as usize;
    let sub_raw = format!(
        "{} ({}×{} · {}) · {}",
        filename_of(&entry.rel_path),
        orig_w,
        orig_h,
        scale_note,
        if !issue.fix_action.trim().is_empty() {
            issue.fix_action.trim()
        } else {
            issue.detail.trim()
        }
    );
    svg.push_str(&format!(
        "<text x=\"14\" y=\"{}\" fill=\"#CBD5E1\" font-size=\"12\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
        fy + 54,
        escape_xml(&truncate_str(&sub_raw, max_sub_chars))
    ));
    svg.push_str("</svg>");

    render_svg_overlay_onto_canvas(&mut canvas, &svg);

    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent)?;
    }
    DynamicImage::ImageRgba8(canvas)
        .save_with_format(out_path, ImageFormat::Png)
        .map_err(|e| VaultError::Internal(format!("保存标注切图失败: {}", e)))?;
    Ok(true)
}

/// Render a reference/mockup sheet with all linked issue callout boxes (`annotated/missing_on_refs/ref_XX_xxx.png`).
pub fn render_annotated_reference_png(
    vault_root: &Path,
    ref_entry: &RevisionEntry,
    issues: &[&DirectoryReviewIssue],
    out_path: &Path,
) -> Result<bool> {
    let Some(orig_rgba) = load_entry_rgba(vault_root, ref_entry) else {
        return Ok(false);
    };
    let (orig_w, orig_h) = orig_rgba.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Ok(false);
    }

    let max_dim = orig_w.max(orig_h);
    let disp_rgba = if max_dim > 1600 {
        DynamicImage::ImageRgba8(orig_rgba)
            .resize(1600, 1600, FilterType::Triangle)
            .to_rgba8()
    } else {
        orig_rgba
    };
    let (disp_w, disp_h) = disp_rgba.dimensions();

    let pad = 18u32;
    let shown_lines = issues.len().min(6) as u32;
    let footer_h = 44 + shown_lines * 22 + 12;
    let canvas_w = (disp_w + pad * 2).max(680);
    let stage_h = disp_h + pad * 2;
    let canvas_h = stage_h + footer_h;

    let mut canvas = RgbaImage::from_pixel(canvas_w, canvas_h, Rgba([15, 20, 28, 255]));
    let img_x = (canvas_w - disp_w) / 2;
    let img_y = pad;
    fill_checkerboard(&mut canvas, img_x, img_y, disp_w, disp_h, 16);
    composite_image_onto_canvas(&mut canvas, &disp_rgba, img_x, img_y);

    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\">",
        canvas_w, canvas_h, canvas_w, canvas_h
    );

    for iss in issues {
        let hex = if iss.severity == ReviewIssueSeverity::P0 {
            "#EF4444"
        } else {
            "#F59E0B"
        };
        append_bbox_svg(
            &mut svg,
            &iss.reference_boxes,
            img_x,
            img_y,
            disp_w,
            disp_h,
            hex,
            &iss.id,
        );
    }

    let fy = stage_h;
    svg.push_str(&format!(
        "<rect x=\"0\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"#0F172A\"/>",
        fy, canvas_w, footer_h
    ));
    svg.push_str(&format!(
        "<line x1=\"0\" y1=\"{}\" x2=\"{}\" y2=\"{}\" stroke=\"#EF4444\" stroke-width=\"2\"/>",
        fy, canvas_w, fy
    ));
    let header_line = format!(
        "基准图标注：{} ({}×{}) · 关联 {} 项待处理问题",
        filename_of(&ref_entry.rel_path),
        orig_w,
        orig_h,
        issues.len()
    );
    svg.push_str(&format!(
        "<text x=\"16\" y=\"{}\" fill=\"#F8FAFC\" font-size=\"13.5\" font-weight=\"700\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
        fy + 26,
        escape_xml(&truncate_str(&header_line, 72))
    ));

    let max_line_chars = ((canvas_w.saturating_sub(36)) / 11).max(40) as usize;
    for (idx, iss) in issues.iter().take(6).enumerate() {
        let ly = fy + 48 + (idx as u32) * 22;
        let hex = if iss.severity == ReviewIssueSeverity::P0 {
            "#FCA5A5"
        } else {
            "#FDE68A"
        };
        let line = format!(
            "[{}] [{}] {} — {}",
            iss.id,
            iss.category.label_zh(),
            iss.title,
            if !iss.fix_action.trim().is_empty() {
                iss.fix_action.trim()
            } else {
                iss.detail.trim()
            }
        );
        svg.push_str(&format!(
            "<text x=\"16\" y=\"{}\" fill=\"{}\" font-size=\"12\" font-family=\"Microsoft YaHei, PingFang SC, SimHei, sans-serif\">{}</text>",
            ly,
            hex,
            escape_xml(&truncate_str(&line, max_line_chars))
        ));
    }

    svg.push_str("</svg>");
    render_svg_overlay_onto_canvas(&mut canvas, &svg);

    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent)?;
    }
    DynamicImage::ImageRgba8(canvas)
        .save_with_format(out_path, ImageFormat::Png)
        .map_err(|e| VaultError::Internal(format!("保存基准标注图失败: {}", e)))?;
    Ok(true)
}

#[derive(Debug, Serialize)]
struct ExportManifestJson<'a> {
    schema_version: u32,
    generated_at: String,
    project_id: &'a str,
    project_name: &'a str,
    revision_id: &'a str,
    dir_path: &'a str,
    tool: &'a str,
    model: &'a str,
    summary: &'a str,
    p0_count: usize,
    p1_count: usize,
    excluded_count: usize,
    annotated_slice_count: usize,
    annotated_ref_count: usize,
    art_feedback: &'a str,
    issues: &'a [DirectoryReviewIssue],
}

fn build_markdown_report(
    project_name: &str,
    dir_path: &str,
    tool: &str,
    model: &str,
    generated_at: &str,
    summary: &str,
    issues: &[DirectoryReviewIssue],
    art_feedback: &str,
) -> String {
    let active: Vec<&DirectoryReviewIssue> = issues.iter().filter(|i| i.included).collect();
    let p0s: Vec<&DirectoryReviewIssue> = active
        .iter()
        .copied()
        .filter(|i| i.severity == ReviewIssueSeverity::P0)
        .collect();
    let p1s: Vec<&DirectoryReviewIssue> = active
        .iter()
        .copied()
        .filter(|i| i.severity == ReviewIssueSeverity::P1)
        .collect();

    let dir_display = if dir_path.is_empty() { "/" } else { dir_path };
    let mut md = String::new();
    md.push_str(&format!("# 美术切图验收报告：{}\n\n", dir_display));
    md.push_str(&format!(
        "- **项目**：{}\n- **审核引擎**：`{} / {}`\n- **生成时间**：{}\n- **统计**：P0 阻断 **{}** 项 · P1 建议 **{}** 项\n",
        project_name, tool, model, generated_at, p0s.len(), p1s.len()
    ));
    if !summary.trim().is_empty() {
        md.push_str(&format!("- **总体结论**：{}\n", summary.trim()));
    }
    md.push('\n');

    let write_section = |md: &mut String, title: &str, list: &[&DirectoryReviewIssue]| {
        if list.is_empty() {
            return;
        }
        md.push_str(&format!("## {}\n\n", title));
        for iss in list {
            md.push_str(&format!(
                "### [{}] {}（{}）\n\n",
                iss.id,
                iss.title,
                iss.category.label_zh()
            ));
            if !iss.target_path.is_empty() {
                md.push_str(&format!("- **目标切图**：`{}`\n", iss.target_path));
            }
            if !iss.reference_path.is_empty() {
                md.push_str(&format!("- **对照基准图**：`{}`\n", iss.reference_path));
            }
            if !iss.detail.trim().is_empty() {
                md.push_str(&format!("- **问题描述**：{}\n", iss.detail.trim()));
            }
            if !iss.fix_action.trim().is_empty() {
                md.push_str(&format!("- **整改建议**：{}\n", iss.fix_action.trim()));
            }
            if let Some(rel) = &iss.annotated_slice_rel {
                md.push_str(&format!("\n![{} 标注切图]({})\n", iss.id, rel));
            }
            if let Some(rel) = &iss.annotated_ref_rel {
                md.push_str(&format!("\n![{} 基准图定位]({})\n", iss.id, rel));
            }
            md.push('\n');
        }
    };

    if active.is_empty() {
        md.push_str("## 验收通过\n\n本次目录未检出需要美术修改的 P0/P1 切图问题。\n\n");
    } else {
        write_section(&mut md, "P0 阻断项（必须修改 / 补图）", &p0s);
        write_section(&mut md, "P1 建议优化项（非阻断）", &p1s);
    }

    if !art_feedback.trim().is_empty() {
        md.push_str("## 给美术的一键复制整改单\n\n```text\n");
        md.push_str(art_feedback.trim());
        md.push_str("\n```\n");
    }
    md
}

fn build_standalone_html_report(
    project_name: &str,
    dir_path: &str,
    tool: &str,
    model: &str,
    generated_at: &str,
    summary: &str,
    issues: &[DirectoryReviewIssue],
    art_feedback: &str,
) -> String {
    let active: Vec<&DirectoryReviewIssue> = issues.iter().filter(|i| i.included).collect();
    let p0_count = active
        .iter()
        .filter(|i| i.severity == ReviewIssueSeverity::P0)
        .count();
    let p1_count = active
        .iter()
        .filter(|i| i.severity == ReviewIssueSeverity::P1)
        .count();

    let dir_display = if dir_path.is_empty() { "/" } else { dir_path };

    // Group active issues by module_path (preserving P0 before P1 inside each group)
    let mut cards_html = String::new();
    if active.is_empty() {
        cards_html.push_str(
            "<div class=\"empty-pass\"><div class=\"empty-icon\">✓</div><div><h3>切图验收通过</h3><p>本次未检出需要美术返修的 P0 / P1 问题。</p></div></div>",
        );
    } else {
        let mut by_mod: BTreeMap<&str, Vec<&DirectoryReviewIssue>> = BTreeMap::new();
        for iss in &active {
            let key = if iss.module_path.trim().is_empty() {
                dir_display
            } else {
                iss.module_path.as_str()
            };
            by_mod.entry(key).or_default().push(*iss);
        }

        for (mod_name, mut list) in by_mod {
            list.sort_by(|a, b| {
                let sa = if a.severity == ReviewIssueSeverity::P0 { 0 } else { 1 };
                let sb = if b.severity == ReviewIssueSeverity::P0 { 0 } else { 1 };
                sa.cmp(&sb).then_with(|| a.id.cmp(&b.id))
            });
            cards_html.push_str(&format!(
                "<section class=\"module-group\" data-module=\"{}\"><h2 class=\"module-title\">📁 {} <span>{} 项</span></h2><div class=\"card-grid\">",
                escape_html(mod_name),
                escape_html(mod_name),
                list.len()
            ));
            for iss in list {
                let sev_cls = if iss.severity == ReviewIssueSeverity::P0 { "p0" } else { "p1" };
                let sev_label = if iss.severity == ReviewIssueSeverity::P0 {
                    "P0 阻断"
                } else {
                    "P1 建议"
                };
                let src_label = match iss.source.as_str() {
                    "deterministic" => "程序实测",
                    "hybrid" => "实测+视觉",
                    "manual" => "人工补充",
                    _ => "AI 视觉",
                };

                cards_html.push_str(&format!(
                    "<article class=\"issue-card sev-{}\" data-sev=\"{}\">",
                    sev_cls, sev_cls
                ));
                cards_html.push_str(&format!(
                    "<div class=\"card-head\"><span class=\"badge badge-{}\">{}</span><span class=\"issue-id\">{}</span><span class=\"cat-tag\">{}</span><span class=\"src-tag\">{}</span></div>",
                    sev_cls,
                    sev_label,
                    escape_html(&iss.id),
                    escape_html(iss.category.label_zh()),
                    src_label
                ));
                cards_html.push_str(&format!(
                    "<h3 class=\"issue-title\">{}</h3>",
                    escape_html(&iss.title)
                ));

                cards_html.push_str("<div class=\"paths\">");
                if !iss.target_path.is_empty() {
                    cards_html.push_str(&format!(
                        "<div><span>切图：</span><code>{}</code></div>",
                        escape_html(&iss.target_path)
                    ));
                }
                if !iss.reference_path.is_empty() {
                    cards_html.push_str(&format!(
                        "<div><span>基准：</span><code>{}</code></div>",
                        escape_html(&iss.reference_path)
                    ));
                }
                cards_html.push_str("</div>");

                if !iss.detail.trim().is_empty() {
                    cards_html.push_str(&format!(
                        "<p class=\"detail\">{}</p>",
                        escape_html(iss.detail.trim())
                    ));
                }
                if !iss.fix_action.trim().is_empty() {
                    cards_html.push_str(&format!(
                        "<div class=\"fix-box\"><strong>修改建议：</strong>{}</div>",
                        escape_html(iss.fix_action.trim())
                    ));
                }

                if iss.annotated_slice_rel.is_some() || iss.annotated_ref_rel.is_some() {
                    cards_html.push_str("<div class=\"thumbs\">");
                    if let Some(rel) = &iss.annotated_slice_rel {
                        cards_html.push_str(&format!(
                            "<figure class=\"thumb-item\" onclick=\"openLightbox('{}', '{}')\"><img src=\"{}\" alt=\"{}\" loading=\"lazy\"/><figcaption>标注切图（点击放大）</figcaption></figure>",
                            escape_html(rel),
                            escape_html(&format!("[{}] {}", iss.id, iss.title)),
                            escape_html(rel),
                            escape_html(&iss.id)
                        ));
                    }
                    if let Some(rel) = &iss.annotated_ref_rel {
                        cards_html.push_str(&format!(
                            "<figure class=\"thumb-item\" onclick=\"openLightbox('{}', '{}')\"><img src=\"{}\" alt=\"{}\" loading=\"lazy\"/><figcaption>基准图位置（点击放大）</figcaption></figure>",
                            escape_html(rel),
                            escape_html(&format!("[{}] 基准图定位", iss.id)),
                            escape_html(rel),
                            escape_html(&iss.id)
                        ));
                    }
                    cards_html.push_str("</div>");
                }

                cards_html.push_str("</article>");
            }
            cards_html.push_str("</div></section>");
        }
    }

    let feedback_json = serde_json::to_string(art_feedback).unwrap_or_else(|_| "\"\"".into());

    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>美术切图验收报告 - {dir_esc}</title>
<style>
  :root {{
    --bg: #0b0e14;
    --panel: #131822;
    --card: #181f2c;
    --border: #263042;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --p0: #ef4444;
    --p0-bg: rgba(239, 68, 68, 0.14);
    --p1: #f59e0b;
    --p1-bg: rgba(245, 158, 11, 0.14);
    --ok: #22c55e;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: "Microsoft YaHei", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.55;
  }}
  .wrap {{ max-width: 1320px; margin: 0 auto; padding: 24px 20px 64px; }}
  header {{
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 20px 24px;
    margin-bottom: 20px;
  }}
  .header-top {{ display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 16px; }}
  h1 {{ margin: 0 0 6px; font-size: 20px; font-weight: 700; color: #f8fafc; }}
  .meta {{ font-size: 12.5px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 14px; }}
  .summary {{ margin-top: 12px; padding: 10px 14px; background: rgba(255,255,255,0.03); border-radius: 8px; font-size: 13.5px; color: #cbd5e1; }}
  .toolbar {{
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border);
  }}
  .filters {{ display: flex; flex-wrap: wrap; gap: 8px; }}
  .btn {{
    border: 1px solid var(--border); background: #1c2433; color: var(--text);
    padding: 6px 13px; border-radius: 8px; font-size: 12.5px; cursor: pointer; font-weight: 600;
  }}
  .btn:hover {{ background: #263146; }}
  .btn.active {{ border-color: #60a5fa; background: rgba(59, 130, 246, 0.22); color: #bfdbfe; }}
  .btn-p0.active {{ border-color: var(--p0); background: var(--p0-bg); color: #fecaca; }}
  .btn-p1.active {{ border-color: var(--p1); background: var(--p1-bg); color: #fde68a; }}
  .btn-copy {{ border-color: #3b82f6; background: #2563eb; color: #fff; }}
  .btn-copy:hover {{ background: #1d4ed8; }}
  .module-group {{ margin-bottom: 26px; }}
  .module-title {{
    font-size: 15px; font-weight: 700; color: #e2e8f0; margin: 0 0 12px;
    display: flex; align-items: center; gap: 8px;
  }}
  .module-title span {{
    font-size: 12px; font-weight: 500; color: var(--muted);
    background: var(--panel); border: 1px solid var(--border); border-radius: 999px; padding: 1px 9px;
  }}
  .card-grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); gap: 14px; }}
  @media (max-width: 600px) {{ .card-grid {{ grid-template-columns: 1fr; }} }}
  .issue-card {{
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 15px 16px; display: flex; flex-direction: column; gap: 9px;
  }}
  .issue-card.sev-p0 {{ border-left: 4px solid var(--p0); }}
  .issue-card.sev-p1 {{ border-left: 4px solid var(--p1); }}
  .card-head {{ display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12px; }}
  .badge {{ padding: 2px 8px; border-radius: 6px; font-weight: 700; font-size: 11.5px; }}
  .badge-p0 {{ background: var(--p0-bg); color: #fca5a5; border: 1px solid rgba(239,68,68,0.4); }}
  .badge-p1 {{ background: var(--p1-bg); color: #fde68a; border: 1px solid rgba(245,158,11,0.4); }}
  .issue-id {{ font-family: Consolas, monospace; font-weight: 700; color: #cbd5e1; }}
  .cat-tag {{ background: rgba(148,163,184,0.12); color: #cbd5e1; padding: 2px 7px; border-radius: 5px; }}
  .src-tag {{ margin-left: auto; font-size: 11px; color: var(--muted); }}
  .issue-title {{ margin: 0; font-size: 15px; color: #f8fafc; }}
  .paths {{ font-size: 12px; color: var(--muted); display: flex; flex-direction: column; gap: 3px; }}
  .paths code {{
    background: rgba(15, 23, 42, 0.7); padding: 1px 6px; border-radius: 4px;
    color: #93c5fd; word-break: break-all; font-family: Consolas, monospace;
  }}
  .detail {{ margin: 0; font-size: 13px; color: #cbd5e1; }}
  .fix-box {{
    font-size: 12.5px; background: rgba(34, 197, 94, 0.08); border: 1px solid rgba(34, 197, 94, 0.28);
    color: #bbf7d0; padding: 8px 10px; border-radius: 8px;
  }}
  .thumbs {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin-top: 4px; }}
  .thumb-item {{
    margin: 0; background: #0f141d; border: 1px solid var(--border); border-radius: 8px;
    overflow: hidden; cursor: zoom-in; transition: border-color 0.15s;
  }}
  .thumb-item:hover {{ border-color: #60a5fa; }}
  .thumb-item img {{ width: 100%; max-height: 220px; object-fit: contain; display: block; background: #151922; }}
  .thumb-item figcaption {{ font-size: 11px; color: var(--muted); text-align: center; padding: 5px 6px; border-top: 1px solid var(--border); }}
  .empty-pass {{
    display: flex; align-items: center; gap: 16px; background: rgba(34,197,94,0.08);
    border: 1px solid rgba(34,197,94,0.35); border-radius: 12px; padding: 24px;
  }}
  .empty-icon {{
    width: 44px; height: 44px; border-radius: 999px; background: rgba(34,197,94,0.2);
    color: #4ade80; font-size: 24px; font-weight: 700; display: flex; align-items: center; justify-content: center;
  }}
  .lightbox {{
    position: fixed; inset: 0; background: rgba(5, 8, 14, 0.94);
    display: none; flex-direction: column;
    z-index: 9999; user-select: none; overflow: hidden;
  }}
  .lightbox.open {{ display: flex; }}
  .lb-bar {{
    flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 18px; background: rgba(15, 23, 42, 0.9); border-bottom: 1px solid #263042;
    z-index: 2;
  }}
  .lb-title {{
    font-size: 13.5px; color: #f1f5f9; font-weight: 600;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }}
  .lb-controls {{ display: flex; align-items: center; gap: 6px; flex-shrink: 0; }}
  .lb-btn {{
    border: 1px solid #334155; background: #1e293b; color: #e2e8f0;
    padding: 4px 10px; border-radius: 7px; font-size: 12.5px; cursor: pointer; font-weight: 600;
    line-height: 1.3;
  }}
  .lb-btn:hover {{ background: #334155; border-color: #60a5fa; }}
  .lb-close {{ border-color: rgba(239,68,68,0.45); color: #fecaca; }}
  .lb-close:hover {{ background: rgba(239,68,68,0.22); border-color: #ef4444; }}
  .lb-pct {{
    min-width: 52px; text-align: center; font-family: Consolas, monospace;
    font-size: 12.5px; color: #93c5fd;
  }}
  .lb-stage {{
    flex: 1 1 auto; position: relative; overflow: hidden;
    display: flex; align-items: center; justify-content: center;
    cursor: zoom-out;
  }}
  .lb-stage.dragging {{ cursor: grabbing; }}
  .lb-stage img {{
    max-width: 92vw; max-height: 82vh; object-fit: contain;
    border-radius: 6px; border: 1px solid #334155;
    transform-origin: center center; will-change: transform;
    cursor: grab; transition: transform 0.05s linear;
  }}
  .lb-stage.dragging img {{ cursor: grabbing; transition: none; }}
  .lb-hint {{
    flex: 0 0 auto; text-align: center; padding: 7px 14px;
    font-size: 11.5px; color: #94a3b8; background: rgba(15, 23, 42, 0.72);
    border-top: 1px solid rgba(51, 65, 85, 0.5);
  }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="header-top">
      <div>
        <h1>美术切图验收报告：{dir_esc}</h1>
        <div class="meta">
          <span>项目：{proj_esc}</span>
          <span>引擎：{tool_esc} / {model_esc}</span>
          <span>生成时间：{gen_esc}</span>
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <span class="badge badge-p0">P0 阻断：{p0_count}</span>
        <span class="badge badge-p1">P1 建议：{p1_count}</span>
      </div>
    </div>
    {summary_html}
    <div class="toolbar">
      <div class="filters">
        <button class="btn active" onclick="filterSev('all', this)">全部 ({total_count})</button>
        <button class="btn btn-p0" onclick="filterSev('p0', this)">仅看 P0 阻断 ({p0_count})</button>
        <button class="btn btn-p1" onclick="filterSev('p1', this)">仅看 P1 建议 ({p1_count})</button>
      </div>
      <button class="btn btn-copy" id="copyBtn" onclick="copyFeedback()">复制给美术的整改单</button>
    </div>
  </header>

  <main id="issueRoot">
    {cards_html}
  </main>
</div>

<div class="lightbox" id="lightbox" aria-hidden="true">
  <div class="lb-bar" onclick="event.stopPropagation()">
    <div class="lb-title" id="lbCap"></div>
    <div class="lb-controls">
      <button type="button" class="lb-btn" onclick="lbZoomBy(1/1.25)" title="缩小 (-)">－</button>
      <span class="lb-pct" id="lbPct">100%</span>
      <button type="button" class="lb-btn" onclick="lbZoomBy(1.25)" title="放大 (+)">＋</button>
      <button type="button" class="lb-btn" onclick="lbReset()" title="重置适应窗口 (0)">重置</button>
      <button type="button" class="lb-btn lb-close" onclick="closeLightbox()" title="关闭 (Esc)">✕</button>
    </div>
  </div>
  <div class="lb-stage" id="lbStage">
    <img id="lbImg" src="" alt="preview" draggable="false" />
  </div>
  <div class="lb-hint" onclick="event.stopPropagation()">鼠标滚轮以指针为中心缩放 · 按住图片拖拽平移 · 双击切换 100% / 250% · Esc 关闭</div>
</div>

<script>
const ARTIST_FEEDBACK = {feedback_json};
function filterSev(sev, btn) {{
  document.querySelectorAll('.filters .btn').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  document.querySelectorAll('.issue-card').forEach(card => {{
    card.style.display = (sev === 'all' || card.dataset.sev === sev) ? '' : 'none';
  }});
  document.querySelectorAll('.module-group').forEach(grp => {{
    const visible = Array.from(grp.querySelectorAll('.issue-card')).some(c => c.style.display !== 'none');
    grp.style.display = visible ? '' : 'none';
  }});
}}

const lbEl = document.getElementById('lightbox');
const lbStage = document.getElementById('lbStage');
const lbImg = document.getElementById('lbImg');
const lbCap = document.getElementById('lbCap');
const lbPct = document.getElementById('lbPct');
let lbScale = 1, lbTx = 0, lbTy = 0;
let lbDragging = false, lbMoved = false, lbStartX = 0, lbStartY = 0;
const LB_MIN = 0.2, LB_MAX = 10;

function lbApply() {{
  lbImg.style.transform = `translate(${{lbTx.toFixed(1)}}px, ${{lbTy.toFixed(1)}}px) scale(${{lbScale.toFixed(4)}})`;
  lbPct.textContent = `${{Math.round(lbScale * 100)}}%`;
}}
function lbReset() {{
  lbScale = 1; lbTx = 0; lbTy = 0;
  lbApply();
}}
function lbZoomAt(nextScale, clientX, clientY) {{
  const clamped = Math.min(LB_MAX, Math.max(LB_MIN, nextScale));
  if (Math.abs(clamped - lbScale) < 1e-4) return;
  const rect = lbStage.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = clientX - cx;
  const dy = clientY - cy;
  const ratio = clamped / lbScale;
  lbTx = dx - (dx - lbTx) * ratio;
  lbTy = dy - (dy - lbTy) * ratio;
  lbScale = clamped;
  lbApply();
}}
function lbZoomBy(factor) {{
  const rect = lbStage.getBoundingClientRect();
  lbZoomAt(lbScale * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
}}
function openLightbox(src, cap) {{
  lbImg.src = src;
  lbCap.textContent = cap || '';
  lbReset();
  lbEl.classList.add('open');
  lbEl.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
}}
function closeLightbox() {{
  lbEl.classList.remove('open');
  lbEl.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  lbDragging = false;
  lbStage.classList.remove('dragging');
}}

lbEl.addEventListener('wheel', e => {{
  if (!lbEl.classList.contains('open')) return;
  e.preventDefault();
  const factor = Math.min(1.4, Math.max(0.7, Math.pow(1.0018, -e.deltaY)));
  lbZoomAt(lbScale * factor, e.clientX, e.clientY);
}}, {{ passive: false }});

lbStage.addEventListener('mousedown', e => {{
  if (e.button !== 0) return;
  lbDragging = true;
  lbMoved = false;
  lbStartX = e.clientX - lbTx;
  lbStartY = e.clientY - lbTy;
  if (e.target === lbImg) {{
    lbStage.classList.add('dragging');
  }}
}});
window.addEventListener('mousemove', e => {{
  if (!lbDragging) return;
  const nx = e.clientX - lbStartX;
  const ny = e.clientY - lbStartY;
  if (Math.hypot(nx - lbTx, ny - lbTy) > 3) {{
    lbMoved = true;
    lbStage.classList.add('dragging');
  }}
  if (lbMoved) {{
    lbTx = nx;
    lbTy = ny;
    lbApply();
  }}
}});
window.addEventListener('mouseup', () => {{
  if (!lbDragging) return;
  lbDragging = false;
  lbStage.classList.remove('dragging');
}});
lbStage.addEventListener('click', e => {{
  if (lbMoved) {{ lbMoved = false; return; }}
  if (e.target === lbStage) closeLightbox();
}});
lbImg.addEventListener('dblclick', e => {{
  e.stopPropagation();
  if (lbScale < 1.8) {{
    lbZoomAt(2.5, e.clientX, e.clientY);
  }} else {{
    lbReset();
  }}
}});
document.addEventListener('keydown', e => {{
  if (!lbEl.classList.contains('open')) return;
  if (e.key === 'Escape') closeLightbox();
  else if (e.key === '+' || e.key === '=') {{ e.preventDefault(); lbZoomBy(1.25); }}
  else if (e.key === '-' || e.key === '_') {{ e.preventDefault(); lbZoomBy(1 / 1.25); }}
  else if (e.key === '0') {{ e.preventDefault(); lbReset(); }}
}});
async function copyFeedback() {{
  const text = ARTIST_FEEDBACK || '当前切图验收已通过，无需修改。';
  try {{
    await navigator.clipboard.writeText(text);
    const b = document.getElementById('copyBtn');
    const prev = b.textContent;
    b.textContent = '已复制到剪贴板 ✓';
    setTimeout(() => {{ b.textContent = prev; }}, 1800);
  }} catch (_) {{
    prompt('请复制以下整改单：', text);
  }}
}}
</script>
</body>
</html>
"#,
        dir_esc = escape_html(dir_display),
        proj_esc = escape_html(project_name),
        tool_esc = escape_html(tool),
        model_esc = escape_html(model),
        gen_esc = escape_html(generated_at),
        p0_count = p0_count,
        p1_count = p1_count,
        total_count = active.len(),
        summary_html = if summary.trim().is_empty() {
            String::new()
        } else {
            format!("<div class=\"summary\">{}</div>", escape_html(summary.trim()))
        },
        cards_html = cards_html,
        feedback_json = feedback_json,
    )
}

/// Resolve the standardized output directory path for a directory review bundle.
pub fn resolve_export_bundle_dir(
    vault_root: &Path,
    project_name: &str,
    dir_path: &str,
    standard: &ReviewStandardConfig,
    output_dir_override: Option<&Path>,
) -> PathBuf {
    if let Some(ov) = output_dir_override {
        if !ov.as_os_str().is_empty() {
            return ov.to_path_buf();
        }
    }
    let base = if !standard.report_output_dir.trim().is_empty() {
        PathBuf::from(standard.report_output_dir.trim())
    } else {
        vault_root.join("review_reports")
    };
    let proj_seg = sanitize_path_segment(project_name, "project");
    let dir_seg = sanitize_path_segment(dir_path, "root");
    let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
    base.join(proj_seg).join(format!("{}_{}", dir_seg, ts))
}

/// Export the standardized review output bundle:
/// - `report.html` (standalone offline artist report)
/// - `report.md`
/// - `report.json` (machine-readable structured manifest)
/// - `annotated/slices/*.png`
/// - `annotated/missing_on_refs/*.png`
///
/// Updates `annotated_slice_rel` and `annotated_ref_rel` on the returned `Vec<DirectoryReviewIssue>`.
#[allow(clippy::too_many_arguments)]
pub fn export_directory_review_bundle(
    vault_root: &Path,
    project_id: &str,
    project_name: &str,
    revision_id: &str,
    dir_path: &str,
    tool: &str,
    model: &str,
    summary: &str,
    all_revision_entries: &[RevisionEntry],
    issues: &[DirectoryReviewIssue],
    metrics: Option<&HashMap<String, SlicePixelMetrics>>,
    standard: &ReviewStandardConfig,
    output_dir_override: Option<&Path>,
) -> Result<(DirectoryExportBundleResult, Vec<DirectoryReviewIssue>)> {
    let out_dir = resolve_export_bundle_dir(
        vault_root,
        project_name,
        dir_path,
        standard,
        output_dir_override,
    );
    let slices_dir = out_dir.join("annotated").join("slices");
    let refs_dir = out_dir.join("annotated").join("missing_on_refs");

    // Clean previous annotated images on re-export so unchecked issues don't leave ghost PNGs
    if slices_dir.exists() {
        let _ = fs::remove_dir_all(&slices_dir);
    }
    if refs_dir.exists() {
        let _ = fs::remove_dir_all(&refs_dir);
    }
    fs::create_dir_all(&out_dir)?;

    let entry_by_path: HashMap<&str, &RevisionEntry> = all_revision_entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();
    let entry_by_lower: HashMap<String, &RevisionEntry> = all_revision_entries
        .iter()
        .map(|e| (e.rel_path.to_ascii_lowercase(), e))
        .collect();

    let find_entry = |rel: &str| -> Option<&RevisionEntry> {
        let clean = rel.trim().replace('\\', "/");
        if clean.is_empty() {
            return None;
        }
        entry_by_path
            .get(clean.as_str())
            .copied()
            .or_else(|| entry_by_lower.get(&clean.to_ascii_lowercase()).copied())
    };

    let mut updated_issues: Vec<DirectoryReviewIssue> = issues.to_vec();
    for iss in &mut updated_issues {
        iss.annotated_slice_rel = None;
        iss.annotated_ref_rel = None;
    }

    // 1. Render annotated problem slice PNGs for included issues with a valid target_path
    let mut annotated_slice_count = 0usize;
    for iss in &mut updated_issues {
        if !iss.included || iss.target_path.trim().is_empty() {
            continue;
        }
        let Some(entry) = find_entry(&iss.target_path) else {
            continue;
        };
        let safe_id = sanitize_path_segment(&iss.id, "issue");
        let safe_stem = sanitize_path_segment(stem_of(&entry.rel_path), "slice");
        let fname = format!("{}_{}.png", safe_id, safe_stem);
        let dest = slices_dir.join(&fname);
        let m_opt = metrics.and_then(|map| map.get(&entry.rel_path));
        if render_annotated_slice_png(vault_root, entry, iss, m_opt, &dest).unwrap_or(false) {
            iss.annotated_slice_rel = Some(format!("annotated/slices/{}", fname));
            annotated_slice_count += 1;
        }
    }

    // 2. Render grouped annotated reference PNGs for included issues pointing to reference_path
    // Skip pure filename issues (`NamingTypo`): attaching full mockup sheets adds noise and risks drifted boxes.
    let mut ref_groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, iss) in updated_issues.iter().enumerate() {
        if !iss.included
            || iss.reference_path.trim().is_empty()
            || iss.category == ReviewIssueCategory::NamingTypo
        {
            continue;
        }
        if let Some(ref_entry) = find_entry(&iss.reference_path) {
            ref_groups
                .entry(ref_entry.rel_path.clone())
                .or_default()
                .push(idx);
        }
    }

    let mut annotated_ref_count = 0usize;
    let mut ocr_memo: HashMap<String, Option<OcrImageResult>> = HashMap::new();
    for (ref_idx, (ref_rel, issue_indices)) in ref_groups.into_iter().enumerate() {
        let Some(ref_entry) = find_entry(&ref_rel) else {
            continue;
        };

        // Deterministically refine drifted AI reference_boxes using cached/local OCR + pixel/template matching
        if let Some(ref_rgba) = load_entry_rgba(vault_root, ref_entry) {
            let needs_ocr = issue_indices.iter().any(|&i| {
                updated_issues[i]
                    .reference_boxes
                    .iter()
                    .any(|b| !is_fullscreen_box(b))
            });
            let ocr_opt = if needs_ocr {
                load_ocr_for_ref_entry(vault_root, ref_entry, &mut ocr_memo)
            } else {
                None
            };
            for &i in &issue_indices {
                let target_rgba = if !updated_issues[i].target_path.trim().is_empty() {
                    find_entry(&updated_issues[i].target_path)
                        .and_then(|te| load_entry_rgba(vault_root, te))
                } else {
                    None
                };
                refine_issue_reference_boxes(
                    &mut updated_issues[i],
                    &ref_rgba,
                    target_rgba.as_ref(),
                    ocr_opt.as_ref(),
                );
            }
        }

        let safe_stem = sanitize_path_segment(stem_of(&ref_entry.rel_path), "ref");
        let fname = format!("ref_{:02}_{}.png", ref_idx + 1, safe_stem);
        let dest = refs_dir.join(&fname);
        let group_refs: Vec<&DirectoryReviewIssue> =
            issue_indices.iter().map(|&i| &updated_issues[i]).collect();
        if render_annotated_reference_png(vault_root, ref_entry, &group_refs, &dest).unwrap_or(false)
        {
            let rel_url = format!("annotated/missing_on_refs/{}", fname);
            for i in issue_indices {
                updated_issues[i].annotated_ref_rel = Some(rel_url.clone());
            }
            annotated_ref_count += 1;
        }
    }

    let p0_count = updated_issues
        .iter()
        .filter(|i| i.included && i.severity == ReviewIssueSeverity::P0)
        .count();
    let p1_count = updated_issues
        .iter()
        .filter(|i| i.included && i.severity == ReviewIssueSeverity::P1)
        .count();
    let excluded_count = updated_issues.iter().filter(|i| !i.included).count();

    let generated_at = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let art_feedback = build_artist_feedback_from_issues(dir_path, &updated_issues);

    // 3. Write report.json, report.md, report.html
    let json_path = out_dir.join("report.json");
    let md_path = out_dir.join("report.md");
    let html_path = out_dir.join("report.html");

    let manifest = ExportManifestJson {
        schema_version: 1,
        generated_at: generated_at.clone(),
        project_id,
        project_name,
        revision_id,
        dir_path,
        tool,
        model,
        summary,
        p0_count,
        p1_count,
        excluded_count,
        annotated_slice_count,
        annotated_ref_count,
        art_feedback: &art_feedback,
        issues: &updated_issues,
    };
    fs::write(&json_path, serde_json::to_string_pretty(&manifest)?)?;

    let md_content = build_markdown_report(
        project_name,
        dir_path,
        tool,
        model,
        &generated_at,
        summary,
        &updated_issues,
        &art_feedback,
    );
    fs::write(&md_path, md_content)?;

    let html_content = build_standalone_html_report(
        project_name,
        dir_path,
        tool,
        model,
        &generated_at,
        summary,
        &updated_issues,
        &art_feedback,
    );
    fs::write(&html_path, html_content)?;

    let result = DirectoryExportBundleResult {
        export_dir: out_dir.to_string_lossy().to_string(),
        html_path: html_path.to_string_lossy().to_string(),
        markdown_path: md_path.to_string_lossy().to_string(),
        json_path: json_path.to_string_lossy().to_string(),
        p0_count,
        p1_count,
        annotated_slice_count,
        annotated_ref_count,
    };

    Ok((result, updated_issues))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedAssetItem {
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub size: u64,
    #[serde(default)]
    pub inherited_parent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedSubmodule {
    pub label: String,
    pub module_dir: String,
    pub refs: Vec<PreparedAssetItem>,
    pub slices: Vec<PreparedAssetItem>,
    pub deterministic_issues: Vec<DirectoryReviewIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedReferenceOcr {
    pub rel_path: String,
    pub result: crate::models::OcrImageResult,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedDirectoryReview {
    pub project_id: String,
    pub project_name: String,
    pub revision_id: String,
    pub dir_path: String,
    pub include_subdirs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_dir: Option<String>,
    pub review_standard: ReviewStandardConfig,
    pub rubric_markdown: String,
    pub total_slices: usize,
    pub total_refs: usize,
    pub total_shared: usize,
    pub submodules: Vec<PreparedSubmodule>,
    pub shared_assets: Vec<PreparedAssetItem>,
    pub deterministic_issues: Vec<DirectoryReviewIssue>,
    pub host_summary_lines: Vec<String>,
    pub linked_code_lines: Vec<String>,
    pub linked_projects: Vec<LinkedProjectConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reference_ocr: Vec<PreparedReferenceOcr>,
}

fn build_prepared_item(
    entry: &RevisionEntry,
    ws_root: Option<&Path>,
    ws_rel: Option<&str>,
    inherited_parent: bool,
) -> PreparedAssetItem {
    let workspace_path = match (ws_root, ws_rel) {
        (Some(root), Some(rel)) => Some(root.join(rel).to_string_lossy().to_string()),
        _ => None,
    };
    let (width, height) = entry
        .meta
        .image
        .as_ref()
        .map(|i| (Some(i.width), Some(i.height)))
        .or_else(|| entry.meta.psd.as_ref().map(|p| (Some(p.width), Some(p.height))))
        .unwrap_or((None, None));
    PreparedAssetItem {
        rel_path: entry.rel_path.clone(),
        workspace_path,
        width,
        height,
        size: entry.size,
        inherited_parent,
    }
}

/// Prepare a read-only workspace, submodule plan, deterministic precheck, and host/linked index
/// so an external AI Agent (e.g. Antigravity / Claude / Codex via CLI) can directly inspect
/// slices and submit structured review findings via `commit_directory_review`.
#[allow(clippy::too_many_arguments)]
pub fn prepare_directory_review(
    engine: &VaultEngine,
    project_id_or_name: &str,
    revision_selector: &str,
    dir_path: &str,
    include_subdirs: bool,
    exclude_noise: bool,
    stage_files: bool,
    workspace_override: Option<&Path>,
    agent_cfg: &AgentReviewConfig,
) -> Result<PreparedDirectoryReview> {
    let project = engine.get_project(project_id_or_name)?;
    let effective_cfg = agent_cfg.merged_with_project(&project.config);
    let standard = project.config.review_standard.clone();
    let all_entries = engine.get_revision_entries(&project.id, revision_selector)?;
    let norm_dir = dir_path.replace('\\', "/").trim_matches('/').to_string();

    let dir_entries: Vec<&RevisionEntry> = all_entries
        .iter()
        .filter(|e| {
            let entry_dir = e
                .rel_path
                .rsplit_once('/')
                .map(|(d, _)| d)
                .unwrap_or("");
            let in_scope = if norm_dir.is_empty() {
                include_subdirs || entry_dir.is_empty()
            } else if include_subdirs {
                entry_dir == norm_dir || entry_dir.starts_with(&format!("{}/", norm_dir))
            } else {
                entry_dir == norm_dir
            };
            if !in_scope {
                return false;
            }
            if exclude_noise && is_noise_asset_path(&e.rel_path) {
                return false;
            }
            true
        })
        .collect();

    if dir_entries.is_empty() {
        return Err(VaultError::NotFound(format!(
            "目录 '{}' 下没有可审核的美术资源",
            norm_dir
        )));
    }

    let collected = collect_directory_references(&norm_dir, &dir_entries, &all_entries, None);
    let ref_entries = collected.refs;
    let inherited_paths = collected.inherited_parent_paths;
    let ref_path_set: HashSet<&str> = ref_entries.iter().map(|e| e.rel_path.as_str()).collect();
    let inherited_set: HashSet<&str> = inherited_paths.iter().map(|s| s.as_str()).collect();

    let non_refs: Vec<&RevisionEntry> = dir_entries
        .iter()
        .copied()
        .filter(|e| !ref_path_set.contains(e.rel_path.as_str()))
        .collect();
    let target_entries = if non_refs.is_empty() {
        dir_entries.clone()
    } else {
        non_refs
    };

    let active_linked: Vec<LinkedProjectConfig> = project
        .config
        .linked_projects
        .iter()
        .filter(|lp| lp.ai_readonly && !lp.path.trim().is_empty())
        .cloned()
        .collect();

    let precheck = run_directory_precheck(
        engine.vault_root(),
        &norm_dir,
        &target_entries,
        &all_entries,
        &standard,
        &project.config.target_project_root,
        &active_linked,
    );

    let plans = plan_workspace_submodules(
        &norm_dir,
        &target_entries,
        &ref_entries,
        &inherited_paths,
        &dir_entries,
    );

    let ws_dir_opt: Option<PathBuf> = if stage_files {
        let dir = if let Some(ov) = workspace_override {
            ov.to_path_buf()
        } else {
            let safe_dir = sanitize_path_segment(&norm_dir, "root");
            let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
            engine
                .vault_root()
                .join(".agent_workspaces")
                .join(format!("cli-{}-{}", safe_dir, ts))
        };
        fs::create_dir_all(&dir)?;
        Some(dir)
    } else {
        None
    };

    let mut staged_map: HashMap<&str, String> = HashMap::new();
    if let Some(ws) = ws_dir_opt.as_deref() {
        for &r in &ref_entries {
            if let Some(rel) = stage_entry_into_workspace(engine, r, ws, 2560) {
                staged_map.insert(r.rel_path.as_str(), rel);
            }
        }
        for &e in &target_entries {
            if staged_map.contains_key(e.rel_path.as_str()) {
                continue;
            }
            if let Some(rel) = stage_entry_into_workspace(engine, e, ws, 1536) {
                staged_map.insert(e.rel_path.as_str(), rel);
            }
        }
    }

    // Collect matched shared assets (e.g. General/)
    let shared_glob_set = compile_globs(&effective_cfg.shared_asset_globs);
    let dir_path_set: HashSet<&str> = dir_entries.iter().map(|e| e.rel_path.as_str()).collect();
    let dir_segments: Vec<&str> = norm_dir.split('/').filter(|s| !s.is_empty()).collect();
    let mut shared_entries: Vec<&RevisionEntry> = all_entries
        .iter()
        .filter(|e| {
            !dir_path_set.contains(e.rel_path.as_str())
                && !ref_path_set.contains(e.rel_path.as_str())
                && !is_noise_asset_path(&e.rel_path)
                && shared_glob_set.is_match(&e.rel_path)
        })
        .collect();
    shared_entries.sort_by(|a, b| {
        let common_depth = |p: &str| -> usize {
            p.split('/')
                .zip(dir_segments.iter().copied())
                .take_while(|(x, y)| x == y)
                .count()
        };
        common_depth(&b.rel_path)
            .cmp(&common_depth(&a.rel_path))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    shared_entries.truncate(150);

    let mut shared_assets = Vec::with_capacity(shared_entries.len());
    for entry in shared_entries {
        let ws_rel = ws_dir_opt
            .as_deref()
            .and_then(|ws| stage_entry_into_workspace(engine, entry, ws, 1536));
        shared_assets.push(build_prepared_item(
            entry,
            ws_dir_opt.as_deref(),
            ws_rel.as_deref(),
            false,
        ));
    }

    let mut submodules = Vec::with_capacity(plans.len());
    for plan in &plans {
        let mod_pre = precheck.scoped_to_targets(&plan.target_entries);
        let refs = plan
            .ref_entries
            .iter()
            .map(|r| {
                build_prepared_item(
                    r,
                    ws_dir_opt.as_deref(),
                    staged_map.get(r.rel_path.as_str()).map(|s| s.as_str()),
                    inherited_set.contains(r.rel_path.as_str())
                        || plan.inherited_parent_paths.iter().any(|p| p == &r.rel_path),
                )
            })
            .collect();
        let slices = plan
            .target_entries
            .iter()
            .map(|e| {
                build_prepared_item(
                    e,
                    ws_dir_opt.as_deref(),
                    staged_map.get(e.rel_path.as_str()).map(|s| s.as_str()),
                    false,
                )
            })
            .collect();
        submodules.push(PreparedSubmodule {
            label: plan.label.clone(),
            module_dir: plan.module_dir.clone(),
            refs,
            slices,
            deterministic_issues: mod_pre.issues,
        });
    }

    let rev_id = target_entries
        .first()
        .map(|e| e.revision_id.clone())
        .or_else(|| project.latest_revision_id.clone())
        .unwrap_or_default();

    let rubric_markdown = build_review_standard_prompt_section(&standard, Some(&precheck));

    // Automatically run cached PP-OCRv5 on reference/annotation sheets if enabled & models are ready
    let mut reference_ocr = Vec::new();
    let mut ocr_md_pairs = Vec::new();
    if effective_cfg.ocr.enabled && crate::ocr::is_ocr_ready(&effective_cfg.ocr) {
        for &r in &ref_entries {
            if let Ok(res) =
                crate::ocr::ocr_revision_entry_cached(engine, r, &effective_cfg.ocr, false)
            {
                ocr_md_pairs.push((r.rel_path.clone(), res.clone()));
                reference_ocr.push(PreparedReferenceOcr {
                    rel_path: r.rel_path.clone(),
                    result: res,
                });
            }
        }
    }

    let prepared = PreparedDirectoryReview {
        project_id: project.id,
        project_name: project.name,
        revision_id: rev_id,
        dir_path: norm_dir,
        include_subdirs,
        workspace_dir: ws_dir_opt
            .as_ref()
            .map(|p| p.to_string_lossy().to_string()),
        review_standard: standard,
        rubric_markdown: rubric_markdown.clone(),
        total_slices: target_entries.len(),
        total_refs: ref_entries.len(),
        total_shared: shared_assets.len(),
        submodules,
        shared_assets,
        deterministic_issues: precheck.issues,
        host_summary_lines: precheck.external_context.host_summary_lines,
        linked_code_lines: precheck.external_context.linked_code_lines,
        linked_projects: active_linked,
        reference_ocr,
    };

    if let Some(ws) = ws_dir_opt.as_deref() {
        let _ = fs::write(ws.join("REVIEW_RUBRIC.md"), &rubric_markdown);
        if !ocr_md_pairs.is_empty() {
            let ocr_md = crate::ocr::build_ocr_references_markdown(&ocr_md_pairs);
            let _ = fs::write(ws.join("OCR_REFERENCES.md"), ocr_md);
        }
        if let Ok(json_str) = serde_json::to_string_pretty(&prepared) {
            let _ = fs::write(ws.join("MANIFEST.json"), json_str);
        }
    }

    Ok(prepared)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DirectoryReviewCommitItemInput {
    pub rel_path: String,
    pub verdict: String,
    pub risk: String,
    pub summary: String,
    pub findings: Vec<String>,
    pub suggested_note: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DirectoryReviewCommitInput {
    pub tool: String,
    pub model: String,
    pub summary: String,
    pub extra_instruction: String,
    pub duration_ms: u64,
    pub issues: Vec<DirectoryReviewIssue>,
    /// Optional list of deterministic precheck IDs (e.g. `det-transparent:UI/...`)
    /// or `category|target_path` keys that the reviewer visually verified as justified
    /// and wants marked `included = false` in the exported report.
    pub suppress_deterministic_ids: Vec<String>,
    pub recommendations: Vec<String>,
    pub items: Vec<DirectoryReviewCommitItemInput>,
    pub raw_output: String,
    pub execution_log: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryReviewCommitOutput {
    pub record: DirectoryAgentReviewRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle: Option<DirectoryExportBundleResult>,
    pub p0_count: usize,
    pub p1_count: usize,
    pub excluded_count: usize,
}

/// Commit a structured directory review produced by an external/current Agent (via CLI),
/// automatically merging deterministic precheck metrics/overlays, exporting the standardized
/// HTML/Markdown/JSON + annotated PNG bundle, and persisting into `vault.db`.
#[allow(clippy::too_many_arguments)]
pub fn commit_directory_review(
    engine: &VaultEngine,
    project_id_or_name: &str,
    revision_selector: &str,
    dir_path: &str,
    include_subdirs: bool,
    merge_precheck: bool,
    export_bundle: bool,
    output_dir_override: Option<&Path>,
    input: DirectoryReviewCommitInput,
) -> Result<DirectoryReviewCommitOutput> {
    let project = engine.get_project(project_id_or_name)?;
    let standard = project.config.review_standard.clone();
    let all_entries = engine.get_revision_entries(&project.id, revision_selector)?;
    let norm_dir = dir_path.replace('\\', "/").trim_matches('/').to_string();

    let dir_entries: Vec<&RevisionEntry> = all_entries
        .iter()
        .filter(|e| {
            let entry_dir = e
                .rel_path
                .rsplit_once('/')
                .map(|(d, _)| d)
                .unwrap_or("");
            let in_scope = if norm_dir.is_empty() {
                include_subdirs || entry_dir.is_empty()
            } else if include_subdirs {
                entry_dir == norm_dir || entry_dir.starts_with(&format!("{}/", norm_dir))
            } else {
                entry_dir == norm_dir
            };
            in_scope && !is_noise_asset_path(&e.rel_path)
        })
        .collect();

    let collected = collect_directory_references(&norm_dir, &dir_entries, &all_entries, None);
    let ref_path_set: HashSet<&str> = collected
        .refs
        .iter()
        .map(|e| e.rel_path.as_str())
        .collect();
    let non_refs: Vec<&RevisionEntry> = dir_entries
        .iter()
        .copied()
        .filter(|e| !ref_path_set.contains(e.rel_path.as_str()))
        .collect();
    let target_entries = if non_refs.is_empty() {
        dir_entries.clone()
    } else {
        non_refs
    };

    let active_linked: Vec<LinkedProjectConfig> = project
        .config
        .linked_projects
        .iter()
        .filter(|lp| lp.ai_readonly && !lp.path.trim().is_empty())
        .cloned()
        .collect();

    let suppress_set: HashSet<String> = input
        .suppress_deterministic_ids
        .iter()
        .map(|s| s.trim().replace('\\', "/").to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let (det_issues, metrics_opt) = if merge_precheck {
        let pre = run_directory_precheck(
            engine.vault_root(),
            &norm_dir,
            &target_entries,
            &all_entries,
            &standard,
            &project.config.target_project_root,
            &active_linked,
        );
        let det: Vec<DirectoryReviewIssue> = pre
            .issues
            .into_iter()
            .map(|mut iss| {
                let id_l = iss.id.to_ascii_lowercase();
                let cat_path_l = format!(
                    "{}|{}",
                    iss.category.as_str(),
                    iss.target_path.to_ascii_lowercase()
                );
                if suppress_set.contains(&id_l) || suppress_set.contains(&cat_path_l) {
                    iss.included = false;
                }
                iss
            })
            .collect();
        (det, Some(pre.metrics))
    } else {
        (Vec::new(), None)
    };

    let mut final_issues = merge_and_normalize_issues(det_issues, input.issues, &standard);

    let tool_used = if input.tool.trim().is_empty() {
        "antigravity".to_string()
    } else {
        input.tool.trim().to_string()
    };
    let model_used = if input.model.trim().is_empty() {
        "gemini-4-neon".to_string()
    } else {
        input.model.trim().to_string()
    };

    // Persist per-item reviews if provided
    let entry_by_path: HashMap<&str, &RevisionEntry> = all_entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();
    let mut item_ok_count = 0usize;
    let per_item_ms = input.duration_ms / (input.items.len().max(1) as u64);
    for it in &input.items {
        let norm_rel = it.rel_path.trim().replace('\\', "/");
        if let Some(entry) = entry_by_path.get(norm_rel.as_str()) {
            let verdict = if it.verdict.trim().is_empty() {
                AgentVerdict::Approve
            } else {
                AgentVerdict::from_str(&it.verdict)
            };
            let risk = if it.risk.trim().is_empty() {
                if verdict == AgentVerdict::Approve {
                    AgentRiskLevel::Low
                } else {
                    AgentRiskLevel::Medium
                }
            } else {
                AgentRiskLevel::from_str(&it.risk)
            };
            let summary = if it.summary.trim().is_empty() {
                "已完成审核"
            } else {
                it.summary.trim()
            };
            if engine
                .record_agent_review(
                    &project.id,
                    &entry.rel_path,
                    &entry.sha256,
                    &tool_used,
                    &model_used,
                    verdict,
                    risk,
                    summary,
                    &it.findings,
                    it.suggested_note.trim(),
                    "",
                    None,
                    per_item_ms,
                )
                .is_ok()
            {
                item_ok_count += 1;
            }
        }
    }

    let p0_count = final_issues
        .iter()
        .filter(|i| i.included && i.severity == ReviewIssueSeverity::P0)
        .count();
    let p1_count = final_issues
        .iter()
        .filter(|i| i.included && i.severity == ReviewIssueSeverity::P1)
        .count();
    let excluded_count = final_issues.iter().filter(|i| !i.included).count();

    let overall_verdict = if p0_count > 0 || p1_count > 0 {
        AgentVerdict::NeedsReview
    } else {
        AgentVerdict::Approve
    };
    let overall_risk = if p0_count > 0 {
        AgentRiskLevel::High
    } else if p1_count > 0 {
        AgentRiskLevel::Medium
    } else {
        AgentRiskLevel::Low
    };

    let summary = if input.summary.trim().is_empty() {
        format!(
            "已完成目录 {} 切图验收（共 {} 张切图 · P0 阻断 {} 项 · P1 建议 {} 项）",
            if norm_dir.is_empty() { "/" } else { &norm_dir },
            target_entries.len(),
            p0_count,
            p1_count
        )
    } else {
        input.summary.trim().to_string()
    };

    let missing_assets: Vec<String> = final_issues
        .iter()
        .filter(|i| i.included && i.category == ReviewIssueCategory::MissingSlice)
        .map(|i| format!("[{}] {}", i.id, i.title))
        .collect();
    let consistency_issues: Vec<String> = final_issues
        .iter()
        .filter(|i| i.included && i.category != ReviewIssueCategory::MissingSlice)
        .map(|i| format!("[{}] {}", i.id, i.title))
        .collect();

    let rev_id = target_entries
        .first()
        .map(|e| e.revision_id.clone())
        .or_else(|| project.latest_revision_id.clone())
        .unwrap_or_default();

    let mut export_dir = String::new();
    let mut bundle_out: Option<DirectoryExportBundleResult> = None;
    if export_bundle {
        let (bundle_res, updated_issues) = export_directory_review_bundle(
            engine.vault_root(),
            &project.id,
            &project.name,
            &rev_id,
            &norm_dir,
            &tool_used,
            &model_used,
            &summary,
            &all_entries,
            &final_issues,
            metrics_opt.as_ref(),
            &standard,
            output_dir_override,
        )?;
        export_dir = bundle_res.export_dir.clone();
        final_issues = updated_issues;
        bundle_out = Some(bundle_res);
    }

    let art_feedback = build_artist_feedback_from_issues(&norm_dir, &final_issues);
    let reviewed_count = if item_ok_count > 0 {
        item_ok_count
    } else {
        target_entries.len()
    };

    let record = engine.record_directory_agent_review(
        &project.id,
        &rev_id,
        &norm_dir,
        include_subdirs,
        &tool_used,
        &model_used,
        overall_verdict,
        overall_risk,
        &summary,
        &missing_assets,
        &consistency_issues,
        &input.recommendations,
        &art_feedback,
        input.extra_instruction.trim(),
        target_entries.len(),
        reviewed_count,
        0,
        0,
        input.duration_ms,
        &input.raw_output,
        &input.execution_log,
        &final_issues,
        &export_dir,
    )?;

    Ok(DirectoryReviewCommitOutput {
        record,
        bundle: bundle_out,
        p0_count,
        p1_count,
        excluded_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AssetMeta, ImageMeta, ReviewIssueCategory};

    fn make_entry(rel: &str, w: u32, h: u32, sha: &str) -> RevisionEntry {
        RevisionEntry {
            revision_id: "rev1".into(),
            rel_path: rel.into(),
            sha256: sha.into(),
            size: 1024,
            source_mtime_ms: 0,
            storage_state: StorageState::Stored,
            asset_kind: AssetKind::Image,
            mime_type: "image/png".into(),
            meta: AssetMeta {
                image: Some(ImageMeta {
                    width: w,
                    height: h,
                    has_alpha: true,
                    color_type: "rgba8".into(),
                    format: "png".into(),
                    transparent_margin_pct: None,
                    has_preview: false,
                    dhash: None,
                    dominant_colors: Vec::new(),
                }),
                ..Default::default()
            },
            lint_warnings: Vec::new(),
            thumb_key: None,
            preview_key: None,
            review_status: None,
            human_note: String::new(),
            consumer_note: String::new(),
            last_consumer_note: None,
            agent_review: None,
            tags: Vec::new(),
            ignored_by_rule: false,
        }
    }

    #[test]
    fn export_bundle_generates_annotated_pngs_html_md_json_and_respects_reexport_filtering() {
        let dir = tempfile::tempdir().unwrap();
        let vault_root = dir.path();

        let save_blob = |sha: &str, img: RgbaImage| {
            let bp = blob_path(vault_root, sha);
            fs::create_dir_all(bp.parent().unwrap()).unwrap();
            img.save_with_format(&bp, ImageFormat::Png).unwrap();
        };

        // 1. Slice with 0px edge touch
        let mut icon = RgbaImage::from_pixel(64, 64, Rgba([0, 0, 0, 0]));
        for y in 0..50 {
            for x in 0..50 {
                icon.put_pixel(x, y, Rgba([240, 240, 255, 255]));
            }
        }
        save_blob("1111111111111111111111111111111111111111111111111111111111111111", icon);

        // 2. Reference mockup image
        let mockup = RgbaImage::from_pixel(400, 600, Rgba([40, 50, 70, 255]));
        save_blob("2222222222222222222222222222222222222222222222222222222222222222", mockup);

        let entries = vec![
            make_entry(
                "UI/growth/growth_icon_star.png",
                64,
                64,
                "1111111111111111111111111111111111111111111111111111111111111111",
            ),
            make_entry(
                "UI/growth/好感度效果图.png",
                400,
                600,
                "2222222222222222222222222222222222222222222222222222222222222222",
            ),
        ];

        let issues = vec![
            DirectoryReviewIssue {
                id: "P0-01".into(),
                severity: ReviewIssueSeverity::P0,
                category: ReviewIssueCategory::MissingSlice,
                module_path: "UI/growth".into(),
                target_path: String::new(),
                reference_path: "UI/growth/好感度效果图.png".into(),
                title: "缺少突破弹窗底板切图".into(),
                detail: "效果图中部弹窗底板在目录与公共目录中均未找到。".into(),
                fix_action: "请补切弹窗底板 PNG。".into(),
                source: "ai".into(),
                reference_boxes: vec![NormalizedBBox {
                    x: 0.1,
                    y: 0.25,
                    w: 0.8,
                    h: 0.4,
                    label: "缺弹窗底板".into(),
                }],
                included: true,
                ..Default::default()
            },
            DirectoryReviewIssue {
                id: "P1-01".into(),
                severity: ReviewIssueSeverity::P1,
                category: ReviewIssueCategory::EdgeClipping0px,
                module_path: "UI/growth".into(),
                target_path: "UI/growth/growth_icon_star.png".into(),
                reference_path: String::new(),
                title: "切图 0px 贴边（上/左侧）".into(),
                detail: "图标像素顶到画布 0px 边缘。".into(),
                fix_action: "请四周预留 2px 安全边距。".into(),
                source: "deterministic".into(),
                pixel_overlay: "edge_0px".into(),
                included: true,
                ..Default::default()
            },
        ];

        let std_cfg = ReviewStandardConfig::default();
        let (res, updated) = export_directory_review_bundle(
            vault_root,
            "proj-1",
            "大富豪-美术",
            "rev1",
            "UI/growth",
            "codex",
            "gemini-4",
            "发现 1 项漏切与 1 项贴边",
            &entries,
            &issues,
            None,
            &std_cfg,
            None,
        )
        .unwrap();

        assert_eq!(res.p0_count, 1);
        assert_eq!(res.p1_count, 1);
        assert_eq!(res.annotated_slice_count, 1);
        assert_eq!(res.annotated_ref_count, 1);
        assert!(Path::new(&res.html_path).is_file());
        assert!(Path::new(&res.markdown_path).is_file());
        assert!(Path::new(&res.json_path).is_file());

        let slice_rel = updated[1].annotated_slice_rel.as_deref().unwrap();
        let ref_rel = updated[0].annotated_ref_rel.as_deref().unwrap();
        assert!(Path::new(&res.export_dir).join(slice_rel).is_file());
        assert!(Path::new(&res.export_dir).join(ref_rel).is_file());

        let html = fs::read_to_string(&res.html_path).unwrap();
        assert!(html.contains("P0-01"));
        assert!(html.contains(slice_rel));
        assert!(html.contains(ref_rel));
        assert!(html.contains("addEventListener('wheel'"));
        assert!(html.contains("lbZoomAt("));
        assert!(html.contains("lbReset()"));

        // Re-export with P1-01 unchecked -> P1 PNG must be removed and excluded from HTML!
        let mut triaged = updated.clone();
        triaged[1].included = false;
        let (res2, updated2) = export_directory_review_bundle(
            vault_root,
            "proj-1",
            "大富豪-美术",
            "rev1",
            "UI/growth",
            "codex",
            "gemini-4",
            "人工复核后仅保留 P0",
            &entries,
            &triaged,
            None,
            &std_cfg,
            Some(Path::new(&res.export_dir)),
        )
        .unwrap();
        assert_eq!(res2.p0_count, 1);
        assert_eq!(res2.p1_count, 0);
        assert_eq!(res2.annotated_slice_count, 0);
        assert!(updated2[1].annotated_slice_rel.is_none());
        assert!(!Path::new(&res.export_dir).join(slice_rel).exists());

        // NamingTypo issues should render annotated_slice_rel but skip noisy annotated_ref_rel
        let typo_issues = vec![DirectoryReviewIssue {
            id: "P1-01".into(),
            severity: ReviewIssueSeverity::P1,
            category: ReviewIssueCategory::NamingTypo,
            module_path: "UI/growth".into(),
            target_path: "UI/growth/growth_icon_star.png".into(),
            reference_path: "UI/growth/好感度效果图.png".into(),
            title: "命名拼写笔误".into(),
            detail: "文件名拼写笔误".into(),
            fix_action: "请更正文件名".into(),
            source: "hybrid".into(),
            included: true,
            ..Default::default()
        }];
        let (res3, updated3) = export_directory_review_bundle(
            vault_root,
            "proj-1",
            "大富豪-美术",
            "rev1",
            "UI/growth",
            "codex",
            "gemini-4",
            "仅命名拼写问题",
            &entries,
            &typo_issues,
            None,
            &std_cfg,
            Some(Path::new(&res.export_dir)),
        )
        .unwrap();
        assert_eq!(res3.annotated_slice_count, 1);
        assert_eq!(res3.annotated_ref_count, 0);
        assert!(updated3[0].annotated_slice_rel.is_some());
        assert!(updated3[0].annotated_ref_rel.is_none());
    }

    #[test]
    fn refine_reference_boxes_fixes_drifted_ocr_icon_font_spec_and_template_match() {
        // 1. OCR font-spec cluster snapping + direct quoted text snapping (P1-03 style)
        let ref_sheet = RgbaImage::from_pixel(1000, 900, Rgba([18, 18, 24, 255]));
        let ocr = OcrImageResult {
            sha256: "deadbeef".into(),
            engine_key: "pp-ocrv5-mobile".into(),
            image_width: 1000,
            image_height: 900,
            tiled: false,
            lines: vec![
                OcrTextLine {
                    text: "使用中".into(),
                    confidence: 0.99,
                    x: 0.413,
                    y: 0.520,
                    w: 0.015,
                    h: 0.043,
                    px_box: [413, 468, 428, 507],
                },
                OcrTextLine {
                    text: "玉楷書激無料版v7改Regular".into(),
                    confidence: 0.98,
                    x: 0.134,
                    y: 0.528,
                    w: 0.170,
                    h: 0.013,
                    px_box: [134, 475, 304, 487],
                },
                OcrTextLine {
                    text: "46px".into(),
                    confidence: 1.0,
                    x: 0.133,
                    y: 0.545,
                    w: 0.031,
                    h: 0.015,
                    px_box: [133, 490, 164, 504],
                },
                OcrTextLine {
                    text: "颜色：ffffff".into(),
                    confidence: 1.0,
                    x: 0.134,
                    y: 0.563,
                    w: 0.064,
                    h: 0.013,
                    px_box: [134, 507, 198, 518],
                },
            ],
            duration_ms: 10,
            from_cache: true,
            created_at: 0,
        };
        let mut p13 = DirectoryReviewIssue {
            id: "P1-03".into(),
            severity: ReviewIssueSeverity::P1,
            category: ReviewIssueCategory::TextSpecConflict,
            title: "「使用中」程序字标注与烤字切图冲突".into(),
            detail: "标注图给出了程序字规格（Regular / 46px / 颜色 ffffff），但切图已烤字「使用中」。".into(),
            reference_boxes: vec![
                NormalizedBBox {
                    x: 0.405,
                    y: 0.415, // drifted UP by ~10.5%!
                    w: 0.045,
                    h: 0.105,
                    label: "角标位置".into(),
                },
                NormalizedBBox {
                    x: 0.145,
                    y: 0.505, // drifted UP and truncated on left/right/bottom!
                    w: 0.145,
                    h: 0.055,
                    label: "程序字规格标注".into(),
                },
            ],
            ..Default::default()
        };
        let dummy_slice = RgbaImage::from_pixel(40, 90, Rgba([180, 130, 110, 255]));
        refine_issue_reference_boxes(&mut p13, &ref_sheet, Some(&dummy_slice), Some(&ocr));
        // Box 0 must now enclose 「使用中」 (y=0.520..0.563)
        assert!(p13.reference_boxes[0].y <= 0.520 && p13.reference_boxes[0].y + p13.reference_boxes[0].h >= 0.563);
        // Box 1 must now enclose the full 3-line font spec (x=0.133..0.304, y=0.528..0.576)
        assert!(p13.reference_boxes[1].x <= 0.133);
        assert!(p13.reference_boxes[1].x + p13.reference_boxes[1].w >= 0.304);
        assert!(p13.reference_boxes[1].y <= 0.528);
        assert!(p13.reference_boxes[1].y + p13.reference_boxes[1].h >= 0.576);

        // 2. Directional icon-beside-text pixel snapping (P0-02 style: sakura icon left of "Lv.1")
        let mut popup = RgbaImage::from_pixel(540, 1200, Rgba([26, 30, 48, 255]));
        // Draw bright blue-purple icon at x=58..76 (0.107..0.141), y=408..426 (0.340..0.355)
        for y in 408..426 {
            for x in 58..76 {
                popup.put_pixel(x, y, Rgba([150, 165, 255, 255]));
            }
        }
        // Clean dark gap at x=77..83, then yellow "Lv.1" glyphs at x=84..128
        for y in 408..426 {
            for x in 84..128 {
                popup.put_pixel(x, y, Rgba([250, 220, 140, 255]));
            }
        }
        let ocr_popup = OcrImageResult {
            sha256: "popup".into(),
            engine_key: "pp-ocrv5-mobile".into(),
            image_width: 540,
            image_height: 1200,
            tiled: false,
            lines: vec![OcrTextLine {
                text: "Lv.1".into(),
                confidence: 0.99,
                x: 0.107, // simulate OCR grouping icon+text together (just like RapidOCR did!)
                y: 0.340,
                w: 0.130,
                h: 0.016,
                px_box: [58, 408, 128, 427],
            }],
            duration_ms: 10,
            from_cache: true,
            created_at: 0,
        };
        let mut p02 = DirectoryReviewIssue {
            id: "P0-02".into(),
            severity: ReviewIssueSeverity::P0,
            category: ReviewIssueCategory::MissingSlice,
            title: "缺少弹窗蓝紫色小樱花图标".into(),
            detail: "效果图中各等级标题（Lv.1~Lv.4）左侧有一朵蓝紫色五瓣小樱花图标。".into(),
            reference_boxes: vec![NormalizedBBox {
                x: 0.145, // drifted right onto the "L" of Lv.1!
                y: 0.340,
                w: 0.040,
                h: 0.020,
                label: "缺少蓝紫色小樱花图标".into(),
            }],
            ..Default::default()
        };
        refine_issue_reference_boxes(&mut p02, &popup, None, Some(&ocr_popup));
        // Must snap left onto the icon (center near x=0.124, not 0.165!)
        let cx = p02.reference_boxes[0].x + p02.reference_boxes[0].w * 0.5;
        assert!((cx - 0.124).abs() < 0.015, "expected icon center ~0.124, got {}", cx);

        // 3. Multi-scale local template matching snapping a drifted slice box on portrait mockup
        let mut mockup = RgbaImage::from_pixel(540, 1200, Rgba([22, 26, 36, 255]));
        let mut badge = RgbaImage::from_pixel(60, 100, Rgba([0, 0, 0, 0]));
        for y in 6..94 {
            for x in 6..54 {
                let c = if (x + y) % 10 < 5 {
                    Rgba([235, 110, 90, 255])
                } else {
                    Rgba([250, 235, 195, 255])
                };
                badge.put_pixel(x, y, c);
                mockup.put_pixel(120 + x, 600 + y, c); // true position: x=0.222, y=0.500
            }
        }
        let mut drifted_slice = DirectoryReviewIssue {
            id: "P0-09".into(),
            severity: ReviewIssueSeverity::P0,
            category: ReviewIssueCategory::WrongSlice,
            title: "角标图案差异".into(),
            reference_boxes: vec![NormalizedBBox {
                x: 0.22,
                y: 0.40, // drifted UP by 0.10 (120px)
                w: 0.11,
                h: 0.085,
                label: "角标位置".into(),
            }],
            ..Default::default()
        };
        refine_issue_reference_boxes(&mut drifted_slice, &mockup, Some(&badge), None);
        assert!(
            (drifted_slice.reference_boxes[0].y - 0.50).abs() < 0.025,
            "expected template match y~0.50, got {}",
            drifted_slice.reference_boxes[0].y
        );

        // 4. Fullscreen box is preserved and rendered as dashed inset banner
        let mut fs_issue = DirectoryReviewIssue {
            id: "P0-03".into(),
            severity: ReviewIssueSeverity::P0,
            category: ReviewIssueCategory::MissingSlice,
            title: "全屏背景差异".into(),
            reference_boxes: vec![NormalizedBBox {
                x: 0.0,
                y: 0.0,
                w: 1.0,
                h: 1.0,
                label: "缺少教堂背景".into(),
            }],
            ..Default::default()
        };
        refine_issue_reference_boxes(&mut fs_issue, &mockup, None, None);
        assert_eq!(fs_issue.reference_boxes[0].w, 1.0);
        let mut svg = String::new();
        append_bbox_svg(&mut svg, &fs_issue.reference_boxes, 18, 18, 540, 1200, "#EF4444", "P0-03");
        assert!(svg.contains("stroke-dasharray=\"10,6\""));
        assert!(svg.contains("P0-03 全屏：缺少教堂背景"));
    }
}
