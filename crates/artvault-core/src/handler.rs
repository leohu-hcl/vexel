use std::fs;
use std::io::Read;
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat, ImageReader};

use crate::error::{Result, VaultError};
use crate::models::{AssetKind, AssetMeta, AudioMeta, ImageMeta, SpineMeta};
use crate::psd_handler::PsdHandler;

pub struct HandlerOutput {
    pub asset_kind: AssetKind,
    pub mime_type: String,
    pub meta: AssetMeta,
    pub has_thumb: bool,
    pub has_preview: bool,
}

/// Plugin trait for asset inspection & thumbnail/preview extraction.
/// Phase 1 ships ImageHandler + PsdHandler + GenericFileHandler; Phase 2+ can register Spine/Sequence/Audio/Font handlers.
pub trait AssetHandler: Send + Sync {
    fn kind(&self) -> AssetKind;
    fn can_handle(&self, rel_path: &str) -> bool;
    fn inspect(
        &self,
        rel_path: &str,
        blob_file: &Path,
        thumb_out: &Path,
        preview_out: &Path,
    ) -> Result<HandlerOutput>;
}

pub struct ImageHandler;

impl ImageHandler {
    pub fn is_supported_ext(ext: &str) -> bool {
        matches!(
            ext,
            "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "gif"
                | "bmp"
                | "svg"
                | "tga"
                | "tif"
                | "tiff"
                | "exr"
        )
    }

    pub fn needs_web_preview(ext: &str) -> bool {
        matches!(ext, "tga" | "tif" | "tiff" | "exr")
    }

    pub fn decode_to_rgba(rel_path: &str, file_path: &Path) -> Result<(DynamicImage, String)> {
        let ext = extension_lower(rel_path);
        if ext == "svg" {
            let data = fs::read(file_path)?;
            let img = rasterize_svg(&data, 1024)?;
            return Ok((img, "svg".into()));
        }

        let mut reader = ImageReader::open(file_path)?
            .with_guessed_format()
            .map_err(VaultError::Io)?;
        if reader.format().is_none() {
            if let Some(by_ext) = ImageFormat::from_extension(&ext) {
                reader.set_format(by_ext);
            }
        }
        let fmt = reader
            .format()
            .map(|f| format!("{:?}", f).to_lowercase())
            .unwrap_or_else(|| ext.to_string());
        let img = reader.decode()?;
        Ok((img, fmt))
    }
}

pub fn rasterize_svg(data: &[u8], max_side: u32) -> Result<DynamicImage> {
    let opt = resvg::usvg::Options::default();
    let tree = resvg::usvg::Tree::from_data(data, &opt)
        .map_err(|e| VaultError::Internal(format!("SVG parse error: {}", e)))?;
    let sz = tree.size();
    let orig_w = sz.width().max(1.0);
    let orig_h = sz.height().max(1.0);
    let scale = if orig_w.max(orig_h) > max_side as f32 {
        max_side as f32 / orig_w.max(orig_h)
    } else {
        1.0
    };
    let w = ((orig_w * scale).round() as u32).max(1);
    let h = ((orig_h * scale).round() as u32).max(1);
    let mut pixmap = resvg::tiny_skia::Pixmap::new(w, h)
        .ok_or_else(|| VaultError::Internal("Failed to allocate SVG pixmap".into()))?;
    let transform = resvg::tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    // tiny_skia uses premultiplied RGBA; un-premultiply for clean DynamicImage
    let mut raw = pixmap.take();
    for px in raw.chunks_exact_mut(4) {
        let a = px[3] as u16;
        if a > 0 && a < 255 {
            px[0] = ((px[0] as u16 * 255) / a).min(255) as u8;
            px[1] = ((px[1] as u16 * 255) / a).min(255) as u8;
            px[2] = ((px[2] as u16 * 255) / a).min(255) as u8;
        }
    }
    let rgba = image::RgbaImage::from_raw(w, h, raw)
        .ok_or_else(|| VaultError::Internal("Invalid SVG RGBA buffer".into()))?;
    Ok(DynamicImage::ImageRgba8(rgba))
}

