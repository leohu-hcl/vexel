use std::fs::{self, File};
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat, ImageReader, Rgba, RgbaImage};
use serde::Serialize;
use sha2::{Digest, Sha256};

use vexel_kernel::{AssetKind, AssetLocator, AssetRef, KernelError, KernelResult};

pub mod psd;
pub use psd::{
    composite_psd_layers_image, decode_psd_thumb, decode_psd_visual, inspect_psd_details,
    render_psd_layers, PsdInspectResult, PsdLayerInfo, PsdRenderLayersResult,
};

/// Small Chromium-native image files under this threshold are served directly for thumbnails
/// without decoding, resizing, or PNG re-encoding.
const DIRECT_WEB_THUMB_MAX_BYTES: u64 = 256 * 1024;
const MAX_EPHEMERAL_FILES: usize = 48;
static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static EPHEMERAL_COUNTER: AtomicU64 = AtomicU64::new(0);

fn is_web_native_image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp")
}

fn normalize_ext(file_path: &Path, ext_hint: &str) -> String {
    if ext_hint.is_empty() {
        extension_lower(&file_path.to_string_lossy())
    } else {
        ext_hint.trim_start_matches('.').to_ascii_lowercase()
    }
}

fn write_fast_png_atomic(dir: &Path, key: &str, img: &DynamicImage) -> KernelResult<PathBuf> {
    let out = dir.join(format!("{key}.png"));
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!("{key}.{}.{seq}.tmp.png", std::process::id()));
    let file = File::create(&tmp)?;
    let writer = BufWriter::with_capacity(64 * 1024, file);
    let encoder =
        PngEncoder::new_with_quality(writer, CompressionType::Fast, PngFilterType::NoFilter);
    if let Err(e) = img.write_with_encoder(encoder) {
        let _ = fs::remove_file(&tmp);
        return Err(KernelError::Internal(format!("encode png cache failed: {e}")));
    }
    if fs::rename(&tmp, &out).is_err() {
        if out.exists() {
            let _ = fs::remove_file(&tmp);
        } else {
            // Fallback copy+remove in case Windows AV briefly holds the destination lock
            fs::copy(&tmp, &out)?;
            let _ = fs::remove_file(&tmp);
        }
    }
    Ok(out)
}

pub fn extension_lower(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn classify_asset(rel_path: &str) -> (AssetKind, &'static str) {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with(".atlas.txt") {
        return (AssetKind::Spine, "text/plain; charset=utf-8");
    }
    if lower.ends_with(".skel.bytes") {
        return (AssetKind::Spine, "application/octet-stream");
    }
    let ext = extension_lower(rel_path);
    match ext.as_str() {
        "png" => (AssetKind::Image, "image/png"),
        "jpg" | "jpeg" => (AssetKind::Image, "image/jpeg"),
        "webp" => (AssetKind::Image, "image/webp"),
        "gif" => (AssetKind::Image, "image/gif"),
        "bmp" => (AssetKind::Image, "image/bmp"),
        "svg" => (AssetKind::Image, "image/svg+xml"),
        "tga" => (AssetKind::Image, "image/x-tga"),
        "tif" | "tiff" => (AssetKind::Image, "image/tiff"),
        "exr" => (AssetKind::Image, "image/x-exr"),
        "psd" | "psb" => (AssetKind::Psd, "image/vnd.adobe.photoshop"),
        "skel" | "atlas" => (AssetKind::Spine, "application/octet-stream"),
        "ttf" => (AssetKind::Font, "font/ttf"),
        "otf" => (AssetKind::Font, "font/otf"),
        "woff" => (AssetKind::Font, "font/woff"),
        "woff2" => (AssetKind::Font, "font/woff2"),
        "mp3" => (AssetKind::Audio, "audio/mpeg"),
        "wav" => (AssetKind::Audio, "audio/wav"),
        "ogg" => (AssetKind::Audio, "audio/ogg"),
        "mp4" => (AssetKind::Video, "video/mp4"),
        "webm" => (AssetKind::Video, "video/webm"),
        "mov" => (AssetKind::Video, "video/quicktime"),
        "glb" | "gltf" | "fbx" | "obj" => (AssetKind::Model3d, "model/gltf-binary"),
        "json" | "txt" | "md" | "meta" | "yaml" | "yml" | "xml" | "mat" | "asset" => {
            (AssetKind::Text, "text/plain; charset=utf-8")
        }
        _ => (AssetKind::Other, "application/octet-stream"),
    }
}

