use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, RgbaImage};

use crate::error::{Result, VaultError};
use crate::handler::{extension_lower, AssetHandler, HandlerOutput};
use crate::models::{AssetKind, AssetMeta, ImageMeta, PsdMeta};

/// Maximum PSD byte size to read fully for composite + layer decoding when inspecting over NAS.
/// Larger metadata-only PSDs fall back to ultra-fast header + embedded Photoshop JPEG thumbnail streaming.
const FAST_FULL_DECODE_LIMIT_BYTES: u64 = 40 * 1024 * 1024;
const MAX_PREVIEW_EDGE_PX: u32 = 2048;
const MAX_LAYER_NAMES: usize = 200;

pub struct PsdHandler;

#[derive(Debug)]
struct PsdHeaderInfo {
    version: u16,
    channels: u16,
    height: u32,
    width: u32,
    depth: u16,
    color_mode_id: u16,
}

fn color_mode_name(id: u16) -> String {
    match id {
        0 => "Bitmap",
        1 => "Grayscale",
        2 => "Indexed",
        3 => "RGB",
        4 => "CMYK",
        7 => "Multichannel",
        8 => "Duotone",
        9 => "Lab",
        _ => "Unknown",
    }
    .to_string()
}

fn read_u16_be<R: Read>(r: &mut R) -> std::io::Result<u16> {
    let mut b = [0u8; 2];
    r.read_exact(&mut b)?;
    Ok(u16::from_be_bytes(b))
}

fn read_u32_be<R: Read>(r: &mut R) -> std::io::Result<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_be_bytes(b))
}

/// Fast streaming parser for Photoshop PSD (v1) and PSB (v2) header & embedded JPEG thumbnail
/// (Image Resource ID 1036 RGB / 1033 BGR). Reads only the front of the file, avoiding transferring
/// hundreds of megabytes over SMB for huge metadata-only source files.
fn read_header_and_embedded_thumb(path: &Path) -> Result<(PsdHeaderInfo, Option<DynamicImage>)> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);

    let mut sig = [0u8; 4];
    reader.read_exact(&mut sig)?;
    if &sig != b"8BPS" {
        return Err(VaultError::Internal("Not a valid PSD/PSB signature".into()));
    }
    let version = read_u16_be(&mut reader)?;
    if version != 1 && version != 2 {
        return Err(VaultError::Internal(format!("Unsupported PSD version: {}", version)));
    }
    let mut reserved = [0u8; 6];
    reader.read_exact(&mut reserved)?;
    let channels = read_u16_be(&mut reader)?;
    let height = read_u32_be(&mut reader)?;
    let width = read_u32_be(&mut reader)?;
    let depth = read_u16_be(&mut reader)?;
    let color_mode_id = read_u16_be(&mut reader)?;

    let header = PsdHeaderInfo {
        version,
        channels,
        height,
        width,
        depth,
        color_mode_id,
    };

    // Skip Color Mode Data section
    let color_data_len = read_u32_be(&mut reader)? as i64;
    if color_data_len > 0 {
        reader.seek(SeekFrom::Current(color_data_len))?;
    }

    // Parse Image Resources section looking for resource ID 1036 (RGB JPEG) or 1033 (BGR JPEG)
    let resources_len = read_u32_be(&mut reader)? as u64;
    let res_start = reader.stream_position()?;
    let res_end = res_start.saturating_add(resources_len);
    let mut embedded_img: Option<DynamicImage> = None;

    while reader.stream_position()? + 12 <= res_end {
        let mut rsig = [0u8; 4];
        if reader.read_exact(&mut rsig).is_err() {
            break;
        }
        // Standard Photoshop resource signatures
        if &rsig != b"8BIM" && &rsig != b"MeSa" && &rsig != b"AgHg" && &rsig != b"DCSR" && &rsig != b"PHUT" {
            break;
        }
        let res_id = read_u16_be(&mut reader)?;
        let mut name_len_buf = [0u8; 1];
        reader.read_exact(&mut name_len_buf)?;
        let name_len = name_len_buf[0] as usize;
        // Total pascal string bytes (1 + name_len) is padded to even length
        let padded_name_skip = if name_len % 2 == 0 {
            name_len + 1
        } else {
            name_len
        };
        if padded_name_skip > 0 {
            reader.seek(SeekFrom::Current(padded_name_skip as i64))?;
        }
        let data_size = read_u32_be(&mut reader)? as usize;
        let padded_data = if data_size % 2 == 1 {
            data_size + 1
        } else {
            data_size
        };

        if (res_id == 1036 || res_id == 1033) && data_size > 28 && data_size < 16 * 1024 * 1024 {
            let mut buf = vec![0u8; data_size];
            reader.read_exact(&mut buf)?;
            if padded_data > data_size {
                reader.seek(SeekFrom::Current(1))?;
            }
            let fmt = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
            if fmt == 1 {
                // kJpegRGB
                let jpeg_slice = &buf[28..];
                if let Ok(mut img) = image::load_from_memory_with_format(jpeg_slice, ImageFormat::Jpeg) {
                    if res_id == 1033 {
                        // Legacy Photoshop 4.0 resource stores BGR channels
                        let mut rgb = img.to_rgb8();
                        for px in rgb.pixels_mut() {
                            px.0.swap(0, 2);
                        }
                        img = DynamicImage::ImageRgb8(rgb);
                    }
                    embedded_img = Some(img);
                    break;
                }
            }
        } else {
            reader.seek(SeekFrom::Current(padded_data as i64))?;
        }
    }

    Ok((header, embedded_img))
}