fn compute_transparent_margin_pct(img: &DynamicImage) -> Option<f32> {
    if !img.color().has_alpha() {
        return Some(0.0);
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return None;
    }
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut any_opaque = false;

    for (x, y, px) in rgba.enumerate_pixels() {
        if px[3] > 2 {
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
        return Some(100.0);
    }
    let bbox_w = (max_x - min_x + 1) as f64;
    let bbox_h = (max_y - min_y + 1) as f64;
    let total = (w as f64) * (h as f64);
    let margin_pct = (1.0 - (bbox_w * bbox_h) / total) * 100.0;
    Some((margin_pct.max(0.0).min(100.0)) as f32)
}

/// Compute 64-bit 9×8 horizontal gradient perceptual difference hash (dHash) encoded as 16-char hex.
/// Premultiplies RGB by alpha so transparent pixels (`A=0`) with arbitrary bleed colors never skew gradients.
pub fn compute_image_dhash(img: &DynamicImage) -> String {
    let small = img.resize_exact(9, 8, FilterType::Triangle).to_rgba8();
    let luma = |x: u32, y: u32| -> u32 {
        let p = small.get_pixel(x, y).0;
        let a = p[3] as u32;
        let r = (p[0] as u32 * a) / 255;
        let g = (p[1] as u32 * a) / 255;
        let b = (p[2] as u32 * a) / 255;
        // Standard Rec.601 luma scaled by 1000
        299 * r + 587 * g + 114 * b
    };
    let mut bits: u64 = 0;
    for y in 0..8u32 {
        for x in 0..8u32 {
            if luma(x, y) > luma(x + 1, y) {
                bits |= 1u64 << (y * 8 + x);
            }
        }
    }
    format!("{:016x}", bits)
}

/// Extract up to 3 visually distinct dominant opaque colors (`#RRGGBB`) using quantized 4-bit RGB buckets.
pub fn compute_dominant_colors(img: &DynamicImage) -> Vec<String> {
    let small = if img.width() > 64 || img.height() > 64 {
        img.thumbnail(64, 64)
    } else {
        img.clone()
    };
    let rgba = small.to_rgba8();
    let mut buckets: std::collections::HashMap<(u8, u8, u8), (u64, u64, u64, u64)> =
        std::collections::HashMap::new();
    for p in rgba.pixels() {
        if p[3] < 48 {
            continue;
        }
        let key = (p[0] >> 4, p[1] >> 4, p[2] >> 4);
        let entry = buckets.entry(key).or_insert((0, 0, 0, 0));
        entry.0 += 1;
        entry.1 += p[0] as u64;
        entry.2 += p[1] as u64;
        entry.3 += p[2] as u64;
    }
    if buckets.is_empty() {
        return Vec::new();
    }
    let mut sorted: Vec<(u64, u8, u8, u8)> = buckets
        .into_values()
        .map(|(cnt, sr, sg, sb)| {
            (
                cnt,
                (sr / cnt).min(255) as u8,
                (sg / cnt).min(255) as u8,
                (sb / cnt).min(255) as u8,
            )
        })
        .collect();
    sorted.sort_by(|a, b| b.0.cmp(&a.0));

    let mut chosen: Vec<(u8, u8, u8)> = Vec::new();
    for &(_, r, g, b) in &sorted {
        if chosen.len() >= 3 {
            break;
        }
        let distinct = chosen.iter().all(|&(cr, cg, cb)| {
            let dr = r as i32 - cr as i32;
            let dg = g as i32 - cg as i32;
            let db = b as i32 - cb as i32;
            dr * dr + dg * dg + db * db >= 38 * 38
        });
        if distinct {
            chosen.push((r, g, b));
        }
    }
    if chosen.is_empty() {
        let (_, r, g, b) = sorted[0];
        chosen.push((r, g, b));
    }
    chosen
        .into_iter()
        .map(|(r, g, b)| format!("#{:02X}{:02X}{:02X}", r, g, b))
        .collect()
}

impl AssetHandler for ImageHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Image
    }

    fn can_handle(&self, rel_path: &str) -> bool {
        Self::is_supported_ext(&extension_lower(rel_path))
    }

    fn inspect(
        &self,
        rel_path: &str,
        blob_file: &Path,
        thumb_out: &Path,
        preview_out: &Path,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
        let mime = guess_mime(&ext);

        let (img, fmt, orig_w, orig_h) = if ext == "svg" {
            let data = fs::read(blob_file)?;
            let opt = resvg::usvg::Options::default();
            let tree = resvg::usvg::Tree::from_data(&data, &opt)
                .map_err(|e| VaultError::Internal(format!("SVG parse error: {}", e)))?;
            let sz = tree.size();
            let ow = sz.width().round().max(1.0) as u32;
            let oh = sz.height().round().max(1.0) as u32;
            let rendered = rasterize_svg(&data, 512)?;
            (rendered, "svg".to_string(), ow, oh)
        } else {
            let (decoded, fmt) = Self::decode_to_rgba(rel_path, blob_file)?;
            let (w, h) = decoded.dimensions();
            (decoded, fmt, w, h)
        };

        let color = img.color();
        let has_alpha = color.has_alpha();
        let color_type = format!("{:?}", color);
        let transparent_margin_pct = compute_transparent_margin_pct(&img);
        let dhash = Some(compute_image_dhash(&img));
        let dominant_colors = compute_dominant_colors(&img);

        // Non-web-native formats (TGA / TIFF / EXR) cannot be rendered directly by Chromium WebView2:
        // generate a high-res PNG preview (capped at 2048px) so UI diffing and AI review work natively.
        let mut has_preview = false;
        if Self::needs_web_preview(&ext) {
            if preview_out.exists() {
                has_preview = true;
            } else {
                if let Some(parent) = preview_out.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let prev = if img.width() > 2048 || img.height() > 2048 {
                    img.resize(2048, 2048, FilterType::Triangle)
                } else {
                    img.clone()
                };
                let tmp = preview_out.with_extension("png.tmp");
                let prev_rgba = DynamicImage::ImageRgba8(prev.to_rgba8());
                if prev_rgba.save_with_format(&tmp, ImageFormat::Png).is_ok() {
                    if fs::rename(&tmp, preview_out).is_ok() || preview_out.exists() {
                        let _ = fs::remove_file(&tmp);
                        has_preview = true;
                    }
                }
            }
        }

        let mut has_thumb = thumb_out.exists();
        if !has_thumb {
            if let Some(parent) = thumb_out.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let thumb = if img.width() > 256 || img.height() > 256 {
                img.resize(256, 256, FilterType::Triangle)
            } else {
                img
            };
            let thumb_rgba = DynamicImage::ImageRgba8(thumb.to_rgba8());
            let tmp = thumb_out.with_extension("png.tmp");
            if thumb_rgba.save_with_format(&tmp, ImageFormat::Png).is_ok() {
                if fs::rename(&tmp, thumb_out).is_ok() || thumb_out.exists() {
                    let _ = fs::remove_file(&tmp);
                    has_thumb = true;
                }
            }
        }

        Ok(HandlerOutput {
            asset_kind: AssetKind::Image,
            mime_type: mime,
            meta: AssetMeta {
                image: Some(ImageMeta {
                    width: orig_w,
                    height: orig_h,
                    has_alpha,
                    color_type,
                    format: fmt,
                    transparent_margin_pct,
                    has_preview,
                    dhash,
                    dominant_colors,
                }),
                psd: None,
                audio: None,
                spine: None,
            },
            has_thumb,
            has_preview,
        })
    }
}

