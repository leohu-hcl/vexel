use std::path::Path;

use image::{DynamicImage, Rgba, RgbaImage};
use serde::Serialize;

use vexel_kernel::{AssetRef, KernelResult};
pub use vexel_media_core::{
    classify_asset, composite_psd_layers_image, decode_psd_thumb, decode_psd_visual,
    decode_visual_image, decode_visual_image_for_thumb_with_ext, decode_visual_image_with_ext,
    extension_lower, inspect_psd_details, probe_dimensions_fast, rasterize_svg, render_psd_layers,
    MediaCache, PsdInspectResult, PsdLayerInfo, PsdRenderLayersResult,
};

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
    use image::GenericImageView;
    use std::fs;
    use vexel_kernel::AssetLocator;

    #[test]
    fn pixel_diff_works_end_to_end() {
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

        let _ = fs::remove_dir_all(&tmp);
    }
}
