use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use chrono::Utc;
use image::{DynamicImage, GenericImageView, Rgb, RgbImage};
use oar_ocr::domain::tasks::{TextDetectionConfig, TextRecognitionConfig};
use oar_ocr::oarocr::{OAROCR, OAROCRBuilder};
use oar_ocr::processors::LimitType;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use vexel_kernel::{KernelError, KernelResult};
use vexel_plugin_media::decode_visual_image_with_ext;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum OcrModelVariant {
    #[default]
    Mobile,
    Server,
}

impl OcrModelVariant {
    pub fn as_str(self) -> &'static str {
        match self {
            OcrModelVariant::Mobile => "mobile",
            OcrModelVariant::Server => "server",
        }
    }

    pub fn engine_key(self) -> &'static str {
        match self {
            OcrModelVariant::Mobile => "pp-ocrv5-mobile",
            OcrModelVariant::Server => "pp-ocrv5-server",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrConfig {
    #[serde(default)]
    pub variant: OcrModelVariant,
    #[serde(default)]
    pub models_dir: String,
    #[serde(default = "default_min_confidence")]
    pub min_confidence: f32,
    #[serde(default = "default_true")]
    pub enable_tiling: bool,
    #[serde(default = "default_tile_trigger_px")]
    pub tile_trigger_px: u32,
    #[serde(default = "default_tile_size_px")]
    pub tile_size_px: u32,
    #[serde(default = "default_tile_overlap_px")]
    pub tile_overlap_px: u32,
}

fn default_min_confidence() -> f32 {
    0.45
}
fn default_true() -> bool {
    true
}
fn default_tile_trigger_px() -> u32 {
    1600
}
fn default_tile_size_px() -> u32 {
    1280
}
fn default_tile_overlap_px() -> u32 {
    200
}

impl Default for OcrConfig {
    fn default() -> Self {
        Self {
            variant: OcrModelVariant::Mobile,
            models_dir: String::new(),
            min_confidence: default_min_confidence(),
            enable_tiling: default_true(),
            tile_trigger_px: default_tile_trigger_px(),
            tile_size_px: default_tile_size_px(),
            tile_overlap_px: default_tile_overlap_px(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrModelFileStatus {
    pub name: String,
    pub role: String,
    pub path: String,
    pub exists: bool,
    pub size_bytes: u64,
    pub expected_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrStatus {
    pub variant: OcrModelVariant,
    pub engine_key: String,
    pub models_dir: String,
    pub ready: bool,
    pub files: Vec<OcrModelFileStatus>,
    pub missing_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrTextLine {
    pub text: String,
    pub confidence: f32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub px_box: [u32; 4],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrImageResult {
    pub sha256: String,
    pub engine_key: String,
    pub image_width: u32,
    pub image_height: u32,
    pub tiled: bool,
    pub lines: Vec<OcrTextLine>,
    pub duration_ms: u64,
    pub created_at: i64,
}

struct ModelFileSpec {
    role: &'static str,
    filename: &'static str,
    expected_bytes: u64,
    min_valid_bytes: u64,
    urls: &'static [&'static str],
}

const DICT_SPEC: ModelFileSpec = ModelFileSpec {
    role: "dict",
    filename: "ppocrv5_dict.txt",
    expected_bytes: 74_012,
    min_valid_bytes: 20_000,
    urls: &[
        "https://github.com/GreatV/oar-ocr/releases/download/v0.3.0/ppocrv5_dict.txt",
        "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/dict/ppocrv5_dict.txt",
    ],
};

const MOBILE_SPECS: [ModelFileSpec; 3] = [
    ModelFileSpec {
        role: "det",
        filename: "pp-ocrv5_mobile_det.onnx",
        expected_bytes: 4_826_518,
        min_valid_bytes: 1_000_000,
        urls: &[
            "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx",
            "https://github.com/GreatV/oar-ocr/releases/download/v0.3.0/pp-ocrv5_mobile_det.onnx",
        ],
    },
    ModelFileSpec {
        role: "rec",
        filename: "pp-ocrv5_mobile_rec.onnx",
        expected_bytes: 16_562_373,
        min_valid_bytes: 5_000_000,
        urls: &[
            "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile.onnx",
            "https://github.com/GreatV/oar-ocr/releases/download/v0.3.0/pp-ocrv5_mobile_rec.onnx",
        ],
    },
    DICT_SPEC,
];

const SERVER_SPECS: [ModelFileSpec; 3] = [
    ModelFileSpec {
        role: "det",
        filename: "pp-ocrv5_server_det.onnx",
        expected_bytes: 88_116_836,
        min_valid_bytes: 20_000_000,
        urls: &[
            "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_server.onnx",
            "https://github.com/GreatV/oar-ocr/releases/download/v0.3.0/pp-ocrv5_server_det.onnx",
        ],
    },
    ModelFileSpec {
        role: "rec",
        filename: "pp-ocrv5_server_rec.onnx",
        expected_bytes: 84_502_992,
        min_valid_bytes: 20_000_000,
        urls: &[
            "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_server.onnx",
            "https://github.com/GreatV/oar-ocr/releases/download/v0.3.0/pp-ocrv5_server_rec.onnx",
        ],
    },
    DICT_SPEC,
];

fn specs_for_variant(variant: OcrModelVariant) -> &'static [ModelFileSpec; 3] {
    match variant {
        OcrModelVariant::Mobile => &MOBILE_SPECS,
        OcrModelVariant::Server => &SERVER_SPECS,
    }
}

pub fn resolve_models_dir(data_dir: &Path, cfg: &OcrConfig) -> PathBuf {
    let custom = cfg.models_dir.trim();
    if !custom.is_empty() {
        return PathBuf::from(custom);
    }
    data_dir.join("models").join("pp-ocrv5")
}

pub fn inspect_ocr_status(data_dir: &Path, cfg: &OcrConfig) -> KernelResult<OcrStatus> {
    let dir = resolve_models_dir(data_dir, cfg);
    let specs = specs_for_variant(cfg.variant);
    let mut files = Vec::with_capacity(specs.len());
    let mut missing = Vec::new();

    for spec in specs {
        let p = dir.join(spec.filename);
        let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        let ok = p.is_file() && size >= spec.min_valid_bytes;
        if !ok {
            missing.push(spec.filename.to_string());
        }
        files.push(OcrModelFileStatus {
            name: spec.filename.to_string(),
            role: spec.role.to_string(),
            path: p.to_string_lossy().to_string(),
            exists: ok,
            size_bytes: size,
            expected_bytes: spec.expected_bytes,
        });
    }

    Ok(OcrStatus {
        variant: cfg.variant,
        engine_key: cfg.variant.engine_key().to_string(),
        models_dir: dir.to_string_lossy().to_string(),
        ready: missing.is_empty(),
        files,
        missing_files: missing,
    })
}

fn download_file_with_curl(url: &str, dest_part: &Path) -> KernelResult<()> {
    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "--location",
        "--fail",
        "--silent",
        "--show-error",
        "--connect-timeout",
        "15",
        "--max-time",
        "300",
        "--retry",
        "2",
        "--retry-delay",
        "2",
        "-o",
    ])
    .arg(dest_part)
    .arg(url)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().map_err(|e| {
        KernelError::Internal(format!("无法启动系统 {curl_bin} 下载 OCR 模型: {e}"))
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(KernelError::Internal(format!(
            "下载 {url} 失败: {}",
            stderr.trim()
        )));
    }
    Ok(())
}

pub fn download_ocr_models(
    data_dir: &Path,
    cfg: &OcrConfig,
    force: bool,
) -> KernelResult<OcrStatus> {
    let dir = resolve_models_dir(data_dir, cfg);
    fs::create_dir_all(&dir)?;

    let specs = specs_for_variant(cfg.variant);
    let mut downloaded_any = false;

    for spec in specs {
        let target = dir.join(spec.filename);
        let cur_size = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        if !force && target.is_file() && cur_size >= spec.min_valid_bytes {
            continue;
        }

        let part = dir.join(format!("{}.part", spec.filename));
        let mut last_err: Option<String> = None;
        let mut ok = false;

        for url in spec.urls {
            let _ = fs::remove_file(&part);
            match download_file_with_curl(url, &part) {
                Ok(()) => {
                    let sz = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
                    if sz >= spec.min_valid_bytes {
                        if target.exists() {
                            let _ = fs::remove_file(&target);
                        }
                        fs::rename(&part, &target)?;
                        downloaded_any = true;
                        ok = true;
                        break;
                    } else {
                        last_err = Some(format!(
                            "下载文件体积异常 ({sz} B < 最小预期 {} B): {url}",
                            spec.min_valid_bytes
                        ));
                    }
                }
                Err(e) => {
                    last_err = Some(e.to_string());
                }
            }
        }

        let _ = fs::remove_file(&part);
        if !ok {
            return Err(KernelError::Internal(format!(
                "PP-OCRv5 模型文件 `{}` 下载失败（已尝试全部镜像源）：{}",
                spec.filename,
                last_err.unwrap_or_else(|| "未知网络错误".into())
            )));
        }
    }

    if downloaded_any {
        invalidate_cached_engine();
    }

    inspect_ocr_status(data_dir, cfg)
}

// ---------------------------------------------------------------------------
// Process-wide Cached ONNX Engine
// ---------------------------------------------------------------------------

struct CachedOcrEngine {
    key: (PathBuf, PathBuf, PathBuf),
    engine: OAROCR,
}

static OCR_ENGINE_CACHE: OnceLock<Mutex<Option<CachedOcrEngine>>> = OnceLock::new();

fn invalidate_cached_engine() {
    if let Some(lock) = OCR_ENGINE_CACHE.get() {
        if let Ok(mut guard) = lock.lock() {
            *guard = None;
        }
    }
}

fn with_ocr_engine<T, F>(data_dir: &Path, cfg: &OcrConfig, f: F) -> KernelResult<T>
where
    F: FnOnce(&OAROCR) -> KernelResult<T>,
{
    let dir = resolve_models_dir(data_dir, cfg);
    let specs = specs_for_variant(cfg.variant);
    let det_path = dir.join(specs[0].filename);
    let rec_path = dir.join(specs[1].filename);
    let dict_path = dir.join(specs[2].filename);

    for (spec, path) in specs.iter().zip([&det_path, &rec_path, &dict_path]) {
        let sz = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if !path.is_file() || sz < spec.min_valid_bytes {
            return Err(KernelError::AssetNotFound(format!(
                "PP-OCRv5 ({}) 模型缺失：{}。请先在画布 OCR 工具栏点击「下载离线模型」",
                cfg.variant.as_str(),
                spec.filename
            )));
        }
    }

    let key = (det_path.clone(), rec_path.clone(), dict_path.clone());
    let cell = OCR_ENGINE_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cell
        .lock()
        .map_err(|e| KernelError::Internal(format!("OCR 引擎锁异常: {e}")))?;

    let needs_reload = match guard.as_ref() {
        Some(cached) => cached.key != key,
        None => true,
    };

    if needs_reload {
        let det_cfg = TextDetectionConfig {
            score_threshold: 0.25,
            box_threshold: 0.50,
            unclip_ratio: 1.6,
            max_candidates: 1500,
            limit_side_len: Some(1280),
            limit_type: Some(LimitType::Max),
            max_side_len: Some(4096),
        };
        let rec_cfg = TextRecognitionConfig {
            score_threshold: 0.0,
        };

        let built = OAROCRBuilder::new(&det_path, &rec_path, &dict_path)
            .text_detection_config(det_cfg)
            .text_recognition_config(rec_cfg)
            .image_batch_size(4)
            .region_batch_size(32)
            .build()
            .map_err(|e| KernelError::Internal(format!("初始化 PP-OCRv5 ONNX 推理引擎失败: {e}")))?;

        *guard = Some(CachedOcrEngine { key, engine: built });
    }

    let engine = &guard.as_ref().unwrap().engine;
    f(engine)
}

// ---------------------------------------------------------------------------
// Image Preparation, Sliding-Window Tiling & NMS Deduplication
// ---------------------------------------------------------------------------

pub fn prepare_rgb_for_ocr(img: &DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }

    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut has_transparent = false;
    let mut lum_sum: u64 = 0;
    let mut opaque_count: u64 = 0;

    let step = ((w as u64 * h as u64) / 50_000).max(1) as usize;
    for px in rgba.pixels().step_by(step) {
        if px[3] < 245 {
            has_transparent = true;
        }
        if px[3] >= 128 {
            let lum = (px[0] as u64 * 299 + px[1] as u64 * 587 + px[2] as u64 * 114) / 1000;
            lum_sum += lum;
            opaque_count += 1;
        }
    }

    if !has_transparent {
        return img.to_rgb8();
    }

    let avg_lum = if opaque_count > 0 {
        lum_sum / opaque_count
    } else {
        0
    };
    let bg: [u8; 3] = if avg_lum >= 140 {
        [28, 28, 32]
    } else {
        [248, 248, 248]
    };

    let mut out = RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3] as u32;
        if a == 255 {
            out.put_pixel(x, y, Rgb([px[0], px[1], px[2]]));
        } else if a == 0 {
            out.put_pixel(x, y, Rgb(bg));
        } else {
            let inv = 255 - a;
            let r = ((px[0] as u32 * a + bg[0] as u32 * inv) / 255) as u8;
            let g = ((px[1] as u32 * a + bg[1] as u32 * inv) / 255) as u8;
            let b = ((px[2] as u32 * a + bg[2] as u32 * inv) / 255) as u8;
            out.put_pixel(x, y, Rgb([r, g, b]));
        }
    }
    out
}

#[derive(Debug, Clone)]
struct CandidateDetection {
    text: String,
    confidence: f32,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    touches_tile_border: bool,
    is_global: bool,
}

impl CandidateDetection {
    fn area(&self) -> f32 {
        (self.x2 - self.x1).max(0.0) * (self.y2 - self.y1).max(0.0)
    }

    fn rank_score(&self) -> f32 {
        let border_factor = if self.touches_tile_border { 0.78 } else { 1.0 };
        let global_factor = if self.is_global { 0.94 } else { 1.0 };
        let len_bonus = 1.0 + (self.text.chars().count().min(24) as f32) * 0.012;
        self.confidence * border_factor * global_factor * len_bonus
    }
}

fn compute_tile_starts(total: u32, tile_size: u32, overlap: u32) -> Vec<u32> {
    if total <= tile_size {
        return vec![0];
    }
    let stride = tile_size.saturating_sub(overlap).max(256);
    let mut starts = Vec::new();
    let mut pos = 0u32;
    loop {
        if pos + tile_size >= total {
            let last = total.saturating_sub(tile_size);
            if starts.last().copied() != Some(last) {
                starts.push(last);
            }
            break;
        }
        starts.push(pos);
        pos = pos.saturating_add(stride);
    }
    starts
}

fn boxes_overlap_duplicate(a: &CandidateDetection, b: &CandidateDetection) -> bool {
    let ix1 = a.x1.max(b.x1);
    let iy1 = a.y1.max(b.y1);
    let ix2 = a.x2.min(b.x2);
    let iy2 = a.y2.min(b.y2);
    let iw = (ix2 - ix1).max(0.0);
    let ih = (iy2 - iy1).max(0.0);
    let inter = iw * ih;
    if inter <= 0.0 {
        return false;
    }
    let area_a = a.area().max(1.0);
    let area_b = b.area().max(1.0);
    let union = (area_a + area_b - inter).max(1.0);
    let iou = inter / union;
    let iomin = inter / area_a.min(area_b);

    if iou >= 0.42 {
        return true;
    }

    if iomin >= 0.65 {
        let a_norm: String = a.text.chars().filter(|c| !c.is_whitespace()).collect();
        let b_norm: String = b.text.chars().filter(|c| !c.is_whitespace()).collect();
        if a_norm == b_norm || a_norm.contains(&b_norm) || b_norm.contains(&a_norm) {
            return true;
        }
        let min_h = (a.y2 - a.y1).min(b.y2 - b.y1).max(1.0);
        let min_w = (a.x2 - a.x1).min(b.x2 - b.x1).max(1.0);
        if (ih / min_h) >= 0.72 && (iw / min_w) >= 0.72 {
            return true;
        }
    }
    false
}

fn deduplicate_and_sort(
    mut candidates: Vec<CandidateDetection>,
    img_w: u32,
    img_h: u32,
    min_confidence: f32,
) -> Vec<OcrTextLine> {
    candidates.retain(|c| !c.text.trim().is_empty() && c.confidence >= min_confidence);
    candidates.sort_by(|a, b| {
        b.rank_score()
            .partial_cmp(&a.rank_score())
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut kept: Vec<CandidateDetection> = Vec::with_capacity(candidates.len());
    for cand in candidates {
        if kept.iter().any(|k| boxes_overlap_duplicate(k, &cand)) {
            continue;
        }
        kept.push(cand);
    }

    kept.sort_by(|a, b| {
        let ay = (a.y1 + a.y2) * 0.5;
        let by = (b.y1 + b.y2) * 0.5;
        ay.partial_cmp(&by)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.x1.partial_cmp(&b.x1).unwrap_or(std::cmp::Ordering::Equal))
    });

    let mut rows: Vec<Vec<CandidateDetection>> = Vec::new();
    for item in kept {
        let item_yc = (item.y1 + item.y2) * 0.5;
        let item_h = (item.y2 - item.y1).max(4.0);
        let same_row = rows.last().is_some_and(|last_row| {
            let row_yc: f32 =
                last_row.iter().map(|r| (r.y1 + r.y2) * 0.5).sum::<f32>() / last_row.len() as f32;
            let row_h: f32 = last_row
                .iter()
                .map(|r| (r.y2 - r.y1).max(4.0))
                .sum::<f32>()
                / last_row.len() as f32;
            (item_yc - row_yc).abs() <= item_h.min(row_h) * 0.55
        });
        if same_row {
            rows.last_mut().unwrap().push(item);
        } else {
            rows.push(vec![item]);
        }
    }

    let fw = img_w.max(1) as f32;
    let fh = img_h.max(1) as f32;
    let mut lines = Vec::new();
    for mut row in rows {
        row.sort_by(|a, b| a.x1.partial_cmp(&b.x1).unwrap_or(std::cmp::Ordering::Equal));
        for c in row {
            let x1 = c.x1.clamp(0.0, fw);
            let y1 = c.y1.clamp(0.0, fh);
            let x2 = c.x2.clamp(x1, fw);
            let y2 = c.y2.clamp(y1, fh);
            lines.push(OcrTextLine {
                text: c.text.trim().to_string(),
                confidence: (c.confidence * 1000.0).round() / 1000.0,
                x: ((x1 / fw) * 10000.0).round() / 10000.0,
                y: ((y1 / fh) * 10000.0).round() / 10000.0,
                w: (((x2 - x1) / fw) * 10000.0).round() / 10000.0,
                h: (((y2 - y1) / fh) * 10000.0).round() / 10000.0,
                px_box: [
                    x1.floor() as u32,
                    y1.floor() as u32,
                    x2.ceil().min(fw) as u32,
                    y2.ceil().min(fh) as u32,
                ],
            });
        }
    }
    lines
}

fn hash_file_sha256(path: &Path) -> KernelResult<String> {
    let mut f = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn recognize_dynamic_image(
    data_dir: &Path,
    img: &DynamicImage,
    sha256: &str,
    cfg: &OcrConfig,
) -> KernelResult<OcrImageResult> {
    let start = Instant::now();
    let rgb = prepare_rgb_for_ocr(img);
    let (img_w, img_h) = rgb.dimensions();
    let max_dim = img_w.max(img_h);
    let min_conf = cfg.min_confidence.clamp(0.0, 1.0);
    let should_tile = cfg.enable_tiling && max_dim > cfg.tile_trigger_px.max(640);

    let candidates = with_ocr_engine(data_dir, cfg, |ocr| {
        let mut all_candidates: Vec<CandidateDetection> = Vec::new();

        if !should_tile {
            let results = ocr
                .predict(vec![rgb])
                .map_err(|e| KernelError::Internal(format!("PP-OCRv5 推理失败: {e}")))?;
            if let Some(page) = results.into_iter().next() {
                for region in page.text_regions {
                    if let (Some(text), Some(conf)) = (region.text, region.confidence) {
                        let bb = &region.bounding_box;
                        all_candidates.push(CandidateDetection {
                            text: text.to_string(),
                            confidence: conf,
                            x1: bb.x_min(),
                            y1: bb.y_min(),
                            x2: bb.x_max(),
                            y2: bb.y_max(),
                            touches_tile_border: false,
                            is_global: false,
                        });
                    }
                }
            }
        } else {
            let tile_size = cfg.tile_size_px.clamp(640, 2048);
            let overlap = cfg.tile_overlap_px.clamp(64, tile_size / 3);
            let xs = compute_tile_starts(img_w, tile_size, overlap);
            let ys = compute_tile_starts(img_h, tile_size, overlap);

            let global_scale = 1536.0 / max_dim as f32;
            let gw = ((img_w as f32 * global_scale).round() as u32).max(1);
            let gh = ((img_h as f32 * global_scale).round() as u32).max(1);
            let global_rgb = image::imageops::resize(
                &rgb,
                gw,
                gh,
                image::imageops::FilterType::Triangle,
            );
            if let Ok(global_res) = ocr.predict(vec![global_rgb]) {
                if let Some(page) = global_res.into_iter().next() {
                    let inv_sx = img_w as f32 / gw as f32;
                    let inv_sy = img_h as f32 / gh as f32;
                    for region in page.text_regions {
                        if let (Some(text), Some(conf)) = (region.text, region.confidence) {
                            let bb = &region.bounding_box;
                            all_candidates.push(CandidateDetection {
                                text: text.to_string(),
                                confidence: conf,
                                x1: bb.x_min() * inv_sx,
                                y1: bb.y_min() * inv_sy,
                                x2: bb.x_max() * inv_sx,
                                y2: bb.y_max() * inv_sy,
                                touches_tile_border: false,
                                is_global: true,
                            });
                        }
                    }
                }
            }

            let mut tile_metas: Vec<(u32, u32, u32, u32)> = Vec::new();
            for &y0 in &ys {
                let th = tile_size.min(img_h.saturating_sub(y0));
                for &x0 in &xs {
                    let tw = tile_size.min(img_w.saturating_sub(x0));
                    tile_metas.push((x0, y0, tw, th));
                }
            }

            for chunk in tile_metas.chunks(4) {
                let batch_imgs: Vec<RgbImage> = chunk
                    .iter()
                    .map(|&(x0, y0, tw, th)| rgb.view(x0, y0, tw, th).to_image())
                    .collect();

                let batch_res = ocr
                    .predict(batch_imgs)
                    .map_err(|e| KernelError::Internal(format!("PP-OCRv5 切片推理失败: {e}")))?;

                for ((x0, y0, tw, th), page) in chunk.iter().copied().zip(batch_res.into_iter()) {
                    let margin = 8.0;
                    for region in page.text_regions {
                        if let (Some(text), Some(conf)) = (region.text, region.confidence) {
                            let bb = &region.bounding_box;
                            let lx1 = bb.x_min();
                            let ly1 = bb.y_min();
                            let lx2 = bb.x_max();
                            let ly2 = bb.y_max();

                            let touches = (x0 > 0 && lx1 <= margin)
                                || (y0 > 0 && ly1 <= margin)
                                || ((x0 + tw) < img_w && lx2 >= (tw as f32 - margin))
                                || ((y0 + th) < img_h && ly2 >= (th as f32 - margin));

                            all_candidates.push(CandidateDetection {
                                text: text.to_string(),
                                confidence: conf,
                                x1: lx1 + x0 as f32,
                                y1: ly1 + y0 as f32,
                                x2: lx2 + x0 as f32,
                                y2: ly2 + y0 as f32,
                                touches_tile_border: touches,
                                is_global: false,
                            });
                        }
                    }
                }
            }
        }

        Ok(all_candidates)
    })?;

    let lines = deduplicate_and_sort(candidates, img_w, img_h, min_conf);
    Ok(OcrImageResult {
        sha256: sha256.to_string(),
        engine_key: cfg.variant.engine_key().to_string(),
        image_width: img_w,
        image_height: img_h,
        tiled: should_tile,
        lines,
        duration_ms: start.elapsed().as_millis() as u64,
        created_at: Utc::now().timestamp_millis(),
    })
}

/// Runs PP-OCRv5 directly on any supported visual asset (PNG/JPG/WebP/SVG/PSD/TGA/EXR).
pub fn recognize_image_file(
    data_dir: &Path,
    file_path: &Path,
    cfg: &OcrConfig,
) -> KernelResult<OcrImageResult> {
    recognize_image_file_with_ext(data_dir, file_path, "", cfg)
}

/// Extension-aware OCR entry point supporting extensionless CAS snapshot blobs.
pub fn recognize_image_file_with_ext(
    data_dir: &Path,
    file_path: &Path,
    ext_hint: &str,
    cfg: &OcrConfig,
) -> KernelResult<OcrImageResult> {
    if !file_path.is_file() {
        return Err(KernelError::AssetNotFound(format!(
            "待识别图片文件不存在: {}",
            file_path.display()
        )));
    }
    let sha256 = hash_file_sha256(file_path)?;
    let img = decode_visual_image_with_ext(file_path, ext_hint, 2560)?;
    recognize_dynamic_image(data_dir, &img, &sha256, cfg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    #[test]
    fn tile_starts_cover_full_span_with_overlap() {
        let starts = compute_tile_starts(2400, 1280, 200);
        assert_eq!(starts.first().copied(), Some(0));
        assert_eq!(starts.last().copied(), Some(2400 - 1280));
        assert!(starts.len() >= 2);
        for pair in starts.windows(2) {
            assert!(pair[1] < pair[0] + 1280);
        }
    }

    #[test]
    fn nms_prefers_interior_and_sorts_in_reading_order() {
        let cands = vec![
            CandidateDetection {
                text: "确认按钮".into(),
                confidence: 0.90,
                x1: 100.0,
                y1: 200.0,
                x2: 220.0,
                y2: 230.0,
                touches_tile_border: true,
                is_global: false,
            },
            CandidateDetection {
                text: "确认按钮 24px".into(),
                confidence: 0.95,
                x1: 98.0,
                y1: 199.0,
                x2: 260.0,
                y2: 231.0,
                touches_tile_border: false,
                is_global: false,
            },
            CandidateDetection {
                text: "标题 #FFFFFF".into(),
                confidence: 0.98,
                x1: 50.0,
                y1: 20.0,
                x2: 300.0,
                y2: 60.0,
                touches_tile_border: false,
                is_global: false,
            },
        ];

        let out = deduplicate_and_sort(cands, 1000, 1000, 0.45);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].text, "标题 #FFFFFF");
        assert_eq!(out[1].text, "确认按钮 24px");
        assert_eq!(out[0].px_box, [50, 20, 300, 60]);
    }

    #[test]
    fn transparent_white_text_gets_dark_backdrop_and_status_reports_missing() {
        let mut rgba = RgbaImage::from_pixel(16, 16, Rgba([0, 0, 0, 0]));
        rgba.put_pixel(4, 4, Rgba([250, 250, 250, 255]));
        let rgb = prepare_rgb_for_ocr(&DynamicImage::ImageRgba8(rgba));
        assert_eq!(*rgb.get_pixel(0, 0), Rgb([28, 28, 32]));
        assert_eq!(*rgb.get_pixel(4, 4), Rgb([250, 250, 250]));

        let tmp = std::env::temp_dir().join("vexel_ocr_status_test");
        let _ = fs::remove_dir_all(&tmp);
        let status = inspect_ocr_status(&tmp, &OcrConfig::default()).unwrap();
        assert!(!status.ready);
        assert_eq!(status.missing_files.len(), 3);
        assert_eq!(status.engine_key, "pp-ocrv5-mobile");
    }
}