/// Fast header-only dimension probe (no full pixel decode for common image formats).
pub fn probe_dimensions_fast(file_path: &Path, ext: &str) -> Option<(u32, u32)> {
    match ext {
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tga" | "tif" | "tiff" | "exr" => {
            let mut reader = ImageReader::open(file_path).ok()?.with_guessed_format().ok()?;
            if reader.format().is_none() {
                if let Some(fmt) = ImageFormat::from_extension(ext) {
                    reader.set_format(fmt);
                }
            }
            reader.into_dimensions().ok()
        }
        "psd" | "psb" => {
            // PSD header: 4-byte '8BPS', 2-byte version, 6-byte reserved, 2-byte channels, 4-byte height, 4-byte width
            let mut f = fs::File::open(file_path).ok()?;
            let mut hdr = [0u8; 26];
            use std::io::Read;
            f.read_exact(&mut hdr).ok()?;
            if &hdr[0..4] != b"8BPS" {
                return None;
            }
            let h = u32::from_be_bytes([hdr[14], hdr[15], hdr[16], hdr[17]]);
            let w = u32::from_be_bytes([hdr[18], hdr[19], hdr[20], hdr[21]]);
            if w > 0 && h > 0 {
                Some((w, h))
            } else {
                None
            }
        }
        "svg" => {
            let bytes = fs::read(file_path).ok()?;
            let opt = resvg::usvg::Options::default();
            let tree = resvg::usvg::Tree::from_data(&bytes, &opt).ok()?;
            let sz = tree.size();
            Some((sz.width().round().max(1.0) as u32, sz.height().round().max(1.0) as u32))
        }
        _ => None,
    }
}

pub fn decode_visual_image(file_path: &Path, max_svg_side: u32) -> KernelResult<DynamicImage> {
    let ext = extension_lower(&file_path.to_string_lossy());
    decode_visual_image_with_ext(file_path, &ext, max_svg_side)
}

/// Decodes a visual asset using an explicit lowercase extension hint (essential for extensionless CAS blobs).
pub fn decode_visual_image_with_ext(
    file_path: &Path,
    ext_hint: &str,
    max_svg_side: u32,
) -> KernelResult<DynamicImage> {
    let ext = normalize_ext(file_path, ext_hint);
    if ext == "svg" {
        let data = fs::read(file_path)?;
        return rasterize_svg(&data, max_svg_side);
    }
    if ext == "psd" || ext == "psb" {
        return decode_psd_visual(file_path, false);
    }

    let mut reader = ImageReader::open(file_path)?
        .with_guessed_format()
        .map_err(KernelError::Io)?;
    if reader.format().is_none() {
        if let Some(fmt) = ImageFormat::from_extension(&ext) {
            reader.set_format(fmt);
        }
    }
    reader
        .decode()
        .map_err(|e| KernelError::InvalidArgument(format!("image decode failed: {e}")))
}

/// Fast thumbnail-oriented decoder: prefers embedded JPEG thumbnails for PSD/PSB files
/// instead of full multi-layer composite decoding.
pub fn decode_visual_image_for_thumb_with_ext(
    file_path: &Path,
    ext_hint: &str,
    max_svg_side: u32,
) -> KernelResult<DynamicImage> {
    let ext = normalize_ext(file_path, ext_hint);
    if ext == "psd" || ext == "psb" {
        return decode_psd_thumb(file_path);
    }
    decode_visual_image_with_ext(file_path, &ext, max_svg_side)
}

