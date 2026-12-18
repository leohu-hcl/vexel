use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, UNIX_EPOCH};

use base64::Engine;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::Serialize;
use rayon::prelude::*;
mod native;
use native::NativePsd;

use vexel_kernel::{KernelError, KernelResult};

/// Maximum PSD byte size to fall back to layer-by-layer compositing when merged Image Data is missing.
const FAST_FULL_DECODE_LIMIT_BYTES: u64 = 40 * 1024 * 1024;
/// Maximum canvas pixels to decode from the merged Image Data section (~100 MP, e.g. 10000×10000)
/// so huge PSB files cannot exhaust memory.
const MAX_COMPOSITE_PIXELS: u64 = 100_000_000;
/// Maximum PSD byte size to automatically parse full layer list on single-click inspection.
/// Larger PSDs show instant header telemetry and let the user trigger full layer decode on demand.
const INSPECT_AUTO_FULL_DECODE_LIMIT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LAYER_ENTRIES: usize = 1500;
const MAX_CACHED_PARSED_PSDS: usize = 2;
const MAX_LAYER_CACHE_BYTES: usize = 384 * 1024 * 1024;
const TARGET_LAYER_CACHE_BYTES: usize = 288 * 1024 * 1024;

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
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// Effective visibility in Photoshop (accounting for ancestor group visibility).
    pub visible: bool,
    /// Layer's own eye toggle in Photoshop (before ancestor group visibility).
    pub self_visible: bool,
    pub opacity: u8,
    pub blend_mode: String,
    pub group_path: Vec<String>,
    pub clipping_mask: bool,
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
    pub layers_parsed: bool,
    pub can_toggle_layers: bool,
    pub layers_truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdRenderLayersResult {
    pub width: u32,
    pub height: u32,
    pub rendered_layer_count: usize,
    pub duration_ms: u64,
    pub data_url: String,
}

struct CroppedLayerRgba {
    x0: usize,
    y0: usize,
    w: usize,
    h: usize,
    pixels: Vec<u8>, // w * h * 4
}

struct CachedParsedPsd {
    key: (String, u64, u128),
    psd: NativePsd,
    layer_cache: Mutex<(u32, u32, Vec<Option<Option<CroppedLayerRgba>>>)>,
}

fn parsed_psd_cache() -> &'static Mutex<Vec<Arc<CachedParsedPsd>>> {
    static CACHE: OnceLock<Mutex<Vec<Arc<CachedParsedPsd>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn psd_file_cache_key(path: &Path) -> KernelResult<(String, u64, u128)> {
    let meta = fs::metadata(path)?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Ok((path.to_string_lossy().to_string(), meta.len(), mtime))
}

fn get_or_parse_psd_cached(path: &Path) -> KernelResult<Arc<CachedParsedPsd>> {
    let key = psd_file_cache_key(path)?;
    if let Ok(mut guard) = parsed_psd_cache().lock() {
        if let Some(pos) = guard.iter().position(|entry| entry.key == key) {
            let hit = guard.remove(pos);
            guard.push(hit.clone());
            return Ok(hit);
        }
    }

    let bytes = fs::read(path)?;
    let parsed = NativePsd::parse(bytes)?;

    let layer_len = parsed.layers().len();
    let entry = Arc::new(CachedParsedPsd {
        key,
        psd: parsed,
        layer_cache: Mutex::new((0, 0, (0..layer_len).map(|_| None).collect())),
    });

    if let Ok(mut guard) = parsed_psd_cache().lock() {
        guard.retain(|e| e.key != entry.key);
        while guard.len() >= MAX_CACHED_PARSED_PSDS {
            guard.remove(0);
        }
        guard.push(entry.clone());
    }
    Ok(entry)
}

#[inline]
fn mix_channel(cb: f32, cs: f32, mode: &str) -> f32 {
    match mode {
        "Normal" | "PassThrough" | "Dissolve" => cs,
        "Darken" | "DarkerColor" => cb.min(cs),
        "Multiply" => cb * cs,
        "ColorBurn" => {
            if cb >= 1.0 {
                1.0
            } else if cs <= 0.0 {
                0.0
            } else {
                (1.0 - (1.0 - cb) / cs).max(0.0)
            }
        }
        "LinearBurn" => (cb + cs - 1.0).max(0.0),
        "Lighten" | "LighterColor" => cb.max(cs),
        "Screen" => 1.0 - (1.0 - cb) * (1.0 - cs),
        "ColorDodge" => {
            if cb <= 0.0 {
                0.0
            } else if cs >= 1.0 {
                1.0
            } else {
                (cb / (1.0 - cs)).min(1.0)
            }
        }
        "LinearDodge" => (cb + cs).min(1.0),
        "Overlay" => {
            if cb <= 0.5 {
                2.0 * cb * cs
            } else {
                1.0 - 2.0 * (1.0 - cb) * (1.0 - cs)
            }
        }
        "SoftLight" => {
            if cs <= 0.5 {
                cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb)
            } else {
                let d = if cb <= 0.25 {
                    ((16.0 * cb - 12.0) * cb + 4.0) * cb
                } else {
                    cb.sqrt()
                };
                cb + (2.0 * cs - 1.0) * (d - cb)
            }
        }
        "HardLight" => {
            if cs <= 0.5 {
                2.0 * cb * cs
            } else {
                1.0 - 2.0 * (1.0 - cb) * (1.0 - cs)
            }
        }
        "Difference" => (cb - cs).abs(),
        "Exclusion" => cb + cs - 2.0 * cb * cs,
        "Subtract" => (cb - cs).max(0.0),
        "Divide" => {
            if cs <= 0.0 {
                1.0
            } else {
                (cb / cs).min(1.0)
            }
        }
        _ => cs,
    }
}

