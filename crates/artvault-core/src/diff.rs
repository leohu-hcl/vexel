use std::collections::HashMap;
use std::io::Cursor;
use std::path::Path;

use base64::Engine;
use image::{ImageFormat, Rgba, RgbaImage};

use crate::error::Result;
use crate::handler::ImageHandler;
use crate::lint::CompiledLintRules;
use crate::models::{
    AgentReviewRecord, ChangeType, DiffItem, DiffStats, LintRulesConfig, PixelDiffSummary,
    ReviewProgress, ReviewStateRecord, ReviewStatus, RevisionEntry,
};

#[derive(Debug, Clone)]
pub struct RawDiffPair {
    pub rel_path: String,
    pub old_path: Option<String>,
    pub change_type: ChangeType,
    pub old_entry: Option<RevisionEntry>,
    pub new_entry: Option<RevisionEntry>,
}

/// Compute net differences between two snapshot entry sets, including content-hash rename/move detection.
pub fn compute_raw_diff(
    old_entries: &[RevisionEntry],
    new_entries: &[RevisionEntry],
) -> Vec<RawDiffPair> {
    let old_map: HashMap<&str, &RevisionEntry> = old_entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();
    let new_map: HashMap<&str, &RevisionEntry> = new_entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();

    let mut pairs = Vec::new();
    let mut added_candidates: Vec<&RevisionEntry> = Vec::new();
    let mut deleted_candidates: Vec<&RevisionEntry> = Vec::new();

    for (path, new_e) in &new_map {
        match old_map.get(path) {
            Some(old_e) => {
                if old_e.sha256 != new_e.sha256 {
                    pairs.push(RawDiffPair {
                        rel_path: new_e.rel_path.clone(),
                        old_path: None,
                        change_type: ChangeType::Modified,
                        old_entry: Some((*old_e).clone()),
                        new_entry: Some((*new_e).clone()),
                    });
                }
            }
            None => added_candidates.push(*new_e),
        }
    }

    for (path, old_e) in &old_map {
        if !new_map.contains_key(path) {
            deleted_candidates.push(*old_e);
        }
    }

    // Group deleted candidates by true content hash for rename/move detection
    // (exclude synthetic `meta:...` fingerprints which do not represent file content hashes)
    let mut del_by_hash: HashMap<&str, Vec<&RevisionEntry>> = HashMap::new();
    for d in &deleted_candidates {
        if !d.sha256.starts_with("meta:") {
            del_by_hash.entry(d.sha256.as_str()).or_default().push(*d);
        }
    }

    // Sort candidates deterministically for reproducible matching
    added_candidates.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    for list in del_by_hash.values_mut() {
        list.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    }

    let mut matched_deleted_paths: HashMap<String, bool> = HashMap::new();

    for add in added_candidates {
        if !add.sha256.starts_with("meta:") {
            if let Some(dels) = del_by_hash.get_mut(add.sha256.as_str()) {
                // Find best unmatched deleted entry: prefer same file basename, then longest shared prefix
                let add_name = file_basename(&add.rel_path);
                let best_idx = dels
                    .iter()
                    .enumerate()
                    .filter(|(_, d)| !matched_deleted_paths.contains_key(&d.rel_path))
                    .max_by_key(|(_, d)| {
                        let same_name = if file_basename(&d.rel_path) == add_name { 1000 } else { 0 };
                        let shared = common_prefix_len(&d.rel_path, &add.rel_path);
                        same_name + shared
                    })
                    .map(|(i, _)| i);

                if let Some(idx) = best_idx {
                    let old_e = dels[idx];
                    matched_deleted_paths.insert(old_e.rel_path.clone(), true);
                    pairs.push(RawDiffPair {
                        rel_path: add.rel_path.clone(),
                        old_path: Some(old_e.rel_path.clone()),
                        change_type: ChangeType::Renamed,
                        old_entry: Some(old_e.clone()),
                        new_entry: Some(add.clone()),
                    });
                    continue;
                }
            }
        }

        pairs.push(RawDiffPair {
            rel_path: add.rel_path.clone(),
            old_path: None,
            change_type: ChangeType::Added,
            old_entry: None,
            new_entry: Some(add.clone()),
        });
    }

    for del in deleted_candidates {
        if !matched_deleted_paths.contains_key(&del.rel_path) {
            pairs.push(RawDiffPair {
                rel_path: del.rel_path.clone(),
                old_path: None,
                change_type: ChangeType::Deleted,
                old_entry: Some(del.clone()),
                new_entry: None,
            });
        }
    }

    pairs.sort_by(|a, b| {
        change_order(a.change_type)
            .cmp(&change_order(b.change_type))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });

    pairs
}

fn change_order(ct: ChangeType) -> u8 {
    match ct {
        ChangeType::Modified => 0,
        ChangeType::Added => 1,
        ChangeType::Renamed => 2,
        ChangeType::Deleted => 3,
    }
}

fn file_basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