pub fn rasterize_svg(data: &[u8], max_side: u32) -> KernelResult<DynamicImage> {
    let opt = resvg::usvg::Options::default();
    let tree = resvg::usvg::Tree::from_data(data, &opt)
        .map_err(|e| KernelError::InvalidArgument(format!("SVG parse error: {e}")))?;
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
        .ok_or_else(|| KernelError::Internal("failed to allocate SVG pixmap".into()))?;
    let transform = resvg::tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    let mut raw = pixmap.take();
    for px in raw.chunks_exact_mut(4) {
        let a = px[3] as u16;
        if a > 0 && a < 255 {
            px[0] = ((px[0] as u16 * 255) / a).min(255) as u8;
            px[1] = ((px[1] as u16 * 255) / a).min(255) as u8;
            px[2] = ((px[2] as u16 * 255) / a).min(255) as u8;
        }
    }
    let rgba = RgbaImage::from_raw(w, h, raw)
        .ok_or_else(|| KernelError::Internal("invalid SVG RGBA buffer".into()))?;
    Ok(DynamicImage::ImageRgba8(rgba))
}

/// Content-and-stat keyed disk thumbnail & web-preview cache for instant local browsing,
/// plus a bounded ephemeral PNG store for zero-Base64 `vexel://` streaming of transient renders.
pub struct MediaCache {
    thumb_dir: PathBuf,
    preview_dir: PathBuf,
    ephemeral_dir: PathBuf,
}

impl MediaCache {
    pub fn open(cache_root: impl AsRef<Path>) -> KernelResult<Self> {
        let root = cache_root.as_ref();
        let thumb_dir = root.join("thumbs");
        let preview_dir = root.join("previews");
        let ephemeral_dir = root.join("ephemeral");
        fs::create_dir_all(&thumb_dir)?;
        fs::create_dir_all(&preview_dir)?;
        fs::create_dir_all(&ephemeral_dir)?;
        // Clean leftover ephemeral renders from previous sessions so they never accumulate on disk.
        if let Ok(rd) = fs::read_dir(&ephemeral_dir) {
            for entry in rd.flatten() {
                if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        Ok(Self {
            thumb_dir,
            preview_dir,
            ephemeral_dir,
        })
    }

    /// Stores a transient PNG image in `media-cache/ephemeral/` and returns a virtual `AssetRef`
    /// streamable via `vexel://asset/raw/__ext/__media/<key>` without Base64 IPC overhead.
    pub fn store_ephemeral_png(&self, prefix: &str, img: &DynamicImage) -> KernelResult<AssetRef> {
        fs::create_dir_all(&self.ephemeral_dir)?;
        let safe_prefix: String = prefix
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(32)
            .collect();
        let tag = if safe_prefix.is_empty() {
            "render".to_string()
        } else {
            safe_prefix
        };
        let seq = EPHEMERAL_COUNTER.fetch_add(1, Ordering::Relaxed);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let stem = format!("{tag}_{}_{ts}_{seq}", std::process::id());
        write_fast_png_atomic(&self.ephemeral_dir, &stem, img)?;
        self.prune_ephemeral_if_needed();

        let key = format!("{stem}.png");
        Ok(AssetRef {
            workspace_id: "__media".into(),
            rel_path: key.clone(),
            revision_id: None,
            content_hash: None,
            locator: AssetLocator::Virtual {
                plugin_id: "__media".into(),
                uri: key,
            },
        })
    }

    /// Resolves a previously stored ephemeral PNG key with strict single-segment path validation.
    pub fn resolve_ephemeral_file(&self, key: &str) -> KernelResult<PathBuf> {
        if key.is_empty()
            || key.len() > 128
            || key.contains("..")
            || key.contains('/')
            || key.contains('\\')
            || !key.ends_with(".png")
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        {
            return Err(KernelError::InvalidArgument(format!(
                "invalid ephemeral media key: {key}"
            )));
        }
        let path = self.ephemeral_dir.join(key);
        if !path.is_file() {
            return Err(KernelError::AssetNotFound(format!(
                "ephemeral media artifact not found: {key}"
            )));
        }
        Ok(path)
    }

    fn prune_ephemeral_if_needed(&self) {
        let Ok(rd) = fs::read_dir(&self.ephemeral_dir) else {
            return;
        };
        let mut files: Vec<(PathBuf, u128)> = rd
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if !e.file_type().ok()?.is_file() {
                    return None;
                }
                let mtime = e
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                Some((p, mtime))
            })
            .collect();
        if files.len() <= MAX_EPHEMERAL_FILES {
            return;
        }
        files.sort_by_key(|(_, m)| *m);
        let remove_count = files.len().saturating_sub(MAX_EPHEMERAL_FILES);
        for (p, _) in files.into_iter().take(remove_count) {
            let _ = fs::remove_file(p);
        }
    }

