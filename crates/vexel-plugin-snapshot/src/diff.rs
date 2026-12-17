use std::collections::{BTreeMap, HashMap};

use vexel_kernel::{AssetEntry, ChangeKind, DiffEntry};

/// Computes deterministic net differences between two revision entry sets,
/// including content-hash rename/move pairing (`⇄`).
pub fn compute_revision_diff(
    old_entries: &[AssetEntry],
    new_entries: &[AssetEntry],
) -> Vec<DiffEntry> {
    let old_map: HashMap<&str, &AssetEntry> = old_entries
        .iter()
        .map(|e| (e.asset_ref.rel_path.as_str(), e))
        .collect();
    let new_map: HashMap<&str, &AssetEntry> = new_entries
        .iter()
        .map(|e| (e.asset_ref.rel_path.as_str(), e))
        .collect();

    let mut pairs: Vec<DiffEntry> = Vec::new();
    let mut added_candidates: Vec<&AssetEntry> = Vec::new();
    let mut deleted_candidates: Vec<&AssetEntry> = Vec::new();

    for (path, new_e) in &new_map {
        match old_map.get(path) {
            Some(old_e) => {
                let old_h = old_e.asset_ref.content_hash.as_deref().unwrap_or("");
                let new_h = new_e.asset_ref.content_hash.as_deref().unwrap_or("");
                if old_h != new_h || old_e.size_bytes != new_e.size_bytes {
                    pairs.push(DiffEntry {
                        rel_path: new_e.asset_ref.rel_path.clone(),
                        prev_rel_path: None,
                        change: ChangeKind::Modified,
                        old_asset: Some((*old_e).clone()),
                        new_asset: Some((*new_e).clone()),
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

    // Group deleted entries by real SHA-256 content hash (skip synthetic `meta:...` fingerprints)
    let mut del_by_hash: HashMap<&str, Vec<&AssetEntry>> = HashMap::new();
    for d in &deleted_candidates {
        if let Some(h) = d.asset_ref.content_hash.as_deref() {
            if !h.is_empty() && !h.starts_with("meta:") {
                del_by_hash.entry(h).or_default().push(*d);
            }
        }
    }

    added_candidates.sort_by(|a, b| a.asset_ref.rel_path.cmp(&b.asset_ref.rel_path));
    for list in del_by_hash.values_mut() {
        list.sort_by(|a, b| a.asset_ref.rel_path.cmp(&b.asset_ref.rel_path));
    }

    let mut matched_deleted: HashMap<String, bool> = HashMap::new();

    for add in added_candidates {
        if let Some(h) = add.asset_ref.content_hash.as_deref() {
            if !h.is_empty() && !h.starts_with("meta:") {
                if let Some(dels) = del_by_hash.get(h) {
                    let add_name = basename(&add.asset_ref.rel_path);
                    let best = dels
                        .iter()
                        .copied()
                        .filter(|d| !matched_deleted.contains_key(&d.asset_ref.rel_path))
                        .max_by_key(|d| {
                            let same_name = if basename(&d.asset_ref.rel_path) == add_name {
                                1000
                            } else {
                                0
                            };
                            same_name + common_prefix_len(&d.asset_ref.rel_path, &add.asset_ref.rel_path)
                        });
                    if let Some(old_e) = best {
                        matched_deleted.insert(old_e.asset_ref.rel_path.clone(), true);
                        pairs.push(DiffEntry {
                            rel_path: add.asset_ref.rel_path.clone(),
                            prev_rel_path: Some(old_e.asset_ref.rel_path.clone()),
                            change: ChangeKind::Renamed,
                            old_asset: Some(old_e.clone()),
                            new_asset: Some(add.clone()),
                        });
                        continue;
                    }
                }
            }
        }

        pairs.push(DiffEntry {
            rel_path: add.asset_ref.rel_path.clone(),
            prev_rel_path: None,
            change: ChangeKind::Added,
            old_asset: None,
            new_asset: Some(add.clone()),
        });
    }

    for del in deleted_candidates {
        if !matched_deleted.contains_key(&del.asset_ref.rel_path) {
            pairs.push(DiffEntry {
                rel_path: del.asset_ref.rel_path.clone(),
                prev_rel_path: None,
                change: ChangeKind::Deleted,
                old_asset: Some(del.clone()),
                new_asset: None,
            });
        }
    }

    pairs.sort_by(|a, b| {
        change_rank(a.change)
            .cmp(&change_rank(b.change))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    pairs
}

fn change_rank(c: ChangeKind) -> u8 {
    match c {
        ChangeKind::Modified => 0,
        ChangeKind::Added => 1,
        ChangeKind::Renamed => 2,
        ChangeKind::Deleted => 3,
    }
}

fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

fn common_prefix_len(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

pub fn count_diff_stats(items: &[DiffEntry]) -> BTreeMap<&'static str, usize> {
    let mut added = 0usize;
    let mut modified = 0usize;
    let mut deleted = 0usize;
    let mut renamed = 0usize;
    let mut dim_changed = 0usize;
    for it in items {
        match it.change {
            ChangeKind::Added => added += 1,
            ChangeKind::Modified => {
                modified += 1;
                if let (Some(o), Some(n)) = (&it.old_asset, &it.new_asset) {
                    if o.width.is_some()
                        && n.width.is_some()
                        && (o.width != n.width || o.height != n.height)
                    {
                        dim_changed += 1;
                    }
                }
            }
            ChangeKind::Deleted => deleted += 1,
            ChangeKind::Renamed => renamed += 1,
        }
    }
    BTreeMap::from([
        ("total", items.len()),
        ("added", added),
        ("modified", modified),
        ("deleted", deleted),
        ("renamed", renamed),
        ("dimensionChanged", dim_changed),
    ])
}