/// Parse basic WAV header metadata (RIFF/WAVE `fmt ` + `data` chunks) without external dependencies.
fn parse_wav_header(path: &Path) -> Option<(u32, u16, Option<f32>)> {
    let mut f = fs::File::open(path).ok()?;
    let mut buf = [0u8; 4096];
    let n = f.read(&mut buf).ok()?;
    if n < 44 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    let mut channels: Option<u16> = None;
    let mut sample_rate: Option<u32> = None;
    let mut byte_rate: Option<u32> = None;
    let mut data_size: Option<u32> = None;

    while pos + 8 <= n {
        let id = &buf[pos..pos + 4];
        let chunk_sz = u32::from_le_bytes(buf[pos + 4..pos + 8].try_into().ok()?);
        let body_start = pos + 8;
        if id == b"fmt " && body_start + 16 <= n {
            channels = Some(u16::from_le_bytes(buf[body_start + 2..body_start + 4].try_into().ok()?));
            sample_rate = Some(u32::from_le_bytes(buf[body_start + 4..body_start + 8].try_into().ok()?));
            byte_rate = Some(u32::from_le_bytes(buf[body_start + 8..body_start + 12].try_into().ok()?));
        } else if id == b"data" {
            data_size = Some(chunk_sz);
            break;
        }
        let step = 8usize.saturating_add(chunk_sz as usize).saturating_add((chunk_sz as usize) & 1);
        if step == 0 || pos + step <= pos {
            break;
        }
        pos += step;
    }

    let sr = sample_rate?;
    let ch = channels?;
    let dur = match (data_size, byte_rate) {
        (Some(ds), Some(br)) if br > 0 => Some((ds as f64 / br as f64) as f32),
        _ => None,
    };
    Some((sr, ch, dur))
}