#[inline]
fn blend_src_over(dst: &mut [u8], src: [u8; 4], opacity: u8, mode: &str, clip_alpha: Option<u8>) {
    if matches!(mode, "Normal" | "PassThrough") {
        let mut sa = if opacity == 255 {
            src[3] as u32
        } else {
            (src[3] as u32 * opacity as u32 + 127) / 255
        };
        if let Some(clip) = clip_alpha {
            sa = (sa * clip as u32 + 127) / 255;
        }
        if sa == 0 {
            return;
        }
        let da = dst[3] as u32;
        if da == 0 || sa == 255 {
            dst[0] = src[0];
            dst[1] = src[1];
            dst[2] = src[2];
            dst[3] = sa as u8;
            return;
        }
        let back = da * (255 - sa);
        let alpha = sa * 255 + back;
        let half = alpha / 2;
        let sa255 = sa * 255;
        dst[0] = ((src[0] as u32 * sa255 + dst[0] as u32 * back + half) / alpha) as u8;
        dst[1] = ((src[1] as u32 * sa255 + dst[1] as u32 * back + half) / alpha) as u8;
        dst[2] = ((src[2] as u32 * sa255 + dst[2] as u32 * back + half) / alpha) as u8;
        dst[3] = ((alpha + 127) / 255) as u8;
        return;
    }
    let mut sa = (src[3] as f32 / 255.0) * (opacity as f32 / 255.0);
    if let Some(ca) = clip_alpha {
        sa *= ca as f32 / 255.0;
    }
    if sa <= 0.0 {
        return;
    }
    let da = dst[3] as f32 / 255.0;
    let sr = src[0] as f32 / 255.0;
    let sg = src[1] as f32 / 255.0;
    let sb = src[2] as f32 / 255.0;

    if da <= 0.0 {
        dst[0] = (sr * 255.0).round().clamp(0.0, 255.0) as u8;
        dst[1] = (sg * 255.0).round().clamp(0.0, 255.0) as u8;
        dst[2] = (sb * 255.0).round().clamp(0.0, 255.0) as u8;
        dst[3] = (sa * 255.0).round().clamp(0.0, 255.0) as u8;
        return;
    }

    let dr = dst[0] as f32 / 255.0;
    let dg = dst[1] as f32 / 255.0;
    let db = dst[2] as f32 / 255.0;

    let mr = mix_channel(dr, sr, mode);
    let mg = mix_channel(dg, sg, mode);
    let mb = mix_channel(db, sb, mode);

    let cr = (1.0 - da) * sr + da * mr;
    let cg = (1.0 - da) * sg + da * mg;
    let cb = (1.0 - da) * sb + da * mb;

    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        dst[3] = 0;
        return;
    }
    let out_r = (cr * sa + dr * da * (1.0 - sa)) / out_a;
    let out_g = (cg * sa + dg * da * (1.0 - sa)) / out_a;
    let out_b = (cb * sa + db * da * (1.0 - sa)) / out_a;

    dst[0] = (out_r * 255.0).round().clamp(0.0, 255.0) as u8;
    dst[1] = (out_g * 255.0).round().clamp(0.0, 255.0) as u8;
    dst[2] = (out_b * 255.0).round().clamp(0.0, 255.0) as u8;
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

