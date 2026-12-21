use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use vexel_kernel::StorageContributorReport;

use crate::VexelRuntime;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    pub current_data_dir: String,
    pub configured_data_dir: Option<String>,
    pub default_data_dir: String,
    pub env_override: Option<String>,
    pub restart_required: bool,
    pub media_cache_files: usize,
    pub media_cache_bytes: u64,
    pub db_bytes: u64,
    pub total_data_bytes: u64,
    pub contributors: Vec<StorageContributorReport>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDataDirResult {
    pub storage_info: StorageInfo,
    pub copied_files: usize,
    pub copied_bytes: u64,
    pub skipped_files: usize,
    pub restart_required: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearCacheReport {
    pub removed_files: usize,
    pub reclaimed_bytes: u64,
}

pub fn default_data_dir() -> PathBuf {
    directories::ProjectDirs::from("com", "vexel", "Vexel")
        .map(|d| d.data_local_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from(".vexel-data"))
}

pub fn resolve_data_dir() -> PathBuf {
    let default_dir = default_data_dir();
    vexel_kernel::resolve_data_dir_with_bootstrap(&default_dir)
}

fn normalize_cmp_path(p: &Path) -> String {
    let canon = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = canon.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        s.strip_prefix(r"\\?\")
            .unwrap_or(&s)
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.trim_end_matches('/').to_string()
    }
}

fn dir_stats_recursive(root: &Path) -> (usize, u64) {
    if !root.exists() {
        return (0, 0);
    }
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                stack.push(p);
            } else if ft.is_file() {
                files += 1;
                bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    (files, bytes)
}

fn copy_data_dir_safe(src_root: &Path, dst_root: &Path) -> Result<(usize, u64, usize), String> {
    let mut copied_files = 0usize;
    let mut copied_bytes = 0u64;
    let mut skipped_files = 0usize;

    let mut stack = vec![PathBuf::new()];
    while let Some(rel_dir) = stack.pop() {
        let cur_src = if rel_dir.as_os_str().is_empty() {
            src_root.to_path_buf()
        } else {
            src_root.join(&rel_dir)
        };
        let Ok(rd) = fs::read_dir(&cur_src) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let rel_child = if rel_dir.as_os_str().is_empty() {
                PathBuf::from(&name)
            } else {
                rel_dir.join(&name)
            };

            if ft.is_dir() {
                stack.push(rel_child);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            if name_str.ends_with("-wal")
                || name_str.ends_with("-shm")
                || name_str.ends_with("-journal")
                || name_str.ends_with(".tmp")
                || name_str.ends_with(".tmp.png")
            {
                continue;
            }

            let src_file = entry.path();
            let dst_file = dst_root.join(&rel_child);
            if let Some(parent) = dst_file.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建目标子目录失败 {}: {e}", parent.display()))?;
            }

            let src_len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let rel_norm = rel_child.to_string_lossy().replace('\\', "/");
            if rel_norm.starts_with("snapshots/objects/") {
                if let Ok(dst_meta) = fs::metadata(&dst_file) {
                    if dst_meta.is_file() && dst_meta.len() == src_len {
                        skipped_files += 1;
                        continue;
                    }
                }
            }

            fs::copy(&src_file, &dst_file).map_err(|e| {
                format!(
                    "复制数据文件失败 {} -> {}: {e}",
                    src_file.display(),
                    dst_file.display()
                )
            })?;
            copied_files += 1;
            copied_bytes += src_len;
        }
    }

    Ok((copied_files, copied_bytes, skipped_files))
}

