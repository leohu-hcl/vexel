use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::Serialize;

use vexel_kernel::{KernelError, KernelResult};

/// Maximum PSD byte size to read fully for composite + layer decoding by default.
/// Larger PSDs or PSB v2 files fall back to streaming header + embedded JPEG thumbnail.
const FAST_FULL_DECODE_LIMIT_BYTES: u64 = 40 * 1024 * 1024;
/// Maximum PSD byte size to automatically parse full layer list on single-click inspection.
/// Larger PSDs show instant header telemetry and let the user trigger full layer decode on demand.
const INSPECT_AUTO_FULL_DECODE_LIMIT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LAYER_ENTRIES: usize = 200;

#[derive(Debug, Clone)]
pub struct PsdHeaderInfo {
    pub version: u16,
    pub channels: u16,
    pub height: u32,
    pub width: u32,
    pub depth: u16,
    pub color_mode_id: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdLayerInfo {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub visible: bool,
    pub opacity: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdInspectResult {
    pub width: u32,
    pub height: u32,
    pub version: u16,
    pub channels: u16,
    pub depth: u16,
    pub color_mode: String,
    pub has_alpha: bool,
    pub file_size_bytes: u64,
    pub layer_count: usize,
    pub layers: Vec<PsdLayerInfo>,
    pub preview_source: String,
}

pub fn color_mode_name(id: u16) -> String {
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
/// (Image Resource ID 1036 RGB / 1033 legacy BGR).
pub fn read_psd_header_and_embedded_thumb(
    path: &Path,
) -> KernelResult<(PsdHeaderInfo, Option<DynamicImage>)> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);

    let mut sig = [0u8; 4];
    reader.read_exact(&mut sig)?;
    if &sig != b"8BPS" {
        return Err(KernelError::InvalidArgument(
            "Not a valid PSD/PSB signature".into(),
        ));
    }
    let version = read_u16_be(&mut reader)?;
    if version != 1 && version != 2 {
        return Err(KernelError::InvalidArgument(format!(
            "Unsupported PSD version: {version}"
        )));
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

    // Scan Image Resources section for embedded JPEG thumbnail (ID 1036 RGB or 1033 BGR)
    let resources_len = read_u32_be(&mut reader)? as u64;
    let res_start = reader.stream_position()?;
    let res_end = res_start.saturating_add(resources_len);
    let mut embedded_img: Option<DynamicImage> = None;

    while reader.stream_position()? + 12 <= res_end {
        let mut rsig = [0u8; 4];
        if reader.read_exact(&mut rsig).is_err() {
            break;
        }
        if &rsig != b"8BIM"
            && &rsig != b"MeSa"
            && &rsig != b"AgHg"
            && &rsig != b"DCSR"
            && &rsig != b"PHUT"
        {
            break;
        }
        let res_id = read_u16_be(&mut reader)?;
        let mut name_len_buf = [0u8; 1];
        reader.read_exact(&mut name_len_buf)?;
        let name_len = name_len_buf[0] as usize;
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
                let jpeg_slice = &buf[28..];
                if let Ok(mut img) =
                    image::load_from_memory_with_format(jpeg_slice, ImageFormat::Jpeg)
                {
                    if res_id == 1033 {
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

/// Fast thumbnail decoder for PSD/PSB files: prefers Photoshop's embedded JPEG thumbnail
/// (typically < 1 ms streaming read from the Image Resources header) and only falls back to
/// full composite decoding when no embedded thumbnail exists.
pub fn decode_psd_thumb(path: &Path) -> KernelResult<DynamicImage> {
    let (_header, embedded_thumb) = read_psd_header_and_embedded_thumb(path)?;
    if let Some(emb) = embedded_thumb {
        return Ok(emb);
    }
    decode_psd_visual(path, false)
}

/// Decodes a PSD/PSB file into a visual `DynamicImage`, using full composite for PSD v1 within budget
/// and falling back to Photoshop's embedded JPEG thumbnail for huge/CMYK/PSB files.
pub fn decode_psd_visual(path: &Path, force_full_decode: bool) -> KernelResult<DynamicImage> {
    let file_size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let (header, embedded_thumb) = read_psd_header_and_embedded_thumb(path)?;

    let should_full =
        header.version == 1 && (force_full_decode || file_size <= FAST_FULL_DECODE_LIMIT_BYTES);

    if should_full {
        if let Ok(bytes) = fs::read(path) {
            let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let parsed = psd::Psd::from_bytes(&bytes).ok()?;
                let rgba_bytes = parsed.rgba();
                let rgba_img = RgbaImage::from_raw(parsed.width(), parsed.height(), rgba_bytes)?;
                Some(DynamicImage::ImageRgba8(rgba_img))
            }));
            if let Ok(Some(img)) = decoded {
                return Ok(img);
            }
        }
    }

    if let Some(emb) = embedded_thumb {
        return Ok(emb);
    }

    Err(KernelError::InvalidArgument(
        "无法解码该 PSD/PSB 的合成图，且文件内未包含嵌入预览图".into(),
    ))
}

/// Extracts PSD/PSB header telemetry, color mode, bit depth, and layer list.
pub fn inspect_psd_details(path: &Path, force_full_decode: bool) -> KernelResult<PsdInspectResult> {
    let file_size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let (header, embedded_thumb) = read_psd_header_and_embedded_thumb(path)?;

    let mut layer_count = 0usize;
    let mut layers: Vec<PsdLayerInfo> = Vec::new();
    let mut preview_source = if embedded_thumb.is_some() {
        "embedded_thumb".to_string()
    } else {
        "none".to_string()
    };

    let should_full = header.version == 1
        && (force_full_decode || file_size_bytes <= INSPECT_AUTO_FULL_DECODE_LIMIT_BYTES);

    if should_full {
        if let Ok(bytes) = fs::read(path) {
            let parsed_layers = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let parsed = psd::Psd::from_bytes(&bytes).ok()?;
                let all_layers = parsed.layers();
                let count = all_layers.len();
                let list: Vec<PsdLayerInfo> = all_layers
                    .iter()
                    .take(MAX_LAYER_ENTRIES)
                    .map(|l| PsdLayerInfo {
                        name: l.name().to_string(),
                        width: l.width() as u32,
                        height: l.height() as u32,
                        visible: l.visible(),
                        opacity: l.opacity(),
                    })
                    .collect();
                Some((count, list))
            }));
            if let Ok(Some((count, list))) = parsed_layers {
                layer_count = count;
                layers = list;
                preview_source = "composite".to_string();
            }
        }
    }