    fn cache_key_from_meta(source_path: &Path, meta: &fs::Metadata) -> String {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let mut h = Sha256::new();
        h.update(b"v2-psd-composite:");
        h.update(source_path.to_string_lossy().as_bytes());
        h.update(meta.len().to_le_bytes());
        h.update(mtime.to_le_bytes());
        hex::encode(&h.finalize()[..16])
    }

    /// Zero-decode fast-path check for thumbnails: returns immediately if the source is a small
    /// Chromium-native image (<= 256 KB) or if the disk thumbnail cache already exists.
    pub fn try_get_thumb_fast_with_ext(
        &self,
        source_path: &Path,
        ext_hint: &str,
    ) -> KernelResult<Option<PathBuf>> {
        let ext = normalize_ext(source_path, ext_hint);
        let meta = fs::metadata(source_path)?;
        if is_web_native_image_ext(&ext) && meta.len() <= DIRECT_WEB_THUMB_MAX_BYTES {
            return Ok(Some(source_path.to_path_buf()));
        }
        let key = Self::cache_key_from_meta(source_path, &meta);
        let out = self.thumb_dir.join(format!("{key}.png"));
        if out.exists() {
            return Ok(Some(out));
        }
        Ok(None)
    }

    /// Zero-decode fast-path check for previews: returns immediately for Chromium-native images
    /// or existing disk preview cache hits.
    pub fn try_get_preview_fast_with_ext(
        &self,
        source_path: &Path,
        ext_hint: &str,
    ) -> KernelResult<Option<PathBuf>> {
        let ext = normalize_ext(source_path, ext_hint);
        if is_web_native_image_ext(&ext) {
            return Ok(Some(source_path.to_path_buf()));
        }
        let meta = fs::metadata(source_path)?;
        let key = Self::cache_key_from_meta(source_path, &meta);
        let out = self.preview_dir.join(format!("{key}.png"));
        if out.exists() {
            return Ok(Some(out));
        }
        Ok(None)
    }

    /// Returns cached PNG thumbnail (<= 320px), generating it lazily if absent.
    pub fn get_or_create_thumb(&self, source_path: &Path) -> KernelResult<PathBuf> {
        let ext = extension_lower(&source_path.to_string_lossy());
        self.get_or_create_thumb_with_ext(source_path, &ext)
    }

    /// Extension-aware thumbnail lookup (supports extensionless CAS blob files).
    pub fn get_or_create_thumb_with_ext(
        &self,
        source_path: &Path,
        ext_hint: &str,
    ) -> KernelResult<PathBuf> {
        if let Some(hit) = self.try_get_thumb_fast_with_ext(source_path, ext_hint)? {
            return Ok(hit);
        }
        let meta = fs::metadata(source_path)?;
        let key = Self::cache_key_from_meta(source_path, &meta);
        let img = decode_visual_image_for_thumb_with_ext(source_path, ext_hint, 320)?;
        let (w, h) = img.dimensions();
        let resized = if w.max(h) > 320 {
            img.resize(320, 320, FilterType::Triangle)
        } else {
            img
        };
        write_fast_png_atomic(&self.thumb_dir, &key, &resized)
    }