pub struct AudioHandler;

impl AudioHandler {
    pub fn is_supported_ext(ext: &str) -> bool {
        matches!(ext, "wav" | "mp3" | "ogg" | "flac" | "m4a" | "aac")
    }
}

impl AssetHandler for AudioHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Audio
    }

    fn can_handle(&self, rel_path: &str) -> bool {
        Self::is_supported_ext(&extension_lower(rel_path))
    }

    fn inspect(
        &self,
        rel_path: &str,
        blob_file: &Path,
        _thumb_out: &Path,
        _preview_out: &Path,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
        let (sample_rate, channels, duration_secs) = if ext == "wav" {
            match parse_wav_header(blob_file) {
                Some((sr, ch, dur)) => (Some(sr), Some(ch), dur),
                None => (None, None, None),
            }
        } else {
            (None, None, None)
        };
        Ok(HandlerOutput {
            asset_kind: AssetKind::Audio,
            mime_type: guess_mime(&ext),
            meta: AssetMeta {
                audio: Some(AudioMeta {
                    format: ext,
                    duration_secs,
                    sample_rate,
                    channels,
                }),
                ..AssetMeta::default()
            },
            has_thumb: false,
            has_preview: false,
        })
    }
}

pub struct SpineHandler;

impl SpineHandler {
    pub fn is_supported_ext(ext: &str) -> bool {
        matches!(ext, "atlas" | "skel" | "spine")
    }

    pub fn is_atlas_path(rel_path: &str) -> bool {
        let lower = rel_path.to_ascii_lowercase();
        lower.ends_with(".atlas") || lower.ends_with(".atlas.txt")
    }

    pub fn is_binary_skel_path(rel_path: &str) -> bool {
        let lower = rel_path.to_ascii_lowercase();
        lower.ends_with(".skel") || lower.ends_with(".skel.bytes")
    }

    /// Best-effort Spine version sniff from the header of a binary `.skel` / `.skel.bytes` file.
    pub fn sniff_binary_skel_version(path: &Path) -> Option<String> {
        let mut f = fs::File::open(path).ok()?;
        let mut buf = [0u8; 160];
        let n = f.read(&mut buf).ok()?;
        let slice = &buf[..n];
        // Scan for ASCII version like "3.8.99", "4.0.64", "4.1.24", "4.2.33", "4.3.1"
        for i in 0..slice.len().saturating_sub(3) {
            let c = slice[i];
            if (c == b'3' || c == b'4') && slice[i + 1] == b'.' && slice[i + 2].is_ascii_digit() {
                let mut end = i + 2;
                let mut dots = 1usize;
                while end < slice.len() {
                    let b = slice[end];
                    if b.is_ascii_digit() {
                        end += 1;
                    } else if b == b'.' && dots < 2 && end + 1 < slice.len() && slice[end + 1].is_ascii_digit() {
                        dots += 1;
                        end += 1;
                    } else {
                        break;
                    }
                }
                if let Ok(s) = std::str::from_utf8(&slice[i..end]) {
                    if s.len() >= 3 && s.len() <= 16 {
                        return Some(s.to_string());
                    }
                }
            }
        }
        None
    }

    /// Extract texture page filenames & region count from a Spine `.atlas` text file.
    pub fn parse_atlas_info(content: &str) -> (Vec<String>, usize) {
        let mut pages = Vec::new();
        let mut region_count = 0usize;
        for raw_line in content.lines() {
            let trimmed = raw_line.trim().trim_start_matches('\u{feff}');
            if trimmed.is_empty() || trimmed.contains(':') {
                continue;
            }
            let lower = trimmed.to_ascii_lowercase();
            let looks_like_image = lower.ends_with(".png")
                || lower.ends_with(".jpg")
                || lower.ends_with(".jpeg")
                || lower.ends_with(".webp")
                || lower.ends_with(".tga");
            if looks_like_image {
                if !pages.iter().any(|p: &String| p == trimmed) {
                    pages.push(trimmed.to_string());
                }
            } else if !raw_line.starts_with(' ') && !raw_line.starts_with('\t') {
                region_count += 1;
            }
        }
        (pages, region_count)
    }

