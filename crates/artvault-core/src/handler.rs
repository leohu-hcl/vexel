use std::fs;
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageReader};

use crate::error::{Result, VaultError};
use crate::models::{AssetKind, AssetMeta, ImageMeta};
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
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "svg"
        )
    }

    pub fn decode_to_rgba(rel_path: &str, file_path: &Path) -> Result<(DynamicImage, String)> {
        let ext = extension_lower(rel_path);
        if ext == "svg" {
            let data = fs::read(file_path)?;
            let img = rasterize_svg(&data, 1024)?;
            return Ok((img, "svg".into()));
        }

        let reader = ImageReader::open(file_path)?
            .with_guessed_format()
            .map_err(VaultError::Io)?;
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
        _preview_out: &Path,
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
            let tmp = thumb_out.with_extension("png.tmp");
            if thumb.save_with_format(&tmp, image::ImageFormat::Png).is_ok() {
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
                }),
                psd: None,
            },
            has_thumb,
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
        _blob_file: &Path,
        _thumb_out: &Path,
        _preview_out: &Path,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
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
        "psd" | "psb" => "image/vnd.adobe.photoshop",
        "json" => "application/json",
        "txt" | "md" => "text/plain",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
    .to_string()
}
