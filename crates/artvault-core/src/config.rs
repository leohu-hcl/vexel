use std::fs;
use std::path::{Path, PathBuf};

use directories::ProjectDirs;

use crate::error::{Result, VaultError};
use crate::models::GlobalConfig;

pub fn config_dir() -> Result<PathBuf> {
    if let Ok(home) = std::env::var("ARTVAULT_HOME") {
        if !home.trim().is_empty() {
            return Ok(PathBuf::from(home));
        }
    }
    let dirs = ProjectDirs::from("com", "artvault", "ArtVault")
        .ok_or_else(|| VaultError::Internal("Cannot determine OS config directory".into()))?;
    Ok(dirs.config_dir().to_path_buf())
}

pub fn config_file_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("config.json"))
}

pub fn load_global_config() -> Result<GlobalConfig> {
    let path = config_file_path()?;
    if !path.exists() {
        return Ok(GlobalConfig::default());
    }
    let content = fs::read_to_string(&path)?;
    let cfg: GlobalConfig = serde_json::from_str(&content)?;
    Ok(cfg)
}

pub fn save_global_config(cfg: &GlobalConfig) -> Result<()> {
    let dir = config_dir()?;
    fs::create_dir_all(&dir)?;
    let path = dir.join("config.json");
    let json = serde_json::to_string_pretty(cfg)?;
    let tmp = dir.join("config.json.tmp");
    fs::write(&tmp, json)?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

pub fn resolve_vault_root(explicit: Option<&Path>) -> Result<PathBuf> {
    if let Some(p) = explicit {
        return Ok(p.to_path_buf());
    }
    if let Ok(root) = std::env::var("ARTVAULT_ROOT") {
        if !root.trim().is_empty() {
            return Ok(PathBuf::from(root));
        }
    }
    let cfg = load_global_config()?;
    if let Some(root) = cfg.vault_root {
        if !root.trim().is_empty() {
            return Ok(PathBuf::from(root));
        }
    }
    Err(VaultError::NotConfigured(
        "本地仓库根目录尚未配置，请先在设置中指定存储目录或传入 --vault 参数".into(),
    ))
}

pub fn default_suggested_vault_root() -> PathBuf {
    #[cfg(windows)]
    {
        // Prefer D:\ArtVaultData if D:\ exists, otherwise user data dir
        let d_drive = Path::new("D:\\");
        if d_drive.exists() {
            return PathBuf::from("D:\\ArtVaultData");
        }
    }
    if let Some(dirs) = ProjectDirs::from("com", "artvault", "ArtVault") {
        return dirs.data_local_dir().join("vault");
    }
    PathBuf::from("ArtVaultData")
}