    /// Detect & parse a Spine skeleton `.json` export (must contain `skeleton` + (`bones` or `animations`)).
    pub fn try_parse_spine_json(path: &Path) -> Option<SpineMeta> {
        let meta = fs::metadata(path).ok()?;
        if meta.len() > 16 * 1024 * 1024 {
            return None;
        }
        let raw = fs::read_to_string(path).ok()?;
        let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let obj = val.as_object()?;
        let skel = obj.get("skeleton")?.as_object()?;
        let has_bones = obj.get("bones").and_then(|v| v.as_array()).is_some();
        let has_anims = obj.get("animations").and_then(|v| v.as_object()).is_some();
        if !has_bones && !has_anims {
            return None;
        }
        let spine_version = skel
            .get("spine")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let bone_count = obj
            .get("bones")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let slot_count = obj
            .get("slots")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let skin_names: Vec<String> = match obj.get("skins") {
            // Spine 3.8+ array format: [{ "name": "default", ... }]
            Some(serde_json::Value::Array(arr)) => arr
                .iter()
                .filter_map(|s| s.get("name").and_then(|n| n.as_str()).map(|x| x.to_string()))
                .take(64)
                .collect(),
            // Spine <=3.7 object format: { "default": { ... } }
            Some(serde_json::Value::Object(map)) => map.keys().take(64).cloned().collect(),
            _ => Vec::new(),
        };
        let mut animation_names: Vec<String> = obj
            .get("animations")
            .and_then(|v| v.as_object())
            .map(|map| map.keys().take(128).cloned().collect())
            .unwrap_or_default();
        animation_names.sort();

        Some(SpineMeta {
            role: "skeleton".to_string(),
            atlas_pages: Vec::new(),
            region_count: 0,
            spine_version,
            bone_count,
            slot_count,
            skin_names,
            animation_names,
        })
    }
}

impl AssetHandler for SpineHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Spine
    }

    fn can_handle(&self, rel_path: &str) -> bool {
        Self::is_supported_ext(&extension_lower(rel_path))
            || Self::is_atlas_path(rel_path)
            || Self::is_binary_skel_path(rel_path)
    }

    fn inspect(
        &self,
        rel_path: &str,
        blob_file: &Path,
        _thumb_out: &Path,
        _preview_out: &Path,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
        let (role, atlas_pages, region_count, spine_version) = if Self::is_atlas_path(rel_path) {
            let (pages, rc) = fs::read_to_string(blob_file)
                .map(|txt| Self::parse_atlas_info(&txt))
                .unwrap_or_default();
            ("atlas".to_string(), pages, rc, None)
        } else if Self::is_binary_skel_path(rel_path) {
            let ver = Self::sniff_binary_skel_version(blob_file);
            ("skeleton".to_string(), Vec::new(), 0, ver)
        } else {
            ("project".to_string(), Vec::new(), 0, None)
        };
        Ok(HandlerOutput {
            asset_kind: AssetKind::Spine,
            mime_type: guess_mime(&ext),
            meta: AssetMeta {
                spine: Some(SpineMeta {
                    role,
                    atlas_pages,
                    region_count,
                    spine_version,
                    bone_count: 0,
                    slot_count: 0,
                    skin_names: Vec::new(),
                    animation_names: Vec::new(),
                }),
                ..AssetMeta::default()
            },
            has_thumb: false,
            has_preview: false,
        })
    }
}

pub struct FontHandler;

impl FontHandler {
    pub fn is_supported_ext(ext: &str) -> bool {
        matches!(ext, "ttf" | "otf" | "woff" | "woff2" | "ttc")
    }
}

impl AssetHandler for FontHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Font
    }

    fn can_handle(&self, rel_path: &str) -> bool {
        Self::is_supported_ext(&extension_lower(rel_path))
    }

    fn inspect(
        &self,
        rel_path: &str,
        _blob_file: &Path,
        _thumb_out: &Path,
        _preview_out: &Path,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
        Ok(HandlerOutput {
            asset_kind: AssetKind::Font,
            mime_type: guess_mime(&ext),
            meta: AssetMeta::default(),
            has_thumb: false,
            has_preview: false,
        })
    }
}