fn save_png_atomic(img: &DynamicImage, out: &Path) -> bool {
    if let Some(parent) = out.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = out.with_extension("png.tmp");
    if img.save_with_format(&tmp, ImageFormat::Png).is_ok() {
        if fs::rename(&tmp, out).is_ok() || out.exists() {
            let _ = fs::remove_file(&tmp);
            return true;
        }
        let _ = fs::remove_file(&tmp);
    }
    false
}

fn save_jpeg_atomic(img: &DynamicImage, out: &Path) -> bool {
    if let Some(parent) = out.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = out.with_extension("jpg.tmp");
    let rgb = img.to_rgb8();
    let mut buf = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 90);
    if encoder.encode_image(&rgb).is_ok() && fs::write(&tmp, &buf).is_ok() {
        if fs::rename(&tmp, out).is_ok() || out.exists() {
            let _ = fs::remove_file(&tmp);
            return true;
        }
        let _ = fs::remove_file(&tmp);
    }
    false
}

impl PsdHandler {
    pub fn is_supported_ext(ext: &str) -> bool {
        matches!(ext, "psd" | "psb")
    }

    /// Inspect a PSD/PSB file and generate both a high-res preview PNG (`preview_out`) and 256px thumbnail (`thumb_out`).
    /// When `allow_full_decode` is true (or file <= 40MB), decodes the flattened full composite and full layer names via `psd` crate;
    /// otherwise uses ultra-fast streaming header + embedded JPEG preview so giant NAS PSDs remain snappy.
    pub fn inspect_with_preview(
        &self,
        rel_path: &str,
        file_path: &Path,
        thumb_out: &Path,
        preview_out: &Path,
        force_full_decode: bool,
    ) -> Result<HandlerOutput> {
        let ext = extension_lower(rel_path);
        let file_size = fs::metadata(file_path).map(|m| m.len()).unwrap_or(0);
        let (header, embedded_thumb) = read_header_and_embedded_thumb(file_path)?;

        let mut layer_count = 0usize;
        let mut layer_names: Vec<String> = Vec::new();
        let mut rendered_img: Option<DynamicImage> = None;
        let mut preview_source = "none".to_string();

        // Attempt full flattened composite + layer list via `psd` crate for PSD v1 within budget
        let should_full = header.version == 1
            && (force_full_decode || file_size <= FAST_FULL_DECODE_LIMIT_BYTES);

        if should_full {
            if let Ok(bytes) = fs::read(file_path) {
                // Guard against panics in third-party `psd` crate on unusual/CMYK/16-bit/truncated PSDs
                let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let parsed = psd::Psd::from_bytes(&bytes).ok()?;
                    let layers = parsed.layers();
                    let l_count = layers.len();
                    let l_names: Vec<String> = layers
                        .iter()
                        .take(MAX_LAYER_NAMES)
                        .map(|l| l.name().to_string())
                        .collect();
                    let rgba_bytes = parsed.rgba();
                    let rgba_img =
                        RgbaImage::from_raw(parsed.width(), parsed.height(), rgba_bytes)?;
                    Some((l_count, l_names, DynamicImage::ImageRgba8(rgba_img)))
                }));
                if let Ok(Some((l_count, l_names, img))) = decoded {
                    layer_count = l_count;
                    layer_names = l_names;
                    rendered_img = Some(img);
                    preview_source = "composite".to_string();
                }
            }
        }

        // Fall back to embedded Photoshop JPEG preview (fast for huge 200MB+ PSD/PSB or CMYK/16-bit files)
        if rendered_img.is_none() {
            if let Some(emb) = embedded_thumb {
                rendered_img = Some(emb);
                preview_source = "embedded_thumb".to_string();
            }
        }

        let preview_jpg_out = preview_out.with_extension("jpg");
        let mut has_thumb = thumb_out.exists();
        let mut has_preview = preview_out.exists() || preview_jpg_out.exists();

        if let Some(img) = rendered_img {
            // Write high-res preview (cap at MAX_PREVIEW_EDGE_PX).
            // Use compact high-quality JPEG for opaque previews (embedded_thumb or opaque RGB PSDs)
            // so 2048px PSD previews shrink from ~5MB PNG to ~250KB JPEG while keeping transparent PSDs as PNG.
            let preview_img = if img.width() > MAX_PREVIEW_EDGE_PX || img.height() > MAX_PREVIEW_EDGE_PX {
                img.resize(MAX_PREVIEW_EDGE_PX, MAX_PREVIEW_EDGE_PX, FilterType::Triangle)
            } else {
                img.clone()
            };
            let img_has_transparency = preview_img.color().has_alpha()
                && preview_img.to_rgba8().pixels().any(|p| p[3] < 255);
            let use_jpg_preview = !img_has_transparency && preview_out.extension().and_then(|s| s.to_str()) == Some("png")
                && preview_out.file_stem().and_then(|s| s.to_str()).map(|s| s.len() == 64).unwrap_or(false);
            if use_jpg_preview {
                if save_jpeg_atomic(&preview_img, &preview_jpg_out) {
                    let _ = fs::remove_file(preview_out);
                    has_preview = true;
                }
            } else if save_png_atomic(&preview_img, preview_out) {
                let _ = fs::remove_file(&preview_jpg_out);
                has_preview = true;
            }

            // Write 256px thumbnail PNG
            let thumb_img = if img.width() > 256 || img.height() > 256 {
                img.resize(256, 256, FilterType::Triangle)
            } else {
                img
            };
            if save_png_atomic(&thumb_img, thumb_out) {
                has_thumb = true;
            }
        }

        let color_mode = color_mode_name(header.color_mode_id);
        let has_alpha = header.channels >= 4 && header.color_mode_id == 3;

        Ok(HandlerOutput {
            asset_kind: AssetKind::Psd,
            mime_type: "image/vnd.adobe.photoshop".to_string(),
            meta: AssetMeta {
                image: Some(ImageMeta {
                    width: header.width,
                    height: header.height,
                    has_alpha,
                    color_type: format!("{} {}-bit ({}ch)", color_mode, header.depth, header.channels),
                    format: ext,
                    transparent_margin_pct: None,
                    has_preview: false,
                    dhash: None,
                    dominant_colors: Vec::new(),
                }),
                psd: Some(PsdMeta {
                    width: header.width,
                    height: header.height,
                    channels: header.channels,
                    depth: header.depth,
                    color_mode,
                    layer_count,
                    layer_names,
                    preview_source,
                    has_preview,
                }),
                audio: None,
                spine: None,
            },
            has_thumb,
            has_preview,
        })
    }
}