impl VexelRuntime {
    pub fn storage_info(&self) -> Result<StorageInfo, String> {
        let current_data_dir = &self.ctx.data_dir;
        let default_dir = default_data_dir();
        let configured = vexel_kernel::read_bootstrap_data_dir(&default_dir);
        let env_override = std::env::var("VEXEL_DATA_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let next_effective = if let Some(ref env_d) = env_override {
            PathBuf::from(env_d)
        } else if let Some(ref cfg_d) = configured {
            cfg_d.clone()
        } else {
            default_dir.clone()
        };

        let restart_required =
            normalize_cmp_path(current_data_dir) != normalize_cmp_path(&next_effective);
        let (media_cache_files, media_cache_bytes) =
            dir_stats_recursive(&current_data_dir.join("media-cache"));

        let mut contributors = Vec::new();
        let mut contributors_disk_bytes = 0u64;
        let mut contributors_db_bytes = 0u64;
        for c in self.ctx.services.storage_contributors() {
            if let Ok(rep) = c.inspect_storage() {
                contributors_disk_bytes += rep.disk_bytes;
                contributors_db_bytes += rep.db_bytes;
                contributors.push(rep);
            }
        }
        let kv_db_bytes = fs::metadata(current_data_dir.join("plugin-kv.db"))
            .map(|m| m.len())
            .unwrap_or(0);
        let db_bytes = kv_db_bytes + contributors_db_bytes;
        let total_data_bytes = contributors_disk_bytes + media_cache_bytes + db_bytes;

        Ok(StorageInfo {
            current_data_dir: current_data_dir.to_string_lossy().to_string(),
            configured_data_dir: configured.map(|p| p.to_string_lossy().to_string()),
            default_data_dir: default_dir.to_string_lossy().to_string(),
            env_override,
            restart_required,
            media_cache_files,
            media_cache_bytes,
            db_bytes,
            total_data_bytes,
            contributors,
        })
    }

    pub fn set_data_dir(
        &self,
        new_dir: Option<String>,
        migrate_existing: bool,
    ) -> Result<SetDataDirResult, String> {
        let current_data_dir = &self.ctx.data_dir;
        let default_dir = default_data_dir();
        let custom_path: Option<PathBuf> = new_dir
            .map(|s| s.trim().trim_matches('"').to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        let effective_target = custom_path.clone().unwrap_or_else(|| default_dir.clone());
        fs::create_dir_all(&effective_target)
            .map_err(|e| format!("无法创建目标存储目录 {}: {e}", effective_target.display()))?;

        let probe = effective_target.join(format!(".vexel_write_probe_{}", std::process::id()));
        fs::write(&probe, b"ok")
            .map_err(|e| format!("目标目录不可写 {}: {e}", effective_target.display()))?;
        let _ = fs::remove_file(&probe);

        let cur_cmp = normalize_cmp_path(current_data_dir);
        let dst_cmp = normalize_cmp_path(&effective_target);

        let sep = if cfg!(windows) { "\\" } else { "/" };
        if cur_cmp != dst_cmp
            && (dst_cmp.starts_with(&format!("{cur_cmp}{sep}"))
                || cur_cmp.starts_with(&format!("{dst_cmp}{sep}")))
        {
            return Err("目标目录不能与当前数据目录互相嵌套，请选择独立的目录路径".into());
        }

        let (copied_files, copied_bytes, skipped_files) =
            if migrate_existing && cur_cmp != dst_cmp {
                self.checkpoint_all_wals();
                copy_data_dir_safe(current_data_dir, &effective_target)?
            } else {
                (0, 0, 0)
            };

        let persisted =
            if normalize_cmp_path(&effective_target) == normalize_cmp_path(&default_dir) {
                None
            } else {
                Some(effective_target.as_path())
            };
        vexel_kernel::write_bootstrap_data_dir(&default_dir, persisted)
            .map_err(|e| e.to_string())?;

        let storage_info = self.storage_info()?;
        let restart_required = storage_info.restart_required;
        Ok(SetDataDirResult {
            storage_info,
            copied_files,
            copied_bytes,
            skipped_files,
            restart_required,
        })
    }

    pub fn clear_media_cache(&self) -> ClearCacheReport {
        let cache_dir = self.ctx.data_dir.join("media-cache");
        let mut removed_files = 0usize;
        let mut reclaimed_bytes = 0u64;
        if cache_dir.exists() {
            let mut stack = vec![cache_dir];
            while let Some(dir) = stack.pop() {
                let Ok(rd) = fs::read_dir(&dir) else { continue };
                for entry in rd.flatten() {
                    let p = entry.path();
                    let Ok(ft) = entry.file_type() else { continue };
                    if ft.is_dir() {
                        stack.push(p);
                    } else if ft.is_file() {
                        let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                        if fs::remove_file(&p).is_ok() {
                            removed_files += 1;
                            reclaimed_bytes += sz;
                        }
                    }
                }
            }
        }
        ClearCacheReport {
            removed_files,
            reclaimed_bytes,
        }
    }
}