/// Renders an interactive composite preview PNG data URL containing ONLY the specified PSD layer indices
/// (0 = topmost layer, matching `PsdLayerInfo.index`), supporting both hiding visible layers and revealing
/// originally hidden layers, plus opacity, Photoshop blend modes, and clipping masks.
pub fn render_psd_layers(
    path: &Path,
    visible_indices: &[usize],
    max_side: u32,
) -> KernelResult<PsdRenderLayersResult> {
    let start = Instant::now();
    let cached = get_or_parse_psd_cached(path)?;
    let psd_w = cached.psd.width();
    let psd_h = cached.psd.height();
    if psd_w == 0 || psd_h == 0 {
        return Err(KernelError::InvalidArgument("Invalid PSD dimensions".into()));
    }
    let pixel_count_u64 = (psd_w as u64).saturating_mul(psd_h as u64);
    if pixel_count_u64 > MAX_COMPOSITE_PIXELS {
        return Err(KernelError::InvalidArgument(format!(
            "PSD canvas too large for live layer compositing ({psd_w}x{psd_h})"
        )));
    }

    let visible_set: HashSet<usize> = visible_indices.iter().copied().collect();
    let layers = cached.psd.layers();
    let total_layers = layers.len();

    let cap = max_side.clamp(256, 4096);
    let scale = (cap as f64 / psd_w.max(psd_h) as f64).min(1.0);
    let out_w = ((psd_w as f64 * scale).round() as u32).max(1);
    let out_h = ((psd_h as f64 * scale).round() as u32).max(1);
    let mut guard = cached.layer_cache.lock()
        .map_err(|_| KernelError::Internal("psd layer cache lock poisoned".into()))?;
    if (guard.0, guard.1) != (out_w, out_h) {
        *guard = (out_w, out_h, (0..total_layers).map(|_| None).collect());
    }
    // Bound simultaneous channel decompression while retaining decoded preview crops.
    for (batch_index, batch) in guard.2.chunks_mut(4).enumerate() {
        batch.par_iter_mut().enumerate().try_for_each(|(offset, slot)| -> KernelResult<()> {
            let idx = batch_index * 4 + offset;
            if slot.is_none() && visible_set.contains(&idx) && layers[idx].opacity() > 0 {
                *slot = Some(cached.psd.decode_crop(idx, out_w, out_h)?);
            }
            Ok(())
        })?;
    }
    let cache_guard = &guard.2;
    let w_usize = out_w as usize;
    let mut canvas = vec![0u8; w_usize * out_h as usize * 4];
    let mut rendered_layer_count = 0usize;
    let mut active_clip_base_idx: Option<usize> = None;
    let mut active_clip_base_visible = false;

    for idx in (0..total_layers).rev() {
        let layer = &layers[idx];
        let is_clipped = layer.is_clipping_mask();
        let is_selected = visible_set.contains(&idx);

        if !is_clipped {
            active_clip_base_idx = Some(idx);
            active_clip_base_visible = is_selected && layer.opacity() > 0;
        } else if !active_clip_base_visible {
            // Clipped layer whose base layer is hidden does not render in Photoshop
            continue;
        }

        if !is_selected || layer.opacity() == 0 {
            continue;
        }

        let Some(cropped) = cache_guard
            .get(idx)
            .and_then(|slot| slot.as_ref())
            .and_then(|inner| inner.as_ref())
        else {
            continue;
        };

        let opacity = layer.opacity();
        let mode = layer.blend_mode();
        let base_crop: Option<&CroppedLayerRgba> = if is_clipped {
            active_clip_base_idx.and_then(|bidx| {
                cache_guard
                    .get(bidx)
                    .and_then(|slot| slot.as_ref())
                    .and_then(|inner| inner.as_ref())
            })
        } else {
            None
        };
        let base_opacity = active_clip_base_idx
            .map(|bidx| layers[bidx].opacity())
            .unwrap_or(255);

        for ly in 0..cropped.h {
            let cy = cropped.y0 + ly;
            let row_src_base = ly * cropped.w * 4;
            let row_dst_base = (cy * w_usize + cropped.x0) * 4;
            for lx in 0..cropped.w {
                let so = row_src_base + lx * 4;
                let a = cropped.pixels[so + 3];
                if a == 0 {
                    continue;
                }
                let clip_alpha = if is_clipped {
                    match base_crop {
                        Some(bc) => {
                            let cx = cropped.x0 + lx;
                            if cx >= bc.x0 && cx < bc.x0 + bc.w && cy >= bc.y0 && cy < bc.y0 + bc.h {
                                let bo = ((cy - bc.y0) * bc.w + (cx - bc.x0)) * 4;
                                let ba = ((bc.pixels[bo + 3] as u16 * base_opacity as u16) / 255) as u8;
                                if ba == 0 {
                                    continue;
                                }
                                Some(ba)
                            } else {
                                continue;
                            }
                        }
                        None => continue,
                    }
                } else {
                    None
                };

                let doff = row_dst_base + lx * 4;
                let src_px = [
                    cropped.pixels[so],
                    cropped.pixels[so + 1],
                    cropped.pixels[so + 2],
                    a,
                ];
                blend_src_over(&mut canvas[doff..doff + 4], src_px, opacity, mode, clip_alpha);
            }
        }

        rendered_layer_count += 1;
    }

    // Evict selectively only when cached preview crops exceed budget (never wipe active cache wholesale).
    let mut cached_bytes: usize = guard
        .2
        .iter()
        .filter_map(|slot| slot.as_ref()?.as_ref())
        .map(|crop| crop.pixels.len())
        .sum();
    if cached_bytes > MAX_LAYER_CACHE_BYTES {
        // Pass 1: drop currently hidden layers first
        for (idx, slot) in guard.2.iter_mut().enumerate() {
            if cached_bytes <= TARGET_LAYER_CACHE_BYTES {
                break;
            }
            if !visible_set.contains(&idx) {
                if let Some(Some(crop)) = slot.as_ref() {
                    cached_bytes = cached_bytes.saturating_sub(crop.pixels.len());
                    *slot = None;
                }
            }
        }
        // Pass 2: if still over budget, evict only the largest remaining entries
        if cached_bytes > TARGET_LAYER_CACHE_BYTES {
            let mut sized: Vec<(usize, usize)> = guard
                .2
                .iter()
                .enumerate()
                .filter_map(|(i, slot)| Some((i, slot.as_ref()?.as_ref()?.pixels.len())))
                .collect();
            sized.sort_by(|a, b| b.1.cmp(&a.1));
            for (idx, sz) in sized {
                if cached_bytes <= TARGET_LAYER_CACHE_BYTES {
                    break;
                }
                guard.2[idx] = None;
                cached_bytes = cached_bytes.saturating_sub(sz);
            }
        }
    }
    drop(guard);
    let rgba_img = RgbaImage::from_raw(out_w, out_h, canvas)
        .ok_or_else(|| KernelError::Internal("Failed to build PSD composited RGBA".into()))?;
    let dyn_img = DynamicImage::ImageRgba8(rgba_img);

    let mut png_bytes = Vec::new();
    let encoder = PngEncoder::new_with_quality(
        Cursor::new(&mut png_bytes),
        CompressionType::Fast,
        PngFilterType::NoFilter,
    );
    dyn_img
        .write_with_encoder(encoder)
        .map_err(|e| KernelError::Internal(format!("encode PSD layer composite failed: {e}")))?;

    let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
    Ok(PsdRenderLayersResult {
        width: out_w,
        height: out_h,
        rendered_layer_count,
        duration_ms: start.elapsed().as_millis() as u64,
        data_url: format!("data:image/png;base64,{b64}"),
    })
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

fn read_u64_be<R: Read>(r: &mut R) -> std::io::Result<u64> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)?;
    Ok(u64::from_be_bytes(b))
}