    let color_mode = color_mode_name(header.color_mode_id);
    let has_alpha = header.channels >= 4 && header.color_mode_id == 3;

    Ok(PsdInspectResult {
        width: header.width,
        height: header.height,
        version: header.version,
        channels: header.channels,
        depth: header.depth,
        color_mode,
        has_alpha,
        file_size_bytes,
        layer_count,
        layers,
        preview_source,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    use std::io::Cursor;

    fn make_synthetic_psd_with_embedded_thumb(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&4u16.to_be_bytes());
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&8u16.to_be_bytes());
        out.extend_from_slice(&3u16.to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes());

        let thumb_img = RgbImage::from_pixel(32, 24, Rgb(rgb));
        let mut jpeg_bytes = Vec::new();
        DynamicImage::ImageRgb8(thumb_img)
            .write_to(&mut Cursor::new(&mut jpeg_bytes), ImageFormat::Jpeg)
            .unwrap();

        let mut res_data = Vec::new();
        res_data.extend_from_slice(&1u32.to_be_bytes());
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
        res_block.extend_from_slice(&[0u8, 0u8]);
        res_block.extend_from_slice(&(res_data.len() as u32).to_be_bytes());
        res_block.extend_from_slice(&res_data);
        if res_data.len() % 2 == 1 {
            res_block.push(0);
        }

        out.extend_from_slice(&(res_block.len() as u32).to_be_bytes());
        out.extend_from_slice(&res_block);
        out.extend_from_slice(&0u32.to_be_bytes());
        out
    }

    #[test]
    fn psd_streaming_header_and_embedded_thumb_works() {
        let tmp = std::env::temp_dir().join("vexel_psd_stream_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let p = tmp.join("ui_sheet.psd");
        fs::write(&p, make_synthetic_psd_with_embedded_thumb(1920, 1080, [40, 160, 240])).unwrap();

        let info = inspect_psd_details(&p, false).unwrap();
        assert_eq!(info.width, 1920);
        assert_eq!(info.height, 1080);
        assert_eq!(info.color_mode, "RGB");
        assert!(info.has_alpha);
        assert_eq!(info.preview_source, "embedded_thumb");

        let img = decode_psd_visual(&p, false).unwrap();
        assert_eq!(img.width(), 32);
        assert_eq!(img.height(), 24);

        let fast_thumb = decode_psd_thumb(&p).unwrap();
        assert_eq!(fast_thumb.width(), 32);
        assert_eq!(fast_thumb.height(), 24);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn psd_full_composite_decode_works_on_valid_v1() {
        let tmp = std::env::temp_dir().join("vexel_psd_full_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&4u16.to_be_bytes());
        out.extend_from_slice(&4u32.to_be_bytes());
        out.extend_from_slice(&4u32.to_be_bytes());
        out.extend_from_slice(&8u16.to_be_bytes());
        out.extend_from_slice(&3u16.to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&[200u8; 16]);
        out.extend_from_slice(&[100u8; 16]);
        out.extend_from_slice(&[50u8; 16]);
        out.extend_from_slice(&[255u8; 16]);

        let p = tmp.join("full.psd");
        fs::write(&p, out).unwrap();

        let info = inspect_psd_details(&p, true).unwrap();
        assert_eq!(info.width, 4);
        assert_eq!(info.height, 4);
        assert_eq!(info.preview_source, "composite");

        let img = decode_psd_visual(&p, true).unwrap();
        assert_eq!(img.width(), 4);
        assert_eq!(img.height(), 4);

        let _ = fs::remove_dir_all(&tmp);
    }
}