pub struct GenericFileHandler;

impl AssetHandler for GenericFileHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Generic
    }

    fn can_handle(&self, _rel_path: &str) -> bool {
        true
    }

    fn inspect(
        &self,
        rel_path: &str,
        blob_file: &Path,
        _thumb_out: &Path,
        _preview_out: &Path,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
        // Upgrade Spine skeleton `.json` exports automatically with structured skeleton/skin/animation metadata
        if ext == "json" {
            if let Some(spine_meta) = SpineHandler::try_parse_spine_json(blob_file) {
                return Ok(HandlerOutput {
                    asset_kind: AssetKind::Spine,
                    mime_type: guess_mime(&ext),
                    meta: AssetMeta {
                        spine: Some(spine_meta),
                        ..AssetMeta::default()
                    },
                    has_thumb: false,
                    has_preview: false,
                });
            }
        }
        Ok(HandlerOutput {
            asset_kind: AssetKind::Generic,
            mime_type: guess_mime(&ext),
            meta: AssetMeta::default(),
            has_thumb: false,
            has_preview: false,
        })
    }
}

pub struct HandlerRegistry {
    handlers: Vec<Box<dyn AssetHandler>>,
}

impl HandlerRegistry {
    pub fn default_registry() -> Self {
        Self {
            handlers: vec![
                Box::new(ImageHandler),
                Box::new(PsdHandler),
                Box::new(AudioHandler),
                Box::new(SpineHandler),
                Box::new(FontHandler),
                Box::new(GenericFileHandler),
            ],
        }
    }

    pub fn classify(&self, rel_path: &str) -> (AssetKind, String) {
        let ext = extension_lower(rel_path);
        for h in &self.handlers {
            if h.can_handle(rel_path) {
                return (h.kind(), guess_mime(&ext));
            }
        }
        (AssetKind::Generic, guess_mime(&ext))
    }

    pub fn inspect(
        &self,
        rel_path: &str,
        blob_file: &Path,
        thumb_out: &Path,
        preview_out: &Path,
    ) -> HandlerOutput {
        for h in &self.handlers {
            if h.can_handle(rel_path) {
                match h.inspect(rel_path, blob_file, thumb_out, preview_out) {
                    Ok(out) => return out,
                    Err(_) => {
                        // Fall back cleanly to generic metadata if file is malformed/corrupt
                        break;
                    }
                }
            }
        }
        let ext = extension_lower(rel_path);
        HandlerOutput {
            asset_kind: AssetKind::Generic,
            mime_type: guess_mime(&ext),
            meta: AssetMeta::default(),
            has_thumb: false,
            has_preview: false,
        }
    }

    /// Lightweight inspection directly against a NAS source file for `metadata_only` large files
    /// (currently extracts PSD/PSB dimensions, layers, thumbnail & preview PNG without copying raw bytes into CAS).
    pub fn inspect_metadata_only(
        &self,
        rel_path: &str,
        source_file: &Path,
        thumb_out: &Path,
        preview_out: &Path,
    ) -> HandlerOutput {
        let ext = extension_lower(rel_path);
        if PsdHandler::is_supported_ext(&ext) {
            if let Ok(out) = PsdHandler.inspect_with_preview(
                rel_path,
                source_file,
                thumb_out,
                preview_out,
                false,
            ) {
                return out;
            }
        }
        let (kind, mime) = self.classify(rel_path);
        HandlerOutput {
            asset_kind: kind,
            mime_type: mime,
            meta: AssetMeta::default(),
            has_thumb: false,
            has_preview: false,
        }
    }
}

pub fn extension_lower(rel_path: &str) -> String {
    Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default()
}

pub fn guess_mime(ext: &str) -> String {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "tga" => "image/x-tga",
        "tif" | "tiff" => "image/tiff",
        "exr" => "image/x-exr",
        "psd" | "psb" => "image/vnd.adobe.photoshop",
        "json" => "application/json",
        "txt" | "md" | "atlas" => "text/plain",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "aac" => "audio/mp4",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
    .to_string()
}
