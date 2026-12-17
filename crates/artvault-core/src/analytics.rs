use std::collections::{HashMap, HashSet};

use image::imageops::FilterType;

use crate::error::Result;
use crate::handler::{compute_dominant_colors, compute_image_dhash, ImageHandler};
use crate::lint::{CompiledLintRules, PathIgnoreMatcher};
use crate::models::{
    AssetKind, DirectoryBudgetItem, DuplicateAssetItem, ExactDuplicateGroup, GovernanceReport,
    RevisionTrendPoint, SimilarAssetGroup, StorageState, VisualFeatureBackfillResult,
};
use crate::storage::{blob_path, thumb_path};
use crate::VaultEngine;

#[derive(Debug, Clone, Copy)]
pub struct SimilarityOptions {
    /// Minimum visual similarity percentage (70..=99) computed from 48×48 premultiplied RGBA
    /// global + 8×8 local-patch RMSE. Default: 92.
    pub min_similarity_pct: u8,
    /// Only group images from different parent directories (filters out same-folder button/card sets).
    pub cross_dir_only: bool,
    /// Exclude assets matching the project's `lint_rules.skip_lint_globs` (mockups/annotations).
    pub exclude_skip_lint: bool,
}

impl Default for SimilarityOptions {
    fn default() -> Self {
        Self {
            min_similarity_pct: 92,
            cross_dir_only: false,
            exclude_skip_lint: true,
        }
    }
}

impl SimilarityOptions {
    pub fn from_legacy_distance(max_distance: u32) -> Self {
        // Map legacy dHash distance (0..=24) smoothly onto the 75..=98% RGBA similarity scale
        let pct = match max_distance {
            0..=2 => 97,
            3..=4 => 95,
            5..=8 => 92,
            9..=12 => 86,
            13..=16 => 80,
            _ => 75,
        };
        Self {
            min_similarity_pct: pct,
            cross_dir_only: false,
            exclude_skip_lint: true,
        }
    }
}

pub fn hamming_distance_hex(a: &str, b: &str) -> Option<u32> {
    if a.len() != 16 || b.len() != 16 {
        return None;
    }
    let va = u64::from_str_radix(a, 16).ok()?;
    let vb = u64::from_str_radix(b, 16).ok()?;
    Some((va ^ vb).count_ones())
}

pub fn estimate_vram_bytes(width: u32, height: u32) -> (u64, u64, u64) {
    let w = width as u64;
    let h = height as u64;
    let rgba32 = w * h * 4;
    let astc_4x4 = ((w + 3) / 4) * ((h + 3) / 4) * 16;
    let astc_6x6 = ((w + 5) / 6) * ((h + 5) / 6) * 16;
    (rgba32, astc_4x4, astc_6x6)
}

fn dir_bucket(rel_path: &str) -> String {
    let parts: Vec<&str> = rel_path.split('/').collect();
    if parts.len() <= 1 {
        "(根目录)".to_string()
    } else if parts.len() == 2 {
        parts[0].to_string()
    } else {
        format!("{}/{}", parts[0], parts[1])
    }
}

fn parent_dir(rel_path: &str) -> &str {
    match rel_path.rfind('/') {
        Some(idx) => &rel_path[..idx],
        None => "",
    }
}

/// Downsample a cached thumbnail (or original blob) to a 48×48 premultiplied RGBA buffer
/// for high-precision color + alpha + local-patch similarity verification.
fn load_rgba48_feature(vault_root: &std::path::Path, sha256: &str) -> Option<Vec<[f32; 4]>> {
    let tpath = thumb_path(vault_root, sha256);
    let src = if tpath.is_file() {
        tpath
    } else {
        let bpath = blob_path(vault_root, sha256);
        if !bpath.is_file() {
            return None;
        }
        bpath
    };
    let img = image::ImageReader::open(&src)
        .ok()?
        .with_guessed_format()
        .ok()?
        .decode()
        .ok()?;
    let small = img.resize_exact(48, 48, FilterType::Triangle).to_rgba8();
    let mut out = Vec::with_capacity(48 * 48);
    for px in small.pixels() {
        let a = px.0[3] as f32 / 255.0;
        out.push([
            (px.0[0] as f32 / 255.0) * a,
            (px.0[1] as f32 / 255.0) * a,
            (px.0[2] as f32 / 255.0) * a,
            a,
        ]);
    }
    Some(out)
}