fn unpack_packbits_scanline(src: &[u8], expected_len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(expected_len);
    let mut i = 0usize;
    while i < src.len() && out.len() < expected_len {
        let header = src[i] as i8;
        i += 1;
        if header >= 0 {
            let count = (header as usize) + 1;
            let take = count.min(src.len().saturating_sub(i)).min(expected_len - out.len());
            out.extend_from_slice(&src[i..i + take]);
            i += take;
        } else if header != -128 {
            let count = (1 - (header as i32)) as usize;
            if i >= src.len() {
                break;
            }
            let val = src[i];
            i += 1;
            let put = count.min(expected_len - out.len());
            out.resize(out.len() + put, val);
        }
    }
    if out.len() < expected_len {
        out.resize(expected_len, 0);
    }
    out
}

/// Streaming decoder for Photoshop's merged composite **Image Data Section** (section 5 at the end of PSD/PSB).
///
/// Why this matters:
/// - Skips the entire Layer & Mask Information section in O(1) via `seek`, so even 200 MB+ multi-layer PSDs
///   or PSB (v2) files decode in tens of milliseconds without loading layers into RAM.
/// - Works for PSD v1 & PSB v2, 8-bit & 16-bit depth, Raw (0) & PackBits RLE (1) compression,
///   RGB / RGBA / Grayscale / CMYK color modes, and newer Photoshop files whose layer tags fail in `psd::Psd::from_bytes`.
pub fn decode_psd_merged_composite(path: &Path) -> KernelResult<DynamicImage> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(128 * 1024, file);

    let mut sig = [0u8; 4];
    reader.read_exact(&mut sig)?;
    if &sig != b"8BPS" {
        return Err(KernelError::InvalidArgument("Not a valid PSD/PSB signature".into()));
    }
    let version = read_u16_be(&mut reader)?;
    if version != 1 && version != 2 {
        return Err(KernelError::InvalidArgument(format!("Unsupported PSD version: {version}")));
    }
    let mut reserved = [0u8; 6];
    reader.read_exact(&mut reserved)?;
    let channels = read_u16_be(&mut reader)? as usize;
    let height = read_u32_be(&mut reader)?;
    let width = read_u32_be(&mut reader)?;
    let depth = read_u16_be(&mut reader)?;
    let color_mode = read_u16_be(&mut reader)?;

    if width == 0 || height == 0 || channels == 0 {
        return Err(KernelError::InvalidArgument("Invalid PSD dimensions".into()));
    }
    let pixel_count_u64 = (width as u64).saturating_mul(height as u64);
    if pixel_count_u64 > MAX_COMPOSITE_PIXELS {
        return Err(KernelError::InvalidArgument(format!(
            "PSD canvas too large for composite decode ({width}x{height})"
        )));
    }
    if depth != 8 && depth != 16 {
        return Err(KernelError::InvalidArgument(format!(
            "Unsupported PSD bit depth for composite decode: {depth}"
        )));
    }

    // Section 2: Color Mode Data (skip)
    let color_data_len = read_u32_be(&mut reader)? as u64;
    if color_data_len > 0 {
        reader.seek(SeekFrom::Current(color_data_len as i64))?;
    }

    // Section 3: Image Resources (skip)
    let resources_len = read_u32_be(&mut reader)? as u64;
    if resources_len > 0 {
        reader.seek(SeekFrom::Current(resources_len as i64))?;
    }

    // Section 4: Layer and Mask Information (skip in O(1) — u32 in PSD v1, u64 in PSB v2)
    let layer_mask_len = if version == 2 {
        read_u64_be(&mut reader)?
    } else {
        read_u32_be(&mut reader)? as u64
    };
    if layer_mask_len > 0 {
        reader.seek(SeekFrom::Current(layer_mask_len as i64))?;
    }

    // Section 5: Image Data Section (merged composite saved by Photoshop when "Maximize Compatibility" is on)
    let compression = read_u16_be(&mut reader)?;
    if compression != 0 && compression != 1 {
        return Err(KernelError::InvalidArgument(format!(
            "Unsupported PSD Image Data compression: {compression}"
        )));
    }

    let bytes_per_sample: usize = if depth == 16 { 2 } else { 1 };
    let row_bytes = (width as usize)
        .checked_mul(bytes_per_sample)
        .ok_or_else(|| KernelError::InvalidArgument("Row byte overflow".into()))?;
    let h_usize = height as usize;
    let w_usize = width as usize;
    let pixel_count = w_usize
        .checked_mul(h_usize)
        .ok_or_else(|| KernelError::InvalidArgument("Pixel count overflow".into()))?;

    // Only need up to the first 4 color/alpha channels (RGB/RGBA/CMYK/Grayscale+Alpha)
    let needed_channels = match color_mode {
        1 => channels.min(2),       // Grayscale (+ optional Alpha)
        3 | 4 => channels.min(4),   // RGB (+ optional Alpha) or CMYK
        _ => {
            return Err(KernelError::InvalidArgument(format!(
                "Unsupported PSD color mode {color_mode} for composite decode"
            )))
        }
    };

    let mut channel_planes: Vec<Vec<u8>> = Vec::with_capacity(needed_channels);

    if compression == 0 {
        // Raw planar: channel 0 full plane, channel 1 full plane, ...
        let mut row_buf = vec![0u8; row_bytes];
        for _ch in 0..needed_channels {
            let mut plane = Vec::with_capacity(pixel_count);
            for _y in 0..h_usize {
                reader.read_exact(&mut row_buf)?;
                if depth == 8 {
                    plane.extend_from_slice(&row_buf);
                } else {
                    // 16-bit big-endian: high byte is the exact 8-bit perceptual sample
                    for x in 0..w_usize {
                        plane.push(row_buf[x * 2]);
                    }
                }
            }
            channel_planes.push(plane);
        }
    } else {
        // PackBits RLE: first read scanline byte-counts table for ALL channels × height
        // (u16 per scanline in PSD v1, u32 per scanline in PSB v2)
        let total_rows = channels
            .checked_mul(h_usize)
            .ok_or_else(|| KernelError::InvalidArgument("RLE scanline count overflow".into()))?;
        let mut row_lengths = Vec::with_capacity(total_rows);
        if version == 2 {
            for _ in 0..total_rows {
                row_lengths.push(read_u32_be(&mut reader)? as usize);
            }
        } else {
            for _ in 0..total_rows {
                row_lengths.push(read_u16_be(&mut reader)? as usize);
            }
        }

        let mut compressed_buf: Vec<u8> = Vec::new();
        for ch in 0..needed_channels {
            let mut plane = Vec::with_capacity(pixel_count);
            let base = ch * h_usize;
            for y in 0..h_usize {
                let comp_len = row_lengths[base + y];
                compressed_buf.resize(comp_len, 0);
                reader.read_exact(&mut compressed_buf)?;
                let decoded_row = unpack_packbits_scanline(&compressed_buf, row_bytes);
                if depth == 8 {
                    plane.extend_from_slice(&decoded_row);
                } else {
                    for x in 0..w_usize {
                        plane.push(decoded_row[x * 2]);
                    }
                }
            }
            channel_planes.push(plane);
        }
    }

    // Compose planar channels into RGBA8
    let mut rgba = vec![255u8; pixel_count * 4];
    match color_mode {
        3 => {
            // RGB / RGBA
            if channel_planes.len() < 3 {
                return Err(KernelError::InvalidArgument("RGB PSD has fewer than 3 channels".into()));
            }
            let r = &channel_planes[0];
            let g = &channel_planes[1];
            let b = &channel_planes[2];
            let a = channel_planes.get(3);
            for i in 0..pixel_count {
                let o = i * 4;
                rgba[o] = r[i];
                rgba[o + 1] = g[i];
                rgba[o + 2] = b[i];
                rgba[o + 3] = a.map(|ap| ap[i]).unwrap_or(255);
            }
        }
        1 => {
            // Grayscale (+ optional Alpha)
            let gray = &channel_planes[0];
            let a = channel_planes.get(1);
            for i in 0..pixel_count {
                let o = i * 4;
                let v = gray[i];
                rgba[o] = v;
                rgba[o + 1] = v;
                rgba[o + 2] = v;
                rgba[o + 3] = a.map(|ap| ap[i]).unwrap_or(255);
            }
        }
        4 => {
            // CMYK (Photoshop stores CMYK channels inverted: 255 = 0% ink, 0 = 100% ink)
            if channel_planes.len() < 4 {
                return Err(KernelError::InvalidArgument("CMYK PSD has fewer than 4 channels".into()));
            }
            let c = &channel_planes[0];
            let m = &channel_planes[1];
            let y = &channel_planes[2];
            let k = &channel_planes[3];
            for i in 0..pixel_count {
                let o = i * 4;
                let kv = k[i] as u32;
                rgba[o] = ((c[i] as u32 * kv) / 255) as u8;
                rgba[o + 1] = ((m[i] as u32 * kv) / 255) as u8;
                rgba[o + 2] = ((y[i] as u32 * kv) / 255) as u8;
                rgba[o + 3] = 255;
            }
        }
        _ => unreachable!(),
    }

    let img = RgbaImage::from_raw(width, height, rgba)
        .ok_or_else(|| KernelError::Internal("Failed to assemble PSD RGBA image".into()))?;
    Ok(DynamicImage::ImageRgba8(img))
}