    /// Returns web-compatible PNG preview (<= 2048px) for formats Chromium cannot natively decode (PSD/TGA/TIFF/EXR/SVG).
    pub fn get_or_create_preview(&self, source_path: &Path) -> KernelResult<PathBuf> {
        let ext = extension_lower(&source_path.to_string_lossy());
        self.get_or_create_preview_with_ext(source_path, &ext)
    }

    /// Extension-aware web preview lookup (supports extensionless CAS blob files).
    pub fn get_or_create_preview_with_ext(
        &self,
        source_path: &Path,
        ext_hint: &str,
    ) -> KernelResult<PathBuf> {
        if let Some(hit) = self.try_get_preview_fast_with_ext(source_path, ext_hint)? {
            return Ok(hit);
        }
        let ext = normalize_ext(source_path, ext_hint);
        let meta = fs::metadata(source_path)?;
        let key = Self::cache_key_from_meta(source_path, &meta);
        let img = decode_visual_image_with_ext(source_path, &ext, 2048)?;
        let (w, h) = img.dimensions();
        let out_img = if w.max(h) > 2048 {
            img.resize(2048, 2048, FilterType::Lanczos3)
        } else {
            img
        };
        write_fast_png_atomic(&self.preview_dir, &key, &out_img)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PixelDiffOutput {
    pub width_a: u32,
    pub height_a: u32,
    pub width_b: u32,
    pub height_b: u32,
    pub dimension_changed: bool,
    pub total_pixels: u64,
    pub changed_pixels: u64,
    pub changed_pct: f64,
    pub max_channel_delta: u8,
    pub diff_asset: AssetRef,
}

/// Computes RGBA per-pixel difference between two visual assets with configurable channel tolerance
/// and writes the diff heatmap PNG to the ephemeral `MediaCache` for zero-Base64 `vexel://` streaming.
pub fn compute_pixel_diff(
    cache: &MediaCache,
    path_a: &Path,
    path_b: &Path,
    tolerance: u8,
) -> KernelResult<PixelDiffOutput> {
    let ext_a = extension_lower(&path_a.to_string_lossy());
    let ext_b = extension_lower(&path_b.to_string_lossy());
    compute_pixel_diff_with_ext(cache, path_a, &ext_a, path_b, &ext_b, tolerance)
}

/// Extension-aware RGBA pixel diff supporting extensionless CAS snapshot blobs.
pub fn compute_pixel_diff_with_ext(
    cache: &MediaCache,
    path_a: &Path,
    ext_a: &str,
    path_b: &Path,
    ext_b: &str,
    tolerance: u8,
) -> KernelResult<PixelDiffOutput> {
    let img_a = decode_visual_image_with_ext(path_a, ext_a, 1600)?.to_rgba8();
    let img_b = decode_visual_image_with_ext(path_b, ext_b, 1600)?.to_rgba8();
    let (wa, ha) = img_a.dimensions();
    let (wb, hb) = img_b.dimensions();
    let w = wa.max(wb);
    let h = ha.max(hb);
    let dimension_changed = wa != wb || ha != hb;

    let mut out = RgbaImage::new(w, h);
    let mut changed_pixels: u64 = 0;
    let mut max_delta: u8 = 0;

    for y in 0..h {
        for x in 0..w {
            let pa = if x < wa && y < ha {
                *img_a.get_pixel(x, y)
            } else {
                Rgba([0, 0, 0, 0])
            };
            let pb = if x < wb && y < hb {
                *img_b.get_pixel(x, y)
            } else {
                Rgba([0, 0, 0, 0])
            };

            let dr = pa[0].abs_diff(pb[0]);
            let dg = pa[1].abs_diff(pb[1]);
            let db = pa[2].abs_diff(pb[2]);
            let da = pa[3].abs_diff(pb[3]);
            let d = dr.max(dg).max(db).max(da);
            if d > max_delta {
                max_delta = d;
            }

            if d > tolerance {
                changed_pixels += 1;
                // High-contrast studio magenta-red diff highlight scaled by delta intensity
                let intensity = ((d as u16) * 180 / 255 + 75).min(255) as u8;
                out.put_pixel(x, y, Rgba([255, 52, 118, intensity]));
            } else {
                // Dimmed neutral luminance base so unchanged areas stay subtly legible
                let luma = ((pb[0] as u16 * 30 + pb[1] as u16 * 59 + pb[2] as u16 * 11) / 100) as u8;
                let dim = (luma / 3).min(72);
                let a = if pb[3] > 10 || pa[3] > 10 { 115 } else { 0 };
                out.put_pixel(x, y, Rgba([dim, dim, dim, a]));
            }
        }
    }

    let total_pixels = (w as u64) * (h as u64);
    let changed_pct = if total_pixels == 0 {
        0.0
    } else {
        (changed_pixels as f64 / total_pixels as f64) * 100.0
    };

    let diff_asset = cache.store_ephemeral_png("pixel_diff", &DynamicImage::ImageRgba8(out))?;

    Ok(PixelDiffOutput {
        width_a: wa,
        height_a: ha,
        width_b: wb,
        height_b: hb,
        dimension_changed,
        total_pixels,
        changed_pixels,
        changed_pct,
        max_channel_delta: max_delta,
        diff_asset,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumb_cache_and_pixel_diff_work_end_to_end() {
        let tmp = std::env::temp_dir().join("vexel_media_unit_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let p1 = tmp.join("a.png");
        let p2 = tmp.join("b.png");
        let a = RgbaImage::from_pixel(16, 16, Rgba([40, 80, 120, 255]));
        let mut b = a.clone();
        b.put_pixel(4, 4, Rgba([255, 0, 0, 255]));
        b.put_pixel(5, 5, Rgba([255, 0, 0, 255]));
        a.save(&p1).unwrap();
        b.save(&p2).unwrap();

        let cache = MediaCache::open(tmp.join("cache")).unwrap();
        let thumb1 = cache.get_or_create_thumb(&p1).unwrap();
        assert!(thumb1.exists());
        let thumb2 = cache.get_or_create_thumb(&p1).unwrap();
        assert_eq!(thumb1, thumb2);

        // Also test disk-cached thumbnail generation for non-native TGA format
        let p_tga = tmp.join("big.tga");
        RgbaImage::from_pixel(512, 512, Rgba([20, 120, 220, 255]))
            .save_with_format(&p_tga, ImageFormat::Tga)
            .unwrap();
        assert!(cache.try_get_thumb_fast_with_ext(&p_tga, "tga").unwrap().is_none());
        let tga_thumb = cache.get_or_create_thumb(&p_tga).unwrap();
        assert!(tga_thumb.exists());
        assert_eq!(
            cache.try_get_thumb_fast_with_ext(&p_tga, "tga").unwrap(),
            Some(tga_thumb)
        );

        let diff = compute_pixel_diff(&cache, &p1, &p2, 2).unwrap();
        assert_eq!(diff.total_pixels, 256);
        assert_eq!(diff.changed_pixels, 2);
        assert!(!diff.dimension_changed);
        match &diff.diff_asset.locator {
            AssetLocator::Virtual { plugin_id, uri } => {
                assert_eq!(plugin_id, "__media");
                let png_path = cache.resolve_ephemeral_file(uri).unwrap();
                assert!(png_path.is_file());
                let decoded = image::open(&png_path).unwrap();
                assert_eq!(decoded.dimensions(), (16, 16));
            }
            other => panic!("expected virtual ephemeral locator, got {other:?}"),
        }
        assert!(cache.resolve_ephemeral_file("../escape.png").is_err());

        let _ = fs::remove_dir_all(&tmp);
    }
}
