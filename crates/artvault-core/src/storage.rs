use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::{Result, VaultError};
use crate::models::SourceCheckResult;

/// Normalize a user-supplied source directory path for reliable filesystem operations.
/// On Windows, translates UNC paths (`\\Server\Share\...`) into extended-length UNC (`\\?\UNC\Server\Share\...`)
/// to seamlessly handle long paths and Chinese directory names.
pub fn normalize_source_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim().trim_matches('"');
    #[cfg(windows)]
    {
        let replaced = trimmed.replace('/', "\\");
        if replaced.starts_with(r"\\?\") {
            return PathBuf::from(replaced);
        }
        if let Some(unc_rest) = replaced.strip_prefix(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{}", unc_rest));
        }
        if replaced.len() >= 2 && replaced.as_bytes()[1] == b':' && replaced.len() > 220 {
            return PathBuf::from(format!(r"\\?\{}", replaced));
        }
        PathBuf::from(replaced)
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(trimmed)
    }
}

/// Convert a displayable path back without `\\?\UNC\` noise for UI/JSON readability.
pub fn display_clean_path(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", rest);
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    s
}

/// Convert an absolute file path inside `root` into a normalized POSIX-style relative path (`a/b/c.png`).
pub fn to_rel_path(root: &Path, full: &Path) -> Result<String> {
    let rel = full.strip_prefix(root).map_err(|_| {
        VaultError::InvalidArgument(format!(
            "Path {:?} is not inside root {:?}",
            full, root
        ))
    })?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        parts.push(comp.as_os_str().to_string_lossy().to_string());
    }
    Ok(parts.join("/"))
}

pub fn check_source_accessible(raw_path: &str) -> SourceCheckResult {
    let norm = normalize_source_path(raw_path);
    let clean = display_clean_path(&norm);
    match fs::metadata(&norm) {
        Ok(meta) => {
            if !meta.is_dir() {
                return SourceCheckResult {
                    accessible: false,
                    is_dir: false,
                    normalized_path: clean,
                    sample_entries: 0,
                    error: Some("目标路径存在，但不是文件夹".into()),
                };
            }
            match fs::read_dir(&norm) {
                Ok(rd) => {
                    let count = rd.take(50).count();
                    SourceCheckResult {
                        accessible: true,
                        is_dir: true,
                        normalized_path: clean,
                        sample_entries: count,
                        error: None,
                    }
                }
                Err(e) => SourceCheckResult {
                    accessible: false,
                    is_dir: true,
                    normalized_path: clean,
                    sample_entries: 0,
                    error: Some(format!("无法读取目录内容: {}", e)),
                },
            }
        }
        Err(e) => SourceCheckResult {
            accessible: false,
            is_dir: false,
            normalized_path: clean,
            sample_entries: 0,
            error: Some(format!("无法访问源目录: {}", e)),
        },
    }
}

pub fn ensure_vault_dirs(vault_root: &Path) -> Result<()> {
    fs::create_dir_all(vault_root)?;
    fs::create_dir_all(vault_root.join("objects"))?;
    fs::create_dir_all(vault_root.join("thumbs"))?;
    fs::create_dir_all(vault_root.join("previews"))?;
    fs::create_dir_all(vault_root.join("reports"))?;
    Ok(())
}

/// Produce a URL-safe and Windows-filename-safe 64-char hex cache key for any blob identifier
/// (normal 64-char SHA-256 passes through unchanged; synthetic `meta:...` fingerprints are hashed).
pub fn blob_cache_key(sha256_or_fp: &str) -> String {
    if sha256_or_fp.len() == 64 && sha256_or_fp.chars().all(|c| c.is_ascii_hexdigit()) {
        sha256_or_fp.to_string()
    } else {
        let mut hasher = Sha256::new();
        hasher.update(sha256_or_fp.as_bytes());
        hex::encode(hasher.finalize())
    }
}

pub fn blob_path(vault_root: &Path, sha256: &str) -> PathBuf {
    let bucket = if sha256.len() >= 2 { &sha256[0..2] } else { "00" };
    vault_root.join("objects").join(bucket).join(sha256)
}

