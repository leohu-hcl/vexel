use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use image::imageops;
use image::RgbaImage;

use crate::error::{Result, VaultError};
use crate::models::{
    ChangeType, ExportProcessOptions, ExportResult, ExportedFile, ReviewStatus,
    ReviewUpdateRequest, StorageState, SyncPathMapping, SyncPreviewItem, SyncResult,
};
use crate::storage::{blob_path, export_blob_copy, hash_file_sha256};
use crate::VaultEngine;

fn normalize_rel(s: &str) -> String {
    s.trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string()
}

/// Resolve destination relative path inside the target engine project using configured directory mappings.
/// Longest matching enabled `source_prefix` wins; empty `source_prefix` acts as root catch-all.
pub fn resolve_target_rel_path(rel_path: &str, mappings: &[SyncPathMapping]) -> String {
    let norm_rel = normalize_rel(rel_path);
    let lower_rel = norm_rel.to_ascii_lowercase();

    let mut best: Option<(&SyncPathMapping, String, usize)> = None;
    for m in mappings.iter().filter(|m| m.enabled) {
        let pref = normalize_rel(&m.source_prefix);
        let pref_lower = pref.to_ascii_lowercase();
        let matched = if pref.is_empty() {
            true
        } else if lower_rel == pref_lower {
            true
        } else {
            lower_rel.starts_with(&format!("{}/", pref_lower))
        };
        if !matched {
            continue;
        }
        let score = if pref.is_empty() { 0 } else { pref.len() + 1 };
        if best.as_ref().map(|b| score > b.2).unwrap_or(true) {
            best = Some((m, pref, score));
        }
    }

    if let Some((mapping, pref, _)) = best {
        let target_dir = normalize_rel(&mapping.target_dir);
        let suffix = if pref.is_empty() {
            norm_rel.as_str()
        } else if norm_rel.len() == pref.len() {
            ""
        } else {
            norm_rel[pref.len()..].trim_start_matches('/')
        };
        if target_dir.is_empty() {
            return suffix.to_string();
        }
        if suffix.is_empty() {
            return target_dir;
        }
        return format!("{}/{}", target_dir, suffix);
    }

    norm_rel
}

/// Extract Unity 9-slice border `[left, bottom, right, top]` from human review note.
/// Supports `[9-Slice L:12 B:14 R:12 T:16]` and `Border(L:12, B:14, R:12, T:16)`.
pub fn parse_nine_slice_from_note(note: &str) -> Option<[u32; 4]> {
    if note.trim().is_empty() {
        return None;
    }
    let lower = note.to_ascii_lowercase();
    let extract = |key: &str| -> Option<u32> {
        let mut pos = 0usize;
        while let Some(found) = lower[pos..].find(key) {
            let idx = pos + found;
            let prev_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric();
            if prev_ok {
                let rest = lower[idx + key.len()..].trim_start();
                let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                if !digits.is_empty() {
                    if let Ok(v) = digits.parse::<u32>() {
                        return Some(v);
                    }
                }
            }
            pos = idx + key.len();
        }
        None
    };

    let l = extract("l:")?;
    let b = extract("b:")?;
    let r = extract("r:")?;
    let t = extract("t:")?;
    Some([l, b, r, t])
}

/// Read existing `spriteBorder: {x: L, y: B, z: R, w: T}` from a Unity `.meta` file (if present).
pub fn read_unity_meta_sprite_border(asset_path: &Path) -> Option<[u32; 4]> {
    let meta_path = PathBuf::from(format!("{}.meta", asset_path.to_string_lossy()));
    let raw = fs::read_to_string(&meta_path).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("spriteBorder:") {
            let inner = rest.trim().trim_start_matches('{').trim_end_matches('}');
            let mut x = None;
            let mut y = None;
            let mut z = None;
            let mut w = None;
            for part in inner.split(',') {
                let mut kv = part.splitn(2, ':');
                let k = kv.next()?.trim();
                let v = kv.next()?.trim().parse::<f64>().ok()?.round().max(0.0) as u32;
                match k {
                    "x" => x = Some(v),
                    "y" => y = Some(v),
                    "z" => z = Some(v),
                    "w" => w = Some(v),
                    _ => {}
                }
            }
            if let (Some(l), Some(b), Some(r), Some(t)) = (x, y, z, w) {
                return Some([l, b, r, t]);
            }
        }
    }
    None
}