/// Compute visual similarity percentage (`0..=100`) between two 48×48 premultiplied RGBA buffers,
/// combining global RMSE (40%) and worst 8×8 local-patch RMSE (60%) so localized icon swaps
/// (e.g. identical button base with a different center icon) are decisively separated from true duplicates.
fn compute_rgba48_similarity_pct(a: &[[f32; 4]], b: &[[f32; 4]]) -> u8 {
    if a.len() != 2304 || b.len() != 2304 {
        return 0;
    }
    let mut sq_sum = 0.0f32;
    let mut patch_sq = [0.0f32; 36]; // 6×6 grid of 8×8 blocks
    for idx in 0..2304usize {
        let p = a[idx];
        let q = b[idx];
        let dr = p[0] - q[0];
        let dg = p[1] - q[1];
        let db = p[2] - q[2];
        let da = p[3] - q[3];
        let d = (dr * dr + dg * dg + db * db + da * da) * 0.25;
        sq_sum += d;
        let py = (idx / 48) / 8;
        let px = (idx % 48) / 8;
        patch_sq[py * 6 + px] += d;
    }
    let global_rmse = (sq_sum / 2304.0).sqrt();
    let max_patch_sq = patch_sq.into_iter().fold(0.0f32, f32::max);
    let max_patch_rmse = (max_patch_sq / 64.0).sqrt();
    let combined_err = 0.40 * global_rmse + 0.60 * max_patch_rmse;
    ((1.0 - combined_err).clamp(0.0, 1.0) * 100.0).round() as u8
}

pub fn analyze_governance(
    engine: &VaultEngine,
    project_id: &str,
    revision_selector: &str,
    similarity_max_distance: u32,
) -> Result<GovernanceReport> {
    analyze_governance_with_options(
        engine,
        project_id,
        revision_selector,
        SimilarityOptions::from_legacy_distance(similarity_max_distance),
    )
}

