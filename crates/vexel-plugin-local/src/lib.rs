use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::UNIX_EPOCH;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use vexel_kernel::{
    AssetEntry, AssetKind, AssetLocator, AssetRef, ChangeKind, DiffEntry, KernelError, KernelResult,
};
use vexel_media_core::{classify_asset, extension_lower, probe_dimensions_fast};

type DimCacheKey = (String, u64, i64);

fn global_dim_cache() -> &'static RwLock<HashMap<DimCacheKey, Option<(u32, u32)>>> {
    static CACHE: OnceLock<RwLock<HashMap<DimCacheKey, Option<(u32, u32)>>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalScanResult {
    pub workspace_id: String,
    pub root_path: String,
    pub total_files: usize,
    pub total_bytes: u64,
    pub directories: Vec<String>,
    pub entries: Vec<AssetEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdhocDiffSummary {
    pub workspace_id: String,
    pub mode: String, // "files" | "folders"
    pub left_label: String,
    pub right_label: String,
    pub items: Vec<DiffEntry>,
}

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".svn",
    ".hg",
    ".idea",
    ".vscode",
    "__pycache__",
];

const SKIP_FILES: &[&str] = &[
    "thumbs.db",
    "ehthumbs.db",
    "ehthumbs_vista.db",
    "desktop.ini",
    ".ds_store",
];

const SKIP_FILE_PREFIXES: &[&str] = &["._", "~$"];

const SKIP_FILE_SUFFIXES: &[&str] = &[".tmp", ".crdownload", ".part"];

fn should_skip_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SKIP_FILES.iter().any(|skip| lower == *skip)
        || SKIP_FILE_PREFIXES.iter().any(|prefix| lower.starts_with(prefix))
        || SKIP_FILE_SUFFIXES.iter().any(|suffix| lower.ends_with(suffix))
}

fn normalize_rel(root: &Path, full: &Path) -> Option<String> {
    let rel = full.strip_prefix(root).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn inspect_single_file(
    workspace_id: &str,
    rel_path: String,
    abs_path: &Path,
    size_bytes: u64,
    modified_ms: i64,
    dim_hints: Option<&HashMap<(String, u64, i64), (u32, u32)>>,
) -> Option<AssetEntry> {
    let (kind, mime) = classify_asset(&rel_path);
    let dims = if matches!(kind, AssetKind::Image | AssetKind::Psd) {
        if let Some(hit) = dim_hints.and_then(|m| m.get(&(rel_path.clone(), size_bytes, modified_ms))) {
            Some(*hit)
        } else {
            let abs_key = (abs_path.to_string_lossy().to_string(), size_bytes, modified_ms);
            let cached = global_dim_cache()
                .read()
                .ok()
                .and_then(|m| m.get(&abs_key).copied());
            if let Some(d) = cached {
                d
            } else {
                let ext = extension_lower(&rel_path);
                let probed = probe_dimensions_fast(abs_path, &ext);
                if let Ok(mut w) = global_dim_cache().write() {
                    if w.len() > 50_000 {
                        w.clear();
                    }
                    w.insert(abs_key, probed);
                }
                probed
            }
        }
    } else {
        None
    };

    Some(AssetEntry {
        asset_ref: AssetRef {
            workspace_id: workspace_id.to_string(),
            rel_path,
            revision_id: None,
            content_hash: None,
            locator: AssetLocator::Disk {
                abs_path: abs_path.to_string_lossy().to_string(),
            },
        },
        kind,
        mime_type: mime.to_string(),
        size_bytes,
        modified_ms,
        width: dims.map(|d| d.0),
        height: dims.map(|d| d.1),
        metadata_only: false,
        extra: BTreeMap::new(),
    })
}

fn inspect_single_file_from_disk(
    workspace_id: &str,
    rel_path: String,
    abs_path: &Path,
) -> Option<AssetEntry> {
    let meta = fs::metadata(abs_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    inspect_single_file(workspace_id, rel_path, abs_path, meta.len(), modified_ms, None)
}

/// High-speed zero-copy local directory scan powered by walkdir + cached header-only probing.
pub fn scan_local_folder(
    workspace_id: &str,
    root_path: impl AsRef<Path>,
) -> KernelResult<LocalScanResult> {
    scan_local_folder_with_hints(workspace_id, root_path, None)
}

/// Local/NAS directory scan that reuses snapshot/in-memory dimension caches to avoid opening unchanged files over SMB.
pub fn scan_local_folder_with_hints(
    workspace_id: &str,
    root_path: impl AsRef<Path>,
    dim_hints: Option<&HashMap<(String, u64, i64), (u32, u32)>>,
) -> KernelResult<LocalScanResult> {
    let root = fs::canonicalize(root_path.as_ref()).map_err(|e| {
        KernelError::InvalidArgument(format!(
            "directory not accessible '{}': {e}",
            root_path.as_ref().display()
        ))
    })?;
    if !root.is_dir() {
        return Err(KernelError::InvalidArgument(
            "root_path must be a directory".into(),
        ));
    }

    let mut raw_files: Vec<(String, PathBuf, u64, i64)> = Vec::new();
    let mut dirs_set: BTreeSet<String> = BTreeSet::new();

    for entry in WalkDir::new(&root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                let name = e.file_name().to_string_lossy();
                return !SKIP_DIRS.iter().any(|skip| skip.eq_ignore_ascii_case(&name));
            }
            true
        })
    {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        if entry.depth() == 0 {
            continue;
        }
        if entry.file_type().is_dir() {
            if let Some(rel) = normalize_rel(&root, path) {
                dirs_set.insert(rel);
            }
        } else if entry.file_type().is_file() {
            let file_name = entry.file_name().to_string_lossy();
            if should_skip_file(&file_name) {
                continue;
            }
            if let Some(rel) = normalize_rel(&root, path) {
                let Ok(meta) = entry.metadata() else { continue };
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                raw_files.push((rel, path.to_path_buf(), meta.len(), modified_ms));
            }
        }
    }

    // Bound probing pool to 6 threads so network SMB shares never saturate or throttle
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(6)
        .build()
        .map_err(|e| KernelError::Internal(format!("scan thread pool error: {e}")))?;

    let mut entries: Vec<AssetEntry> = pool.install(|| {
        raw_files
            .into_par_iter()
            .filter_map(|(rel, abs, size, mtime)| {
                inspect_single_file(workspace_id, rel, &abs, size, mtime, dim_hints)
            })
            .collect()
    });
    entries.sort_by(|a, b| a.asset_ref.rel_path.cmp(&b.asset_ref.rel_path));

    let total_bytes: u64 = entries.iter().map(|e| e.size_bytes).sum();
    Ok(LocalScanResult {
        workspace_id: workspace_id.to_string(),
        root_path: root.to_string_lossy().to_string(),
        total_files: entries.len(),
        total_bytes,
        directories: dirs_set.into_iter().collect(),
        entries,
    })
}