/// Losslessly update ONLY `spriteBorder: {x: L, y: B, z: R, w: T}` in an EXISTING Unity `.meta` file.
/// Never fabricates a new `.meta` or touches `guid:` or any unrelated YAML lines.
pub fn update_unity_meta_sprite_border(asset_path: &Path, border: [u32; 4]) -> Result<bool> {
    let meta_path = PathBuf::from(format!("{}.meta", asset_path.to_string_lossy()));
    if !meta_path.is_file() {
        return Ok(false);
    }

    let raw = fs::read_to_string(&meta_path)?;
    let line_ending = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let ends_with_newline = raw.ends_with('\n');

    let mut updated = false;
    let new_lines: Vec<String> = raw
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("spriteBorder:") {
                let indent = &line[..line.len() - trimmed.len()];
                updated = true;
                format!(
                    "{}spriteBorder: {{x: {}, y: {}, z: {}, w: {}}}",
                    indent, border[0], border[1], border[2], border[3]
                )
            } else {
                line.to_string()
            }
        })
        .collect();

    if !updated {
        return Ok(false);
    }

    let mut out = new_lines.join(line_ending);
    if ends_with_newline {
        out.push_str(line_ending);
    }
    fs::write(&meta_path, out)?;
    Ok(true)
}

/// If trim/align-4 preprocessing modifies a PNG, return the encoded output bytes in memory;
/// otherwise return `Ok(None)` indicating raw CAS blob copy is exact.
fn compute_processed_png_bytes(
    vault_root: &Path,
    sha256: &str,
    rel_path: &str,
    opts: &ExportProcessOptions,
) -> Result<Option<Vec<u8>>> {
    let is_png = rel_path.to_ascii_lowercase().ends_with(".png");
    if !(opts.trim_transparent || opts.pad_align_4) || !is_png {
        return Ok(None);
    }

    let src = blob_path(vault_root, sha256);
    if !src.exists() {
        return Err(VaultError::NotFound(format!("本地 CAS 实体缺失: {}", sha256)));
    }

    let dyn_img = match image::ImageReader::open(&src)
        .and_then(|r| r.with_guessed_format())
        .ok()
        .and_then(|r| r.decode().ok())
    {
        Some(i) => i,
        None => return Ok(None),
    };
    let mut rgba: RgbaImage = dyn_img.to_rgba8();
    let (orig_w, orig_h) = rgba.dimensions();
    let mut modified = false;

    if opts.trim_transparent && orig_w > 0 && orig_h > 0 {
        let mut min_x = orig_w;
        let mut min_y = orig_h;
        let mut max_x = 0u32;
        let mut max_y = 0u32;
        let mut any = false;
        for (x, y, p) in rgba.enumerate_pixels() {
            if p[3] > 2 {
                any = true;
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
        if any && (min_x > 0 || min_y > 0 || max_x + 1 < orig_w || max_y + 1 < orig_h) {
            let cw = max_x - min_x + 1;
            let ch = max_y - min_y + 1;
            rgba = imageops::crop_imm(&rgba, min_x, min_y, cw, ch).to_image();
            modified = true;
        }
    }

    if opts.pad_align_4 {
        let (w, h) = rgba.dimensions();
        let tw = ((w + 3) / 4) * 4;
        let th = ((h + 3) / 4) * 4;
        if tw != w || th != h {
            let mut canvas = RgbaImage::from_pixel(tw, th, image::Rgba([0, 0, 0, 0]));
            let ox = (tw - w) / 2;
            let oy = (th - h) / 2;
            imageops::overlay(&mut canvas, &rgba, ox as i64, oy as i64);
            rgba = canvas;
            modified = true;
        }
    }

    if !modified {
        return Ok(None);
    }

    let mut buf = Cursor::new(Vec::new());
    rgba.write_to(&mut buf, image::ImageFormat::Png)
        .map_err(|e| VaultError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())))?;
    Ok(Some(buf.into_inner()))
}

/// Fast byte-exact check whether `target_abs` already holds identical content to what sync would write.
fn is_target_content_identical(
    target_abs: &Path,
    expected_sha256: &str,
    expected_size: u64,
    processed_bytes: Option<&[u8]>,
) -> bool {
    let Ok(meta) = fs::metadata(target_abs) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if let Some(bytes) = processed_bytes {
        if meta.len() != bytes.len() as u64 {
            return false;
        }
        return fs::read(target_abs)
            .map(|existing| existing.as_slice() == bytes)
            .unwrap_or(false);
    }
    if meta.len() != expected_size {
        return false;
    }
    hash_file_sha256(target_abs)
        .map(|h| h.eq_ignore_ascii_case(expected_sha256))
        .unwrap_or(false)
}