impl AssetHandler for PsdHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Psd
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
        self.inspect_with_preview(rel_path, blob_file, thumb_out, preview_out, true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    use std::io::Cursor;
    use tempfile::tempdir;

    /// Build a valid Photoshop 8BPS v1 file containing an embedded Resource ID 1036 JPEG thumbnail.
    fn make_synthetic_psd_with_embedded_thumb(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let mut out = Vec::new();
        // Header (26 bytes)
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&1u16.to_be_bytes()); // PSD v1
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&4u16.to_be_bytes()); // 4 channels (RGBA)
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&8u16.to_be_bytes()); // 8-bit
        out.extend_from_slice(&3u16.to_be_bytes()); // RGB

        // Color Mode Data length = 0
        out.extend_from_slice(&0u32.to_be_bytes());

        // Create JPEG thumbnail bytes
        let mut thumb_img = RgbImage::new(32, 24);
        for px in thumb_img.pixels_mut() {
            *px = Rgb(rgb);
        }
        let mut jpeg_bytes = Vec::new();
        DynamicImage::ImageRgb8(thumb_img)
            .write_to(&mut Cursor::new(&mut jpeg_bytes), ImageFormat::Jpeg)
            .unwrap();

        // Resource 1036 payload: 28-byte thumbnail header + JPEG bytes
        let mut res_data = Vec::new();
        res_data.extend_from_slice(&1u32.to_be_bytes()); // kJpegRGB
        res_data.extend_from_slice(&32u32.to_be_bytes());
        res_data.extend_from_slice(&24u32.to_be_bytes());
        res_data.extend_from_slice(&(32u32 * 3).to_be_bytes());
        res_data.extend_from_slice(&(32u32 * 24 * 3).to_be_bytes());
        res_data.extend_from_slice(&(jpeg_bytes.len() as u32).to_be_bytes());
        res_data.extend_from_slice(&24u16.to_be_bytes());
        res_data.extend_from_slice(&1u16.to_be_bytes());
        res_data.extend_from_slice(&jpeg_bytes);

        let mut res_block = Vec::new();
        res_block.extend_from_slice(b"8BIM");
        res_block.extend_from_slice(&1036u16.to_be_bytes());
        res_block.extend_from_slice(&[0u8, 0u8]); // empty pascal name + pad
        res_block.extend_from_slice(&(res_data.len() as u32).to_be_bytes());
        res_block.extend_from_slice(&res_data);
        if res_data.len() % 2 == 1 {
            res_block.push(0);
        }

        // Image Resources section
        out.extend_from_slice(&(res_block.len() as u32).to_be_bytes());
        out.extend_from_slice(&res_block);

        // Empty Layer & Mask Info + empty Image Data (sufficient for header + embedded thumb extraction)
        out.extend_from_slice(&0u32.to_be_bytes());
        out
    }

    #[test]
    fn psd_handler_extracts_dimensions_and_embedded_preview() {
        let dir = tempdir().unwrap();
        let psd_path = dir.path().join("界面设计.psd");
        let thumb_out = dir.path().join("thumb.png");
        let preview_out = dir.path().join("preview.png");
        std::fs::write(&psd_path, make_synthetic_psd_with_embedded_thumb(1920, 1080, [40, 160, 240])).unwrap();

        let out = PsdHandler
            .inspect_with_preview("界面设计.psd", &psd_path, &thumb_out, &preview_out, false)
            .unwrap();
        assert_eq!(out.asset_kind, AssetKind::Psd);
        assert!(out.has_thumb);
        assert!(out.has_preview);
        assert!(thumb_out.exists());
        assert!(preview_out.exists());
        let pm = out.meta.psd.unwrap();
        assert_eq!(pm.width, 1920);
        assert_eq!(pm.height, 1080);
        assert_eq!(pm.color_mode, "RGB");
        assert_eq!(pm.preview_source, "embedded_thumb");
    }

    #[test]
    fn psd_handler_decodes_full_composite_when_valid() {
        let dir = tempdir().unwrap();
        let psd_path = dir.path().join("full_composite.psd");
        let thumb_out = dir.path().join("thumb.png");
        let preview_out = dir.path().join("preview.png");

        // Build a complete minimal valid 4x4 RGBA Raw PSD v1
        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&4u16.to_be_bytes()); // 4 channels (R,G,B,A)
        out.extend_from_slice(&4u32.to_be_bytes()); // height = 4
        out.extend_from_slice(&4u32.to_be_bytes()); // width = 4
        out.extend_from_slice(&8u16.to_be_bytes()); // 8-bit
        out.extend_from_slice(&3u16.to_be_bytes()); // RGB
        out.extend_from_slice(&0u32.to_be_bytes()); // Color Mode Data = 0
        out.extend_from_slice(&0u32.to_be_bytes()); // Image Resources = 0
        out.extend_from_slice(&0u32.to_be_bytes()); // Layer & Mask Info = 0
        // Image Data: compression = 0 (Raw), then 4 planar channels of 4*4 bytes each
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&[200u8; 16]); // R
        out.extend_from_slice(&[100u8; 16]); // G
        out.extend_from_slice(&[50u8; 16]);  // B
        out.extend_from_slice(&[255u8; 16]); // A

        std::fs::write(&psd_path, out).unwrap();

        let res = PsdHandler
            .inspect_with_preview("full_composite.psd", &psd_path, &thumb_out, &preview_out, true)
            .unwrap();
        assert_eq!(res.asset_kind, AssetKind::Psd);
        assert!(res.has_thumb);
        assert!(res.has_preview);
        let pm = res.meta.psd.unwrap();
        assert_eq!(pm.width, 4);
        assert_eq!(pm.height, 4);
        assert_eq!(pm.preview_source, "composite");
    }
}