/// Computes an ad-hoc diff pairing either 2 arbitrary files OR 2 arbitrary folders without creating a vault.
pub fn build_adhoc_diff(
    workspace_id: &str,
    left_path: impl AsRef<Path>,
    right_path: impl AsRef<Path>,
) -> KernelResult<AdhocDiffSummary> {
    let left = fs::canonicalize(left_path.as_ref())?;
    let right = fs::canonicalize(right_path.as_ref())?;

    if left.is_file() && right.is_file() {
        let left_name = left
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "left".into());
        let right_name = right
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "right".into());

        let old_e = inspect_single_file_from_disk(workspace_id, format!("__left/{left_name}"), &left);
        let new_e = inspect_single_file_from_disk(workspace_id, format!("__right/{right_name}"), &right);

        return Ok(AdhocDiffSummary {
            workspace_id: workspace_id.to_string(),
            mode: "files".into(),
            left_label: left_name.clone(),
            right_label: right_name.clone(),
            items: vec![DiffEntry {
                rel_path: format!("{left_name}  ⇄  {right_name}"),
                prev_rel_path: Some(left_name),
                change: ChangeKind::Modified,
                old_asset: old_e,
                new_asset: new_e,
            }],
        });
    }

    if left.is_dir() && right.is_dir() {
        let scan_l = scan_local_folder(workspace_id, &left)?;
        let scan_r = scan_local_folder(workspace_id, &right)?;

        let mut map_l: BTreeMap<String, AssetEntry> = BTreeMap::new();
        for mut e in scan_l.entries {
            let key = e.asset_ref.rel_path.clone();
            e.asset_ref.rel_path = format!("__left/{key}");
            map_l.insert(key, e);
        }
        let mut map_r: BTreeMap<String, AssetEntry> = BTreeMap::new();
        for mut e in scan_r.entries {
            let key = e.asset_ref.rel_path.clone();
            e.asset_ref.rel_path = format!("__right/{key}");
            map_r.insert(key, e);
        }

        let all_keys: BTreeSet<String> = map_l.keys().chain(map_r.keys()).cloned().collect();
        let mut items = Vec::new();
        for key in all_keys {
            match (map_l.remove(&key), map_r.remove(&key)) {
                (Some(old_e), Some(new_e)) => {
                    // Only surface files that differ in size, dimensions, or mtime (or identical if user wants full? surface changed first)
                    let changed = old_e.size_bytes != new_e.size_bytes
                        || old_e.width != new_e.width
                        || old_e.height != new_e.height
                        || old_e.modified_ms != new_e.modified_ms;
                    if changed {
                        items.push(DiffEntry {
                            rel_path: key,
                            prev_rel_path: None,
                            change: ChangeKind::Modified,
                            old_asset: Some(old_e),
                            new_asset: Some(new_e),
                        });
                    }
                }
                (None, Some(new_e)) => items.push(DiffEntry {
                    rel_path: key,
                    prev_rel_path: None,
                    change: ChangeKind::Added,
                    old_asset: None,
                    new_asset: Some(new_e),
                }),
                (Some(old_e), None) => items.push(DiffEntry {
                    rel_path: key,
                    prev_rel_path: None,
                    change: ChangeKind::Deleted,
                    old_asset: Some(old_e),
                    new_asset: None,
                }),
                (None, None) => {}
            }
        }

        let left_label = left
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "旧目录".into());
        let right_label = right
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "新目录".into());

        return Ok(AdhocDiffSummary {
            workspace_id: workspace_id.to_string(),
            mode: "folders".into(),
            left_label,
            right_label,
            items,
        });
    }

    Err(KernelError::InvalidArgument(
        "临时对比需要两侧同为文件或同为文件夹".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_local_directory_and_pairs_adhoc_folders() {
        let tmp = std::env::temp_dir().join("vexel_local_unit_test");
        let _ = fs::remove_dir_all(&tmp);
        let dir_a = tmp.join("v1");
        let dir_b = tmp.join("v2");
        fs::create_dir_all(dir_a.join("UI")).unwrap();
        fs::create_dir_all(dir_b.join("UI")).unwrap();
        fs::write(dir_a.join("UI/icon.txt"), "old").unwrap();
        fs::write(dir_a.join("UI/removed.txt"), "bye").unwrap();
        fs::write(dir_b.join("UI/icon.txt"), "new-longer-content").unwrap();
        fs::write(dir_b.join("UI/added.txt"), "hi").unwrap();

        let scan = scan_local_folder("ws1", &dir_a).unwrap();
        assert_eq!(scan.total_files, 2);
        assert_eq!(scan.directories, vec!["UI".to_string()]);

        let diff = build_adhoc_diff("adhoc1", &dir_a, &dir_b).unwrap();
        assert_eq!(diff.mode, "folders");
        assert_eq!(diff.items.len(), 3);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn skips_os_system_and_temp_files() {
        let tmp = std::env::temp_dir().join("vexel_local_skip_sys_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("sub")).unwrap();
        fs::write(tmp.join("Thumbs.db"), "win-thumb").unwrap();
        fs::write(tmp.join("sub/THUMBS.DB"), "win-thumb-upper").unwrap();
        fs::write(tmp.join("sub/ehthumbs.db"), "win-ehthumb").unwrap();
        fs::write(tmp.join("desktop.ini"), "[.ShellClassInfo]").unwrap();
        fs::write(tmp.join(".DS_Store"), "mac-ds").unwrap();
        fs::write(tmp.join("._hero.png"), "mac-fork").unwrap();
        fs::write(tmp.join("~$design.psd"), "lock").unwrap();
        fs::write(tmp.join(".hero.png.1234.vexel.tmp"), "tmp").unwrap();
        fs::write(tmp.join("download.crdownload"), "partial").unwrap();
        fs::write(tmp.join("archive.part"), "partial").unwrap();
        fs::write(tmp.join("hero.png"), "real").unwrap();
        fs::write(tmp.join("sub/icon.psd"), "real2").unwrap();

        let scan = scan_local_folder("ws_sys", &tmp).unwrap();
        let rels: Vec<&str> = scan
            .entries
            .iter()
            .map(|e| e.asset_ref.rel_path.as_str())
            .collect();
        assert_eq!(rels, vec!["hero.png", "sub/icon.psd"]);
        assert_eq!(scan.total_files, 2);

        let _ = fs::remove_dir_all(&tmp);
    }
}