/// Write a CAS blob to `dest`, optionally applying lossless PNG trim (`alpha > 2`) and/or
/// centered transparent padding to a multiple of 4. Never modifies the source CAS blob.
pub fn process_and_write_blob(
    vault_root: &Path,
    sha256: &str,
    rel_path: &str,
    dest: &Path,
    opts: &ExportProcessOptions,
) -> Result<u64> {
    if let Some(bytes) = compute_processed_png_bytes(vault_root, sha256, rel_path, opts)? {
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(dest, &bytes)?;
        return Ok(bytes.len() as u64);
    }
    export_blob_copy(vault_root, sha256, dest)
}

pub fn export_files_processed(
    engine: &VaultEngine,
    project_id: &str,
    revision_selector: &str,
    rel_paths: Option<&[String]>,
    output_dir: &Path,
    flat: bool,
    opts: &ExportProcessOptions,
) -> Result<ExportResult> {
    let entries = engine.get_revision_entries(project_id, revision_selector)?;
    fs::create_dir_all(output_dir)?;

    let targets: Vec<String> = match rel_paths {
        Some(list) if !list.is_empty() => list.to_vec(),
        _ => entries.iter().map(|e| e.rel_path.clone()).collect(),
    };

    let mut exported = Vec::new();
    let mut skipped_metadata_only = Vec::new();
    let mut missing = Vec::new();
    let mut used_flat_names: HashSet<String> = HashSet::new();

    for target in targets {
        let norm_target = target.replace('\\', "/");
        match entries.iter().find(|e| e.rel_path == norm_target) {
            None => missing.push(norm_target),
            Some(entry) => {
                if entry.storage_state == StorageState::MetadataOnly {
                    skipped_metadata_only.push(entry.rel_path.clone());
                    continue;
                }
                let dest = if flat {
                    let fname = Path::new(&entry.rel_path)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("asset");
                    let key = fname.to_lowercase();
                    let final_name = if used_flat_names.insert(key) {
                        fname.to_string()
                    } else {
                        let stem = Path::new(fname)
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or(fname);
                        let ext = Path::new(fname).extension().and_then(|s| s.to_str());
                        let mut idx = 1usize;
                        loop {
                            let cand = match ext {
                                Some(e) if !e.is_empty() => format!("{}__{}.{}", stem, idx, e),
                                _ => format!("{}__{}", stem, idx),
                            };
                            if used_flat_names.insert(cand.to_lowercase()) {
                                break cand;
                            }
                            idx += 1;
                        }
                    };
                    output_dir.join(final_name)
                } else {
                    let mut p = output_dir.to_path_buf();
                    for seg in entry.rel_path.split('/') {
                        p.push(seg);
                    }
                    p
                };

                let bytes = process_and_write_blob(
                    engine.vault_root(),
                    &entry.sha256,
                    &entry.rel_path,
                    &dest,
                    opts,
                )?;

                if opts.write_unity_meta_border {
                    if let Some(border) = parse_nine_slice_from_note(&entry.human_note) {
                        let _ = update_unity_meta_sprite_border(&dest, border)?;
                    }
                }

                exported.push(ExportedFile {
                    rel_path: entry.rel_path.clone(),
                    output_path: dest.to_string_lossy().to_string(),
                    sha256: entry.sha256.clone(),
                    size: bytes,
                });
            }
        }
    }

    Ok(ExportResult {
        output_dir: output_dir.to_string_lossy().to_string(),
        exported,
        skipped_metadata_only,
        missing,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn sync_to_target_project(
    engine: &mut VaultEngine,
    project_id: &str,
    from_selector: Option<&str>,
    revision_selector: &str,
    rel_paths: Option<&[String]>,
    status_filter: Option<ReviewStatus>,
    target_root_override: Option<&Path>,
    opts: &ExportProcessOptions,
    dry_run: bool,
) -> Result<SyncResult> {
    let project = engine.get_project(project_id)?;
    let target_root = match target_root_override {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => {
            let configured = project.config.target_project_root.trim();
            if configured.is_empty() {
                return Err(VaultError::InvalidArgument(
                    "尚未配置目标引擎工程根目录（请在「项目配置 → 引擎交付映射」中设置，或通过 --out 指定）"
                        .into(),
                ));
            }
            PathBuf::from(configured)
        }
    };

    let rev = engine.resolve_revision(&project.id, revision_selector)?;
    let entries = engine.get_revision_entries(&project.id, &rev.id)?;
    let entry_map: HashMap<String, _> = entries
        .into_iter()
        .map(|e| (e.rel_path.clone(), e))
        .collect();

    // Determine target rel_paths and review fingerprints/notes
    let mut note_by_path: HashMap<String, String> = HashMap::new();
    let mut fp_by_path: HashMap<String, String> = HashMap::new();

    let targets: Vec<String> = if let Some(list) = rel_paths {
        if !list.is_empty() {
            if let Ok(diff_all) = engine.diff(&project.id, from_selector, &rev.id, None) {
                for it in diff_all.items {
                    if !it.human_note.is_empty() {
                        note_by_path.insert(it.rel_path.clone(), it.human_note);
                    }
                    fp_by_path.insert(it.rel_path, it.content_fingerprint);
                }
            }
            list.iter().map(|s| s.replace('\\', "/")).collect()
        } else {
            Vec::new()
        }
    } else {
        let effective_status = status_filter.or(Some(ReviewStatus::Approved));
        let diff = engine.diff(&project.id, from_selector, &rev.id, effective_status)?;
        let mut out = Vec::new();
        for it in diff.items {
            if it.change_type == ChangeType::Deleted {
                continue;
            }
            if !it.human_note.is_empty() {
                note_by_path.insert(it.rel_path.clone(), it.human_note);
            }
            fp_by_path.insert(it.rel_path.clone(), it.content_fingerprint);
            out.push(it.rel_path);
        }
        out
    };

    let mut previews = Vec::new();
    let mut synced = Vec::new();
    let mut meta_updated = Vec::new();
    let mut skipped_identical = Vec::new();
    let mut skipped_metadata_only = Vec::new();
    let mut missing = Vec::new();

    let ts = chrono::Utc::now().format("%Y%m%d_%H%M%S").to_string();
    let backup_root = engine
        .vault_root()
        .join("sync_backups")
        .join(&project.id)
        .join(&ts);
    let mut backup_used = false;
    let mut review_updates: Vec<ReviewUpdateRequest> = Vec::new();

    for rel in targets {
        let Some(entry) = entry_map.get(&rel) else {
            missing.push(rel.clone());
            previews.push(SyncPreviewItem {
                rel_path: rel,
                target_rel_path: String::new(),
                target_abs_path: String::new(),
                will_overwrite: false,
                already_identical: false,
                meta_border_needs_update: false,
                has_unity_meta: false,
                nine_slice_border: None,
                skipped_reason: Some("missing_in_revision".into()),
            });
            continue;
        };

        let target_rel = resolve_target_rel_path(&entry.rel_path, &project.config.sync_mappings);
        let mut target_abs = target_root.clone();
        for seg in target_rel.split('/').filter(|s| !s.is_empty()) {
            target_abs.push(seg);
        }
        let will_overwrite = target_abs.exists();
        let meta_path = PathBuf::from(format!("{}.meta", target_abs.to_string_lossy()));
        let has_unity_meta = meta_path.is_file();

        let note = note_by_path
            .get(&entry.rel_path)
            .map(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(entry.human_note.as_str());
        let nine_slice_border = parse_nine_slice_from_note(note);

        if entry.storage_state == StorageState::MetadataOnly {
            skipped_metadata_only.push(entry.rel_path.clone());
            previews.push(SyncPreviewItem {
                rel_path: entry.rel_path.clone(),
                target_rel_path: target_rel,
                target_abs_path: target_abs.to_string_lossy().to_string(),
                will_overwrite,
                already_identical: false,
                meta_border_needs_update: false,
                has_unity_meta,
                nine_slice_border,
                skipped_reason: Some("metadata_only".into()),
            });
            continue;
        }

        // Compare against existing destination file bytes (and Unity .meta spriteBorder)
        let processed_bytes = if will_overwrite || !dry_run {
            compute_processed_png_bytes(engine.vault_root(), &entry.sha256, &entry.rel_path, opts)?
        } else {
            None
        };
        let bytes_identical = will_overwrite
            && is_target_content_identical(
                &target_abs,
                &entry.sha256,
                entry.size,
                processed_bytes.as_deref(),
            );
        let meta_border_needs_update = opts.write_unity_meta_border
            && has_unity_meta
            && nine_slice_border.is_some()
            && read_unity_meta_sprite_border(&target_abs) != nine_slice_border;

        if bytes_identical && !meta_border_needs_update {
            skipped_identical.push(entry.rel_path.clone());
            previews.push(SyncPreviewItem {
                rel_path: entry.rel_path.clone(),
                target_rel_path: target_rel,
                target_abs_path: target_abs.to_string_lossy().to_string(),
                will_overwrite: true,
                already_identical: true,
                meta_border_needs_update: false,
                has_unity_meta,
                nine_slice_border,
                skipped_reason: Some("identical".into()),
            });
            continue;
        }

        previews.push(SyncPreviewItem {
            rel_path: entry.rel_path.clone(),
            target_rel_path: target_rel.clone(),
            target_abs_path: target_abs.to_string_lossy().to_string(),
            will_overwrite,
            already_identical: bytes_identical,
            meta_border_needs_update,
            has_unity_meta,
            nine_slice_border,
            skipped_reason: None,
        });

        if dry_run {
            continue;
        }

        // Backup existing destination file (and .meta if we'll touch it) before overwriting
        if opts.backup_before_overwrite && will_overwrite {
            let mut bk_dest = backup_root.clone();
            for seg in target_rel.split('/').filter(|s| !s.is_empty()) {
                bk_dest.push(seg);
            }
            if let Some(parent) = bk_dest.parent() {
                fs::create_dir_all(parent)?;
            }
            if !bytes_identical {
                fs::copy(&target_abs, &bk_dest)?;
                backup_used = true;
            }
            if meta_border_needs_update {
                let bk_meta = PathBuf::from(format!("{}.meta", bk_dest.to_string_lossy()));
                let _ = fs::copy(&meta_path, &bk_meta);
                backup_used = true;
            }
        }

        // Only write asset bytes when not already identical (avoids unnecessary Unity texture re-imports)
        let written_bytes = if bytes_identical {
            entry.size
        } else if let Some(ref bytes) = processed_bytes {
            if let Some(parent) = target_abs.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&target_abs, bytes)?;
            bytes.len() as u64
        } else {
            export_blob_copy(engine.vault_root(), &entry.sha256, &target_abs)?
        };

        let mut meta_written = false;
        if meta_border_needs_update {
            if let Some(border) = nine_slice_border {
                if update_unity_meta_sprite_border(&target_abs, border)? {
                    meta_written = true;
                    meta_updated.push(meta_path.to_string_lossy().to_string());
                }
            }
        }

        synced.push(ExportedFile {
            rel_path: entry.rel_path.clone(),
            output_path: target_abs.to_string_lossy().to_string(),
            sha256: entry.sha256.clone(),
            size: written_bytes,
        });

        let fp = fp_by_path
            .get(&entry.rel_path)
            .cloned()
            .unwrap_or_else(|| entry.sha256.clone());
        let consumer_note = if meta_written && bytes_identical {
            format!("{} (r{:03} 仅更新 .meta 九宫格)", target_rel, rev.seq_no)
        } else if meta_written {
            format!("{} (r{:03} + .meta 九宫格已同步)", target_rel, rev.seq_no)
        } else {
            format!("{} (r{:03})", target_rel, rev.seq_no)
        };
        review_updates.push(ReviewUpdateRequest {
            project_id: project.id.clone(),
            rel_path: entry.rel_path.clone(),
            content_fingerprint: fp,
            status: Some(ReviewStatus::Synced),
            human_note: None,
            consumer_note: Some(consumer_note),
            actor: "sync_pipeline".into(),
        });
    }

    if !dry_run && !review_updates.is_empty() {
        engine.batch_update_reviews(&review_updates)?;
    }

    Ok(SyncResult {
        dry_run,
        target_project_root: target_root.to_string_lossy().to_string(),
        backup_dir: if backup_used {
            Some(backup_root.to_string_lossy().to_string())
        } else {
            None
        },
        synced,
        meta_updated,
        skipped_identical,
        skipped_metadata_only,
        missing,
        previews,
    })
}