/// Decodes a PSD/PSB file into a full-resolution visual `DynamicImage`:
/// 1) Fast O(1)-seek streaming decode of Photoshop's merged Image Data section (supports PSD v1 & PSB v2,
///    >40 MB files, 8/16-bit, RGB/RGBA/Grayscale/CMYK, Raw & PackBits RLE — never limited by layer parser).
/// 2) Fallback to `psd::Psd::from_bytes` full layer compositing (for PSDs saved without "Maximize Compatibility").
/// 3) Final fallback to Photoshop's embedded JPEG thumbnail only when neither composite exists.
pub fn decode_psd_visual(path: &Path, force_full_decode: bool) -> KernelResult<DynamicImage> {
    if let Ok(img) = decode_psd_merged_composite(path) {
        return Ok(img);
    }

    let file_size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let (header, embedded_thumb) = read_psd_header_and_embedded_thumb(path)?;

    let should_full = force_full_decode || file_size <= FAST_FULL_DECODE_LIMIT_BYTES;

    if should_full {
        if let Ok(cached) = get_or_parse_psd_cached(path) {
            let visible_indices: Vec<usize> = cached
                .psd
                .layers()
                .iter()
                .enumerate()
                .filter(|(_, l)| l.effective_visible())
                .map(|(i, _)| i)
                .collect();
            if !visible_indices.is_empty() {
                let max_side = header.width.max(header.height).clamp(256, 4096);
                if let Ok(rendered) = render_psd_layers(path, &visible_indices, max_side) {
                    if let Some(b64) = rendered.data_url.strip_prefix("data:image/png;base64,") {
                        if let Ok(png_bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                            if let Ok(img) =
                                image::load_from_memory_with_format(&png_bytes, ImageFormat::Png)
                            {
                                return Ok(img);
                            }
                        }
                    }
                }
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
    let mut layers_parsed = false;
    let mut layers_truncated = false;
    let mut preview_source = if embedded_thumb.is_some() {
        "embedded_thumb".to_string()
    } else {
        "none".to_string()
    };

    let should_full = force_full_decode || file_size_bytes <= INSPECT_AUTO_FULL_DECODE_LIMIT_BYTES;

    if should_full {
        if let Ok(cached) = get_or_parse_psd_cached(path) {
            let (count, list, truncated) = cached.psd.layer_infos();
            layer_count = count;
            layers = list;
            layers_parsed = true;
            layers_truncated = truncated;
            if count > 0 || embedded_thumb.is_none() { preview_source = "composite".to_string(); }
        }
    }

    let can_toggle_layers = layers_parsed && !layers.is_empty();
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
        layers_parsed,
        can_toggle_layers,
        layers_truncated,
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

    #[test]
    fn psb_v2_packbits_rle_skips_layers_and_decodes_full_composite() {
        let tmp = std::env::temp_dir().join("vexel_psb_rle_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let w: u32 = 8;
        let h: u32 = 6;
        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&2u16.to_be_bytes()); // PSB v2
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&4u16.to_be_bytes()); // RGBA
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&8u16.to_be_bytes());
        out.extend_from_slice(&3u16.to_be_bytes()); // RGB
        // Color mode data = 0
        out.extend_from_slice(&0u32.to_be_bytes());
        // Image resources = 0
        out.extend_from_slice(&0u32.to_be_bytes());
        // Layer & Mask Info (u64 in PSB v2): dummy 64 bytes skipped in O(1)
        out.extend_from_slice(&64u64.to_be_bytes());
        out.extend_from_slice(&[0xABu8; 64]);
        // Image Data Section: compression = 1 (PackBits RLE)
        out.extend_from_slice(&1u16.to_be_bytes());
        // Row byte-count table (u32 per scanline in PSB v2): 4 channels * 6 rows, each encoded as 2 bytes RLE
        let rle_vals = [10u8, 120u8, 230u8, 255u8];
        for _ in 0..(4 * h) {
            out.extend_from_slice(&2u32.to_be_bytes());
        }
        // PackBits run: header = -(8 - 1) = -7 = 0xF9 repeats val 8 times
        for val in rle_vals {
            for _ in 0..h {
                out.push((-7i8) as u8);
                out.push(val);
            }
        }

        let p = tmp.join("large_sheet.psb");
        fs::write(&p, out).unwrap();

        let img = decode_psd_visual(&p, false).unwrap();
        assert_eq!(img.width(), w);
        assert_eq!(img.height(), h);
        let rgba = img.to_rgba8();
        assert_eq!(rgba.get_pixel(0, 0).0, [10, 120, 230, 255]);
        assert_eq!(rgba.get_pixel(7, 5).0, [10, 120, 230, 255]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn psd_16bit_composite_decodes_full_resolution() {
        let tmp = std::env::temp_dir().join("vexel_psd_16bit_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let w: u32 = 4;
        let h: u32 = 2;
        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&3u16.to_be_bytes()); // RGB
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&16u16.to_be_bytes()); // 16-bit
        out.extend_from_slice(&3u16.to_be_bytes()); // RGB
        out.extend_from_slice(&0u32.to_be_bytes()); // Color mode
        out.extend_from_slice(&0u32.to_be_bytes()); // Resources
        out.extend_from_slice(&0u32.to_be_bytes()); // Layers
        out.extend_from_slice(&0u16.to_be_bytes()); // Raw
        for hi in [200u8, 100u8, 50u8] {
            for _ in 0..(w * h) {
                out.push(hi);
                out.push(0x00);
            }
        }

        let p = tmp.join("hdr_ui.psd");
        fs::write(&p, out).unwrap();

        let img = decode_psd_visual(&p, false).unwrap();
        assert_eq!(img.width(), w);
        assert_eq!(img.height(), h);
        let rgba = img.to_rgba8();
        assert_eq!(rgba.get_pixel(0, 0).0, [200, 100, 50, 255]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn psd_layer_visibility_toggle_and_compositing_works() {
        let tmp = std::env::temp_dir().join("vexel_psd_layer_toggle_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // Build a valid 2x2 8-bit RGBA PSD v1 with 2 layers:
        // File order is bottom-to-top; psd crate reverses it to top-to-bottom:
        //   - Bottom layer ("BaseRed", visible: flags=0, color=[255,0,0,255]) -> index 1
        //   - Top layer ("HiddenBlue", hidden: flags=2, color=[0,0,255,255]) -> index 0
        let w: u32 = 2;
        let h: u32 = 2;
        let px_count = (w * h) as usize;

        let build_layer_record = |name: &str, flags: u8| -> Vec<u8> {
            let mut rec = Vec::new();
            rec.extend_from_slice(&0i32.to_be_bytes()); // top
            rec.extend_from_slice(&0i32.to_be_bytes()); // left
            rec.extend_from_slice(&(h as i32).to_be_bytes()); // bottom
            rec.extend_from_slice(&(w as i32).to_be_bytes()); // right
            rec.extend_from_slice(&4u16.to_be_bytes()); // 4 channels: R, G, B, A
            for ch_id in [-1i16, 0i16, 1i16, 2i16] {
                rec.extend_from_slice(&ch_id.to_be_bytes());
                rec.extend_from_slice(&((2 + px_count) as u32).to_be_bytes());
            }
            rec.extend_from_slice(b"8BIM");
            rec.extend_from_slice(b"norm");
            rec.push(255); // opacity
            rec.push(0); // clipping = 0 (base)
            rec.push(flags); // bit 1: 0=visible, 1=hidden
            rec.push(0); // filler

            let name_bytes = name.as_bytes();
            let mut extra = Vec::new();
            extra.extend_from_slice(&0u32.to_be_bytes()); // mask data len
            extra.extend_from_slice(&0u32.to_be_bytes()); // blending ranges len
            extra.push(name_bytes.len() as u8);
            extra.extend_from_slice(name_bytes);
            let pad = (4 - ((name_bytes.len() + 1) % 4)) % 4;
            extra.resize(extra.len() + pad, 0);

            rec.extend_from_slice(&(extra.len() as u32).to_be_bytes());
            rec.extend_from_slice(&extra);
            rec
        };

        let build_layer_channels = |rgba: [u8; 4]| -> Vec<u8> {
            let mut ch = Vec::new();
            // Channel order matches record: -1 (A), 0 (R), 1 (G), 2 (B)
            for val in [rgba[3], rgba[0], rgba[1], rgba[2]] {
                ch.extend_from_slice(&0u16.to_be_bytes()); // raw compression
                ch.resize(ch.len() + px_count, val);
            }
            ch
        };

        let mut layer_info = Vec::new();
        layer_info.extend_from_slice(&2i16.to_be_bytes());
        layer_info.extend_from_slice(&build_layer_record("BaseRed", 0)); // visible
        layer_info.extend_from_slice(&build_layer_record("HiddenBlue", 2)); // hidden
        layer_info.extend_from_slice(&build_layer_channels([255, 0, 0, 255]));
        layer_info.extend_from_slice(&build_layer_channels([0, 0, 255, 255]));
        if layer_info.len() % 2 == 1 {
            layer_info.push(0);
        }

        let mut layer_mask_sec = Vec::new();
        layer_mask_sec.extend_from_slice(&(layer_info.len() as u32).to_be_bytes());
        layer_mask_sec.extend_from_slice(&layer_info);

        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&4u16.to_be_bytes());
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&8u16.to_be_bytes());
        out.extend_from_slice(&3u16.to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes()); // color mode
        out.extend_from_slice(&0u32.to_be_bytes()); // resources
        out.extend_from_slice(&(layer_mask_sec.len() as u32).to_be_bytes());
        out.extend_from_slice(&layer_mask_sec);
        // Image Data Section (merged composite: red)
        out.extend_from_slice(&0u16.to_be_bytes());
        for val in [255u8, 0, 0, 255] {
            out.resize(out.len() + px_count, val);
        }

        let p = tmp.join("two_layers.psd");
        fs::write(&p, out).unwrap();

        let info = inspect_psd_details(&p, true).unwrap();
        assert_eq!(info.layer_count, 2);
        assert!(info.can_toggle_layers);
        assert_eq!(info.layers[0].name, "HiddenBlue");
        assert!(!info.layers[0].visible);
        assert_eq!(info.layers[1].name, "BaseRed");
        assert!(info.layers[1].visible);

        // Reveal originally hidden top layer (index 0) + keep base (index 1) -> blue wins on top
        let res_both = render_psd_layers(&p, &[0, 1], 1024).unwrap();
        assert_eq!(res_both.rendered_layer_count, 2);
        let b64_both = res_both.data_url.strip_prefix("data:image/png;base64,").unwrap();
        let img_both = image::load_from_memory(&base64::engine::general_purpose::STANDARD.decode(b64_both).unwrap())
            .unwrap()
            .to_rgba8();
        assert_eq!(img_both.get_pixel(0, 0).0, [0, 0, 255, 255]);

        // Hide top layer, only show base layer (index 1) -> red
        let res_base = render_psd_layers(&p, &[1], 1024).unwrap();
        let b64_base = res_base.data_url.strip_prefix("data:image/png;base64,").unwrap();
        let img_base = image::load_from_memory(&base64::engine::general_purpose::STANDARD.decode(b64_base).unwrap())
            .unwrap()
            .to_rgba8();
        assert_eq!(img_base.get_pixel(0, 0).0, [255, 0, 0, 255]);

        // Re-show top layer again (index 0 + 1) -> blue returns identically from preview cache
        let res_reshow = render_psd_layers(&p, &[0, 1], 1024).unwrap();
        assert_eq!(res_reshow.rendered_layer_count, 2);
        let b64_reshow = res_reshow.data_url.strip_prefix("data:image/png;base64,").unwrap();
        let img_reshow = image::load_from_memory(&base64::engine::general_purpose::STANDARD.decode(b64_reshow).unwrap())
            .unwrap()
            .to_rgba8();
        assert_eq!(img_reshow.get_pixel(0, 0).0, [0, 0, 255, 255]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn psd_shape_layer_hide_and_reshow_roundtrip_works() {
        let tmp = std::env::temp_dir().join("vexel_psd_shape_roundtrip_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // 4x4 PSD with bottom red raster layer (index 1) + top green SoCo shape layer with -2 mask (index 0)
        let w: u32 = 4;
        let h: u32 = 4;
        let px_count = (w * h) as usize;

        // Bottom raster layer: full 4x4 red
        let mut base_rec = Vec::new();
        base_rec.extend_from_slice(&0i32.to_be_bytes());
        base_rec.extend_from_slice(&0i32.to_be_bytes());
        base_rec.extend_from_slice(&(h as i32).to_be_bytes());
        base_rec.extend_from_slice(&(w as i32).to_be_bytes());
        base_rec.extend_from_slice(&4u16.to_be_bytes());
        for ch_id in [-1i16, 0, 1, 2] {
            base_rec.extend_from_slice(&ch_id.to_be_bytes());
            base_rec.extend_from_slice(&((2 + px_count) as u32).to_be_bytes());
        }
        base_rec.extend_from_slice(b"8BIMnorm");
        base_rec.extend_from_slice(&[255, 0, 0, 0]);
        let mut base_extra = Vec::new();
        base_extra.extend_from_slice(&0u32.to_be_bytes());
        base_extra.extend_from_slice(&0u32.to_be_bytes());
        base_extra.push(4);
        base_extra.extend_from_slice(b"Base");
        base_extra.extend_from_slice(&[0, 0, 0]);
        base_rec.extend_from_slice(&(base_extra.len() as u32).to_be_bytes());
        base_rec.extend_from_slice(&base_extra);

        // Top shape layer: empty rect, SoCo green [0, 200, 40], channel -2 mask covering (1..3, 1..3)
        let mut shape_rec = Vec::new();
        for _ in 0..4 {
            shape_rec.extend_from_slice(&0i32.to_be_bytes());
        }
        shape_rec.extend_from_slice(&1u16.to_be_bytes());
        shape_rec.extend_from_slice(&(-2i16).to_be_bytes());
        shape_rec.extend_from_slice(&(2u32 + 4).to_be_bytes());
        shape_rec.extend_from_slice(b"8BIMnorm");
        shape_rec.extend_from_slice(&[255, 0, 0, 0]);

        let mut mask_data = Vec::new();
        mask_data.extend_from_slice(&1i32.to_be_bytes()); // top
        mask_data.extend_from_slice(&1i32.to_be_bytes()); // left
        mask_data.extend_from_slice(&3i32.to_be_bytes()); // bottom
        mask_data.extend_from_slice(&3i32.to_be_bytes()); // right
        mask_data.push(0); // default transparent
        mask_data.push(8); // rendered from vector
        mask_data.extend_from_slice(&[0, 0]); // pad to 20 bytes

        let mut soco = Vec::new();
        for (key, value) in [(b"Rd  ", 0.0_f64), (b"Grn ", 200.0), (b"Bl  ", 40.0)] {
            soco.extend_from_slice(&[0; 4]);
            soco.extend_from_slice(key);
            soco.extend_from_slice(b"doub");
            soco.extend_from_slice(&value.to_be_bytes());
        }

        let mut shape_extra = Vec::new();
        shape_extra.extend_from_slice(&(mask_data.len() as u32).to_be_bytes());
        shape_extra.extend_from_slice(&mask_data);
        shape_extra.extend_from_slice(&0u32.to_be_bytes());
        shape_extra.push(5);
        shape_extra.extend_from_slice(b"Rect8");
        shape_extra.extend_from_slice(&[0, 0]);
        shape_extra.extend_from_slice(b"8BIMSoCo");
        shape_extra.extend_from_slice(&(soco.len() as u32).to_be_bytes());
        shape_extra.extend_from_slice(&soco);
        shape_rec.extend_from_slice(&(shape_extra.len() as u32).to_be_bytes());
        shape_rec.extend_from_slice(&shape_extra);

        let mut layer_info = Vec::new();
        layer_info.extend_from_slice(&2i16.to_be_bytes());
        layer_info.extend_from_slice(&base_rec);
        layer_info.extend_from_slice(&shape_rec);
        // Base channels: A=255, R=255, G=0, B=0
        for val in [255u8, 255, 0, 0] {
            layer_info.extend_from_slice(&0u16.to_be_bytes());
            layer_info.resize(layer_info.len() + px_count, val);
        }
        // Shape channel -2: 2x2 fully opaque inside mask
        layer_info.extend_from_slice(&0u16.to_be_bytes());
        layer_info.extend_from_slice(&[255, 255, 255, 255]);
        if layer_info.len() % 2 == 1 {
            layer_info.push(0);
        }

        let mut layer_mask_sec = Vec::new();
        layer_mask_sec.extend_from_slice(&(layer_info.len() as u32).to_be_bytes());
        layer_mask_sec.extend_from_slice(&layer_info);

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
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&(layer_mask_sec.len() as u32).to_be_bytes());
        out.extend_from_slice(&layer_mask_sec);

        let p = tmp.join("shape_roundtrip.psd");
        fs::write(&p, out).unwrap();

        let decode_png = |url: &str| {
            let b64 = url.strip_prefix("data:image/png;base64,").unwrap();
            image::load_from_memory(&base64::engine::general_purpose::STANDARD.decode(b64).unwrap())
                .unwrap()
                .to_rgba8()
        };

        // 1) Hide shape (only base index 1): (1,1) is red
        let hidden = render_psd_layers(&p, &[1], 1024).unwrap();
        let img_hidden = decode_png(&hidden.data_url);
        assert_eq!(img_hidden.get_pixel(1, 1).0, [255, 0, 0, 255]);

        // 2) Re-show shape (indices 0 & 1): (1,1) is green, (0,0) stays red
        let shown = render_psd_layers(&p, &[0, 1], 1024).unwrap();
        assert_eq!(shown.rendered_layer_count, 2);
        let img_shown = decode_png(&shown.data_url);
        assert_eq!(img_shown.get_pixel(1, 1).0, [0, 200, 40, 255]);
        assert_eq!(img_shown.get_pixel(0, 0).0, [255, 0, 0, 255]);

        // 3) Fallback decode_psd_visual (no merged Image Data Section) also renders the shape!
        let fallback = decode_psd_visual(&p, true).unwrap().to_rgba8();
        assert_eq!(fallback.get_pixel(1, 1).0, [0, 200, 40, 255]);
        assert_eq!(fallback.get_pixel(0, 0).0, [255, 0, 0, 255]);

        let _ = fs::remove_dir_all(&tmp);
    }
}