pub fn analyze_governance_with_options(
    engine: &VaultEngine,
    project_id: &str,
    revision_selector: &str,
    sim_opts: SimilarityOptions,
) -> Result<GovernanceReport> {
    let project = engine.get_project(project_id)?;
    let compiled_lint = CompiledLintRules::new(&project.config.lint_rules);
    let rev = engine.resolve_revision(&project.id, revision_selector)?;
    let entries = engine.get_revision_entries(&project.id, &rev.id)?;
    let all_revs = engine.list_revisions(&project.id)?;

    // Compare against baseline (if different from rev) or immediate previous revision
    let compare_rev = project
        .baseline_revision_id
        .as_deref()
        .filter(|bid| *bid != rev.id)
        .and_then(|bid| all_revs.iter().find(|r| r.id == bid).cloned())
        .or_else(|| all_revs.iter().find(|r| r.seq_no < rev.seq_no).cloned());

    let mut prev_dir_bytes: HashMap<String, u64> = HashMap::new();
    if let Some(ref prev) = compare_rev {
        if let Ok(prev_entries) = engine.get_revision_entries(&project.id, &prev.id) {
            for pe in prev_entries {
                *prev_dir_bytes.entry(dir_bucket(&pe.rel_path)).or_insert(0) += pe.size;
            }
        }
    }

    let mut total_images = 0usize;
    let mut indexed_visual_images = 0usize;
    let mut unindexed_visual_images = 0usize;
    let mut total_disk_bytes = 0u64;
    let mut total_vram_rgba32 = 0u64;
    let mut total_vram_astc_4x4 = 0u64;
    let mut total_vram_astc_6x6 = 0u64;

    let mut by_sha: HashMap<String, Vec<DuplicateAssetItem>> = HashMap::new();
    let mut by_dir: HashMap<String, DirectoryBudgetItem> = HashMap::new();

    // Unique SHA image candidates for dHash similarity radar
    let mut seen_dhash_sha: HashSet<String> = HashSet::new();
    let mut dhash_nodes: Vec<(u64, String, DuplicateAssetItem)> = Vec::new();

    for e in &entries {
        total_disk_bytes += e.size;
        let bucket = dir_bucket(&e.rel_path);
        let dir_rec = by_dir.entry(bucket.clone()).or_insert_with(|| DirectoryBudgetItem {
            dir_path: bucket,
            file_count: 0,
            image_count: 0,
            disk_bytes: 0,
            delta_disk_bytes: 0,
            vram_rgba32_bytes: 0,
            vram_astc_4x4_bytes: 0,
            vram_astc_6x6_bytes: 0,
        });
        dir_rec.file_count += 1;
        dir_rec.disk_bytes += e.size;

        let (img_w, img_h) = if let Some(ref im) = e.meta.image {
            (Some(im.width), Some(im.height))
        } else if let Some(ref pm) = e.meta.psd {
            (Some(pm.width), Some(pm.height))
        } else {
            (None, None)
        };

        if e.asset_kind == AssetKind::Image {
            total_images += 1;
            dir_rec.image_count += 1;
            if let Some(ref im) = e.meta.image {
                let (r32, a4, a6) = estimate_vram_bytes(im.width, im.height);
                total_vram_rgba32 += r32;
                total_vram_astc_4x4 += a4;
                total_vram_astc_6x6 += a6;
                dir_rec.vram_rgba32_bytes += r32;
                dir_rec.vram_astc_4x4_bytes += a4;
                dir_rec.vram_astc_6x6_bytes += a6;

                if let Some(ref dh) = im.dhash {
                    indexed_visual_images += 1;
                    let skipped_for_sim =
                        sim_opts.exclude_skip_lint && compiled_lint.is_skipped(&e.rel_path);
                    if !skipped_for_sim && seen_dhash_sha.insert(e.sha256.clone()) {
                        if let Ok(val) = u64::from_str_radix(dh, 16) {
                            dhash_nodes.push((
                                val,
                                dh.clone(),
                                DuplicateAssetItem {
                                    rel_path: e.rel_path.clone(),
                                    sha256: e.sha256.clone(),
                                    size: e.size,
                                    width: Some(im.width),
                                    height: Some(im.height),
                                    thumb_key: e.thumb_key.clone(),
                                },
                            ));
                        }
                    }
                } else if e.storage_state == StorageState::Stored {
                    unindexed_visual_images += 1;
                }
            }
        }

        if e.storage_state == StorageState::Stored && !e.sha256.starts_with("meta:") {
            by_sha
                .entry(e.sha256.clone())
                .or_default()
                .push(DuplicateAssetItem {
                    rel_path: e.rel_path.clone(),
                    sha256: e.sha256.clone(),
                    size: e.size,
                    width: img_w,
                    height: img_h,
                    thumb_key: e.thumb_key.clone(),
                });
        }
    }

    // 1. Exact duplicate groups
    let mut exact_duplicate_groups: Vec<ExactDuplicateGroup> = by_sha
        .into_iter()
        .filter(|(_, items)| items.len() >= 2)
        .map(|(sha256, items)| {
            let file_size = items.first().map(|i| i.size).unwrap_or(0);
            let wasted_bytes = file_size.saturating_mul((items.len() - 1) as u64);
            ExactDuplicateGroup {
                sha256,
                file_size,
                wasted_bytes,
                items,
            }
        })
        .collect();
    exact_duplicate_groups.sort_by(|a, b| b.wasted_bytes.cmp(&a.wasted_bytes));
    let exact_duplicate_wasted_bytes: u64 = exact_duplicate_groups
        .iter()
        .map(|g| g.wasted_bytes)
        .sum();

    // 2. Two-stage high-precision visual similarity clusters:
    //    Stage 1: Aspect-ratio gate (<= 1.25x) + coarse dHash filter (O(N^2/2) in memory)
    //    Stage 2: Lazy 48×48 premultiplied RGBA + 8×8 local-patch RMSE verification
    //    Stage 3: Complete-linkage clustering (prevents transitive Union-Find snowball false positives)
    let min_sim_pct = sim_opts.min_similarity_pct.clamp(70, 99);
    let coarse_dhash_max: u32 = if min_sim_pct >= 92 {
        12
    } else if min_sim_pct >= 85 {
        16
    } else {
        20
    };
    let mut similar_groups: Vec<SimilarAssetGroup> = Vec::new();
    let n = dhash_nodes.len().min(2500);
    if n >= 2 {
        // Stage 1: collect fast candidate pairs
        let mut stage1_pairs: Vec<(usize, usize, u32)> = Vec::new();
        for i in 0..n {
            let hi = dhash_nodes[i].0;
            let wi = dhash_nodes[i].2.width.unwrap_or(1).max(1) as f32;
            let hi_px = dhash_nodes[i].2.height.unwrap_or(1).max(1) as f32;
            let ari = wi / hi_px;
            let diri = parent_dir(&dhash_nodes[i].2.rel_path);
            for j in (i + 1)..n {
                if sim_opts.cross_dir_only && diri == parent_dir(&dhash_nodes[j].2.rel_path) {
                    continue;
                }
                let wj = dhash_nodes[j].2.width.unwrap_or(1).max(1) as f32;
                let hj_px = dhash_nodes[j].2.height.unwrap_or(1).max(1) as f32;
                let arj = wj / hj_px;
                let ar_ratio = ari.max(arj) / ari.min(arj).max(1e-6);
                if ar_ratio > 1.25 {
                    continue;
                }
                let d = (hi ^ dhash_nodes[j].0).count_ones();
                if d <= coarse_dhash_max {
                    stage1_pairs.push((i, j, d));
                }
            }
        }

        // Stage 2: lazily load 48×48 premultiplied RGBA features ONLY for Stage-1 participants
        let mut feat_cache: HashMap<usize, Option<Vec<[f32; 4]>>> = HashMap::new();
        let mut verified_edges: HashMap<(usize, usize), (u8, u32)> = HashMap::new();
        let mut adj: HashMap<usize, Vec<(usize, u8)>> = HashMap::new();

        for (i, j, dhash_dist) in stage1_pairs {
            let fi_exists = feat_cache
                .entry(i)
                .or_insert_with(|| load_rgba48_feature(engine.vault_root(), &dhash_nodes[i].2.sha256))
                .is_some();
            if !fi_exists {
                continue;
            }
            let fj_exists = feat_cache
                .entry(j)
                .or_insert_with(|| load_rgba48_feature(engine.vault_root(), &dhash_nodes[j].2.sha256))
                .is_some();
            if !fj_exists {
                continue;
            }
            let sim_pct = match (
                feat_cache.get(&i).and_then(|v| v.as_deref()),
                feat_cache.get(&j).and_then(|v| v.as_deref()),
            ) {
                (Some(a), Some(b)) => compute_rgba48_similarity_pct(a, b),
                _ => 0,
            };
            if sim_pct >= min_sim_pct {
                verified_edges.insert((i, j), (sim_pct, dhash_dist));
                adj.entry(i).or_default().push((j, sim_pct));
                adj.entry(j).or_default().push((i, sim_pct));
            }
        }

        // Stage 3: Greedy complete-linkage clustering so every member pair in a group is >= min_sim_pct
        let mut seed_order: Vec<(usize, u8, usize)> = adj
            .iter()
            .map(|(&node, nbrs)| {
                let best_sim = nbrs.iter().map(|&(_, s)| s).max().unwrap_or(0);
                (node, best_sim, nbrs.len())
            })
            .collect();
        seed_order.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)).then_with(|| a.0.cmp(&b.0)));

        let mut assigned: HashSet<usize> = HashSet::new();
        for (seed, _, _) in seed_order {
            if assigned.contains(&seed) {
                continue;
            }
            let Some(mut nbrs) = adj.get(&seed).cloned() else {
                continue;
            };
            nbrs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

            let mut cluster: Vec<usize> = vec![seed];
            for (cand, _) in nbrs {
                if assigned.contains(&cand) {
                    continue;
                }
                let fits_all = cluster.iter().all(|&member| {
                    let key = if member < cand {
                        (member, cand)
                    } else {
                        (cand, member)
                    };
                    verified_edges.contains_key(&key)
                });
                if fits_all {
                    cluster.push(cand);
                }
            }

            if cluster.len() < 2 {
                continue;
            }
            if sim_opts.cross_dir_only {
                let dirs: HashSet<&str> = cluster
                    .iter()
                    .map(|&idx| parent_dir(&dhash_nodes[idx].2.rel_path))
                    .collect();
                if dirs.len() < 2 {
                    continue;
                }
            }

            for &idx in &cluster {
                assigned.insert(idx);
            }

            let mut worst_sim = 100u8;
            let mut worst_dist = 0u32;
            for a_i in 0..cluster.len() {
                for b_i in (a_i + 1)..cluster.len() {
                    let u = cluster[a_i];
                    let v = cluster[b_i];
                    let key = if u < v { (u, v) } else { (v, u) };
                    if let Some(&(s, d)) = verified_edges.get(&key) {
                        if s < worst_sim {
                            worst_sim = s;
                        }
                        if d > worst_dist {
                            worst_dist = d;
                        }
                    }
                }
            }
            let anchor_dhash = dhash_nodes[cluster[0]].1.clone();
            let items = cluster.into_iter().map(|i| dhash_nodes[i].2.clone()).collect();
            similar_groups.push(SimilarAssetGroup {
                anchor_dhash,
                max_distance: worst_dist,
                similarity_pct: worst_sim,
                items,
            });
        }

        similar_groups.sort_by(|a, b| {
            b.similarity_pct
                .cmp(&a.similarity_pct)
                .then_with(|| b.items.len().cmp(&a.items.len()))
        });
    }

    // 3. Directory budgets with delta against baseline/previous snapshot
    let mut directory_budgets: Vec<DirectoryBudgetItem> = by_dir
        .into_values()
        .map(|mut d| {
            if compare_rev.is_some() {
                let prev = prev_dir_bytes.get(&d.dir_path).copied().unwrap_or(0);
                d.delta_disk_bytes = d.disk_bytes as i64 - prev as i64;
            }
            d
        })
        .collect();
    directory_budgets.sort_by(|a, b| {
        b.vram_rgba32_bytes
            .cmp(&a.vram_rgba32_bytes)
            .then_with(|| b.disk_bytes.cmp(&a.disk_bytes))
    });

    // 4. Last 12 revisions trend (oldest -> newest), dynamically excluding current ignored paths
    let ignore_matcher = PathIgnoreMatcher::new(&project.config.ignore_globs);
    let mut revision_trend: Vec<RevisionTrendPoint> = all_revs
        .into_iter()
        .take(12)
        .map(|r| {
            let (total_files, total_bytes) = if r.id == rev.id {
                (entries.len(), total_disk_bytes)
            } else if !ignore_matcher.is_empty() {
                engine
                    .db
                    .get_revision_entry_sizes(&r.id)
                    .map(|rows| {
                        let mut cnt = 0usize;
                        let mut sum = 0u64;
                        for (path, sz) in rows {
                            if !ignore_matcher.is_ignored(&path) {
                                cnt += 1;
                                sum = sum.saturating_add(sz);
                            }
                        }
                        (cnt, sum)
                    })
                    .unwrap_or((r.stats.total_files, r.stats.total_bytes))
            } else {
                (r.stats.total_files, r.stats.total_bytes)
            };
            RevisionTrendPoint {
                seq_no: r.seq_no,
                created_at: r.created_at,
                total_files,
                total_bytes,
                note: r.note,
            }
        })
        .collect();
    revision_trend.reverse();

    Ok(GovernanceReport {
        project_id: project.id,
        revision_seq: rev.seq_no,
        compare_seq: compare_rev.map(|r| r.seq_no),
        total_files: entries.len(),
        total_images,
        indexed_visual_images,
        unindexed_visual_images,
        total_disk_bytes,
        total_vram_rgba32_bytes: total_vram_rgba32,
        total_vram_astc_4x4_bytes: total_vram_astc_4x4,
        total_vram_astc_6x6_bytes: total_vram_astc_6x6,
        exact_duplicate_groups,
        exact_duplicate_wasted_bytes,
        similar_groups,
        directory_budgets,
        revision_trend,
    })
}