fn common_prefix_len(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

pub fn content_fingerprint_for_pair(pair: &RawDiffPair) -> String {
    match pair.change_type {
        ChangeType::Deleted => {
            let old_sha = pair
                .old_entry
                .as_ref()
                .map(|e| e.sha256.as_str())
                .unwrap_or("");
            format!("deleted:{}:{}", old_sha, pair.rel_path)
        }
        _ => pair
            .new_entry
            .as_ref()
            .map(|e| e.sha256.clone())
            .unwrap_or_default(),
    }
}

pub fn enrich_diff_items(
    pairs: Vec<RawDiffPair>,
    lint_rules: &LintRulesConfig,
    review_map: &HashMap<(String, String), ReviewStateRecord>,
    last_synced_notes: &HashMap<String, String>,
    agent_reviews: &HashMap<(String, String), AgentReviewRecord>,
) -> (Vec<DiffItem>, DiffStats) {
    let mut stats = DiffStats::default();
    let mut items = Vec::with_capacity(pairs.len());
    let compiled_lint = CompiledLintRules::new(lint_rules);

    for pair in pairs {
        let fingerprint = content_fingerprint_for_pair(&pair);
        let active_entry = pair.new_entry.as_ref().or(pair.old_entry.as_ref());

        let (asset_kind, mime_type) = match active_entry {
            Some(e) => (e.asset_kind, e.mime_type.clone()),
            None => (
                crate::models::AssetKind::Generic,
                "application/octet-stream".into(),
            ),
        };

        let skip_lint = compiled_lint.is_skipped(&pair.rel_path);

        let dimension_changed = if pair.change_type == ChangeType::Modified
            && lint_rules.check_dimension_change
            && !skip_lint
        {
            match (
                pair.old_entry.as_ref().and_then(|e| e.meta.image.as_ref()),
                pair.new_entry.as_ref().and_then(|e| e.meta.image.as_ref()),
            ) {
                (Some(o), Some(n)) => o.width != n.width || o.height != n.height,
                _ => false,
            }
        } else {
            false
        };

        let lint_warnings = match &pair.new_entry {
            Some(ne) => compiled_lint.evaluate(&ne.rel_path, ne.size, ne.asset_kind, &ne.meta),
            None => Vec::new(),
        };

        let review = review_map.get(&(pair.rel_path.clone(), fingerprint.clone()));
        let review_status = review.map(|r| r.status).unwrap_or(ReviewStatus::Pending);
        let human_note = review.map(|r| r.human_note.clone()).unwrap_or_default();
        let consumer_note = review.map(|r| r.consumer_note.clone()).unwrap_or_default();
        let last_consumer_note = if consumer_note.is_empty() {
            last_synced_notes
                .get(&pair.rel_path)
                .or_else(|| pair.old_path.as_ref().and_then(|op| last_synced_notes.get(op)))
                .cloned()
        } else {
            Some(consumer_note.clone())
        };

        // Accumulate stats
        stats.total += 1;
        match pair.change_type {
            ChangeType::Added => stats.added += 1,
            ChangeType::Modified => stats.modified += 1,
            ChangeType::Deleted => stats.deleted += 1,
            ChangeType::Renamed => stats.renamed += 1,
        }
        if dimension_changed {
            stats.dimension_changed += 1;
        }
        if !lint_warnings.is_empty() {
            stats.with_lint_warnings += 1;
        }
        if pair
            .new_entry
            .as_ref()
            .map(|e| e.storage_state == crate::models::StorageState::MetadataOnly)
            .unwrap_or(false)
        {
            stats.metadata_only += 1;
        }
        stats.review_progress.total += 1;
        match review_status {
            ReviewStatus::Pending => stats.review_progress.pending += 1,
            ReviewStatus::Approved => stats.review_progress.approved += 1,
            ReviewStatus::Rejected => stats.review_progress.rejected += 1,
            ReviewStatus::Synced => stats.review_progress.synced += 1,
            ReviewStatus::Ignored => stats.review_progress.ignored += 1,
        }

        let agent_review = agent_reviews
            .get(&(pair.rel_path.clone(), fingerprint.clone()))
            .cloned();

        items.push(DiffItem {
            rel_path: pair.rel_path,
            old_path: pair.old_path,
            change_type: pair.change_type,
            content_fingerprint: fingerprint,
            old_sha256: pair.old_entry.as_ref().map(|e| e.sha256.clone()),
            new_sha256: pair.new_entry.as_ref().map(|e| e.sha256.clone()),
            old_size: pair.old_entry.as_ref().map(|e| e.size),
            new_size: pair.new_entry.as_ref().map(|e| e.size),
            old_storage_state: pair.old_entry.as_ref().map(|e| e.storage_state),
            new_storage_state: pair.new_entry.as_ref().map(|e| e.storage_state),
            asset_kind,
            mime_type,
            old_meta: pair.old_entry.as_ref().map(|e| e.meta.clone()),
            new_meta: pair.new_entry.as_ref().map(|e| e.meta.clone()),
            old_thumb_key: pair.old_entry.as_ref().and_then(|e| e.thumb_key.clone()),
            new_thumb_key: pair.new_entry.as_ref().and_then(|e| e.thumb_key.clone()),
            old_preview_key: pair.old_entry.as_ref().and_then(|e| e.preview_key.clone()),
            new_preview_key: pair.new_entry.as_ref().and_then(|e| e.preview_key.clone()),
            dimension_changed,
            lint_warnings,
            review_status,
            human_note,
            consumer_note,
            last_consumer_note,
            updated_by: review.map(|r| r.updated_by.clone()),
            updated_at: review.map(|r| r.updated_at),
            agent_review,
            annotations: Vec::new(),
        });
    }

    (items, stats)
}

pub fn compute_review_progress(
    pairs: &[RawDiffPair],
    review_map: &HashMap<(String, String), ReviewStateRecord>,
) -> ReviewProgress {
    let mut progress = ReviewProgress::default();
    for pair in pairs {
        let fp = content_fingerprint_for_pair(pair);
        let status = review_map
            .get(&(pair.rel_path.clone(), fp))
            .map(|r| r.status)
            .unwrap_or(ReviewStatus::Pending);
        progress.total += 1;
        match status {
            ReviewStatus::Pending => progress.pending += 1,
            ReviewStatus::Approved => progress.approved += 1,
            ReviewStatus::Rejected => progress.rejected += 1,
            ReviewStatus::Synced => progress.synced += 1,
            ReviewStatus::Ignored => progress.ignored += 1,
        }
    }
    progress
}

/// Compute a visual RGBA pixel difference image between two stored image blobs.
pub fn compute_pixel_diff(
    old_rel_path: &str,
    old_blob_file: &Path,
    new_rel_path: &str,
    new_blob_file: &Path,
    threshold: u8,
) -> Result<PixelDiffSummary> {
    let (old_img, _) = ImageHandler::decode_to_rgba(old_rel_path, old_blob_file)?;
    let (new_img, _) = ImageHandler::decode_to_rgba(new_rel_path, new_blob_file)?;

    let old_rgba = old_img.to_rgba8();
    let new_rgba = new_img.to_rgba8();
    let (ow, oh) = old_rgba.dimensions();
    let (nw, nh) = new_rgba.dimensions();
    let w = ow.max(nw);
    let h = oh.max(nh);

    let mut out = RgbaImage::new(w, h);
    let mut changed_pixels: u64 = 0;
    let total_pixels: u64 = (w as u64) * (h as u64);

    for y in 0..h {
        for x in 0..w {
            let in_old = x < ow && y < oh;
            let in_new = x < nw && y < nh;

            let pixel = match (in_old, in_new) {
                (true, true) => {
                    let o = old_rgba.get_pixel(x, y);
                    let n = new_rgba.get_pixel(x, y);
                    let dr = (o[0] as i16 - n[0] as i16).unsigned_abs() as u8;
                    let dg = (o[1] as i16 - n[1] as i16).unsigned_abs() as u8;
                    let db = (o[2] as i16 - n[2] as i16).unsigned_abs() as u8;
                    let da = (o[3] as i16 - n[3] as i16).unsigned_abs() as u8;
                    let max_delta = dr.max(dg).max(db).max(da);
                    if max_delta > threshold {
                        changed_pixels += 1;
                        // Bright electric magenta for clear visibility on any background
                        let intensity = (160u16 + (max_delta as u16 * 95 / 255)).min(255) as u8;
                        Rgba([255, 36, 138, intensity])
                    } else {
                        // Subtle dimmed grayscale context of unchanged pixels
                        let luma = ((n[0] as u16 * 30 + n[1] as u16 * 59 + n[2] as u16 * 11) / 100) as u8;
                        let alpha = ((n[3] as u16 * 65) / 255) as u8;
                        Rgba([luma, luma, luma, alpha])
                    }
                }
                (false, true) => {
                    // Canvas grew: newly added area
                    let n = new_rgba.get_pixel(x, y);
                    if n[3] > threshold {
                        changed_pixels += 1;
                        Rgba([34, 211, 153, 235])
                    } else {
                        changed_pixels += 1;
                        Rgba([34, 211, 153, 80])
                    }
                }
                (true, false) => {
                    // Canvas shrank: removed area
                    changed_pixels += 1;
                    Rgba([249, 115, 22, 220])
                }
                (false, false) => Rgba([0, 0, 0, 0]),
            };
            out.put_pixel(x, y, pixel);
        }
    }

    let mut png_bytes = Vec::new();
    let dyn_out = image::DynamicImage::ImageRgba8(out);
    dyn_out.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)?;
    let png_base64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    let changed_pct = if total_pixels > 0 {
        (changed_pixels as f64 / total_pixels as f64) * 100.0
    } else {
        0.0
    };

    Ok(PixelDiffSummary {
        width: w,
        height: h,
        old_width: ow,
        old_height: oh,
        changed_pixels,
        total_pixels,
        changed_pct,
        png_base64,
    })
}