pub fn thumb_path(vault_root: &Path, sha256_or_key: &str) -> PathBuf {
    let key = blob_cache_key(sha256_or_key);
    let bucket = &key[0..2];
    vault_root
        .join("thumbs")
        .join(bucket)
        .join(format!("{}.png", key))
}

pub fn preview_path(vault_root: &Path, sha256_or_key: &str) -> PathBuf {
    let key = blob_cache_key(sha256_or_key);
    let bucket = &key[0..2];
    vault_root
        .join("previews")
        .join(bucket)
        .join(format!("{}.png", key))
}

pub fn preview_path_jpg(vault_root: &Path, sha256_or_key: &str) -> PathBuf {
    let key = blob_cache_key(sha256_or_key);
    let bucket = &key[0..2];
    vault_root
        .join("previews")
        .join(bucket)
        .join(format!("{}.jpg", key))
}

/// Locate an existing rendered preview on disk, preferring `.jpg` (compact opaque previews) or `.png`.
pub fn existing_preview_path(vault_root: &Path, sha256_or_key: &str) -> Option<PathBuf> {
    let jpg = preview_path_jpg(vault_root, sha256_or_key);
    if jpg.is_file() {
        return Some(jpg);
    }
    let png = preview_path(vault_root, sha256_or_key);
    if png.is_file() {
        return Some(png);
    }
    None
}

pub fn hash_file_sha256(path: &Path) -> Result<String> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Copy a file into CAS atomically if the blob does not yet exist.
/// Returns `true` if the blob was newly written, `false` if deduplicated.
pub fn store_blob_if_missing(vault_root: &Path, src: &Path, sha256: &str) -> Result<bool> {
    let dest = blob_path(vault_root, sha256);
    if dest.exists() {
        return Ok(false);
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!("{}.{}.tmp", sha256, uuid::Uuid::new_v4());
    let tmp_path = dest.with_file_name(tmp_name);
    if let Err(e) = fs::copy(src, &tmp_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e.into());
    }
    match fs::rename(&tmp_path, &dest) {
        Ok(_) => Ok(true),
        Err(e) => {
            // Concurrent writer may have already placed the immutable blob
            if dest.exists() {
                let _ = fs::remove_file(&tmp_path);
                Ok(false)
            } else {
                let _ = fs::remove_file(&tmp_path);
                Err(e.into())
            }
        }
    }
}

/// Safely export a CAS blob to a target file path using a clean copy (never exposing CAS originals).
pub fn export_blob_copy(vault_root: &Path, sha256: &str, dest: &Path) -> Result<u64> {
    let src = blob_path(vault_root, sha256);
    if !src.exists() {
        return Err(VaultError::NotFound(format!("CAS blob missing: {}", sha256)));
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = fs::copy(&src, dest)?;
    Ok(bytes)
}

pub fn dir_size_bytes(dir: &Path) -> u64 {
    if !dir.exists() {
        return 0;
    }
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

/// Sweep orphaned files and leftover `.tmp` files under a sharded directory (`objects/`, `thumbs/`, `previews/`).
/// Returns `(removed_orphans, removed_tmps, freed_bytes)`.
pub fn sweep_orphaned_files(
    dir: &Path,
    valid_keys: &HashSet<String>,
    strip_extension: bool,
    dry_run: bool,
) -> Result<(usize, usize, u64)> {
    if !dir.exists() {
        return Ok((0, 0, 0));
    }
    let mut removed_orphans = 0usize;
    let mut removed_tmps = 0usize;
    let mut freed_bytes = 0u64;

    for entry in walkdir::WalkDir::new(dir).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let fname = match path.file_name().and_then(|s| s.to_str()) {
            Some(f) => f,
            None => continue,
        };
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);

        if fname.ends_with(".tmp") {
            removed_tmps += 1;
            freed_bytes = freed_bytes.saturating_add(size);
            if !dry_run {
                let _ = fs::remove_file(path);
            }
            continue;
        }

        let key = if strip_extension {
            path.file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(fname)
        } else {
            fname
        };

        if !valid_keys.contains(key) {
            removed_orphans += 1;
            freed_bytes = freed_bytes.saturating_add(size);
            if !dry_run {
                let _ = fs::remove_file(path);
            }
        }
    }

    Ok((removed_orphans, removed_tmps, freed_bytes))
}