/// Incrementally compute `dhash` & `dominant_colors` for legacy image blobs missing visual features.
pub fn backfill_visual_features(
    engine: &VaultEngine,
    project_id: &str,
    revision_selector: &str,
) -> Result<VisualFeatureBackfillResult> {
    let project = engine.get_project(project_id)?;
    let rev = engine.resolve_revision(&project.id, revision_selector)?;
    let entries = engine.get_revision_entries(&project.id, &rev.id)?;

    let mut seen_sha: HashSet<String> = HashSet::new();
    let mut res = VisualFeatureBackfillResult::default();

    for e in entries {
        if e.asset_kind != AssetKind::Image || e.storage_state != StorageState::Stored {
            continue;
        }
        if !seen_sha.insert(e.sha256.clone()) {
            continue;
        }
        let Some(ref im) = e.meta.image else {
            continue;
        };
        if im.dhash.is_some() && !im.dominant_colors.is_empty() {
            res.skipped += 1;
            continue;
        }
        res.total_candidates += 1;
        let p = blob_path(engine.vault_root(), &e.sha256);
        match ImageHandler::decode_to_rgba(&e.rel_path, &p) {
            Ok((img, _)) => {
                let mut next_meta = e.meta.clone();
                if let Some(ref mut next_im) = next_meta.image {
                    if next_im.dhash.is_none() {
                        next_im.dhash = Some(compute_image_dhash(&img));
                    }
                    if next_im.dominant_colors.is_empty() {
                        next_im.dominant_colors = compute_dominant_colors(&img);
                    }
                }
                if engine.db.update_blob_meta(&e.sha256, &next_meta).is_ok() {
                    res.updated += 1;
                } else {
                    res.failed += 1;
                }
            }
            Err(_) => {
                res.failed += 1;
            }
        }
    }

    Ok(res)
}
