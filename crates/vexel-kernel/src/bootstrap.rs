use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{KernelError, KernelResult};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapConfig {
    #[serde(default)]
    data_dir: Option<String>,
}

/// Anchored sibling file next to the OS default `data/` directory (e.g.
/// `%LOCALAPPDATA%\vexel\Vexel\bootstrap.json`) so custom vault paths persist cleanly
/// across desktop & CLI without colliding with migrated data directories.
pub fn bootstrap_config_path(default_data_dir: &Path) -> PathBuf {
    default_data_dir
        .parent()
        .unwrap_or(default_data_dir)
        .join("bootstrap.json")
}

pub fn read_bootstrap_data_dir(default_data_dir: &Path) -> Option<PathBuf> {
    let cfg_path = bootstrap_config_path(default_data_dir);
    let raw = fs::read_to_string(&cfg_path).ok()?;
    let parsed: BootstrapConfig = serde_json::from_str(&raw).ok()?;
    parsed
        .data_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub fn write_bootstrap_data_dir(
    default_data_dir: &Path,
    custom_dir: Option<&Path>,
) -> KernelResult<()> {
    let cfg_path = bootstrap_config_path(default_data_dir);
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let normalized = custom_dir
        .map(|p| p.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());
    let payload = BootstrapConfig {
        data_dir: normalized,
    };
    let json = serde_json::to_string_pretty(&payload)
        .map_err(|e| KernelError::Internal(format!("序列化 bootstrap.json 失败: {e}")))?;
    fs::write(&cfg_path, json)?;
    Ok(())
}

/// Resolves the effective Vexel data directory in priority order:
/// 1. `VEXEL_DATA_DIR` environment variable
/// 2. `bootstrap.json` custom `dataDir` configured via desktop settings
/// 3. OS default local data directory
pub fn resolve_data_dir_with_bootstrap(default_data_dir: &Path) -> PathBuf {
    if let Ok(custom) = std::env::var("VEXEL_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(cfg_dir) = read_bootstrap_data_dir(default_data_dir) {
        return cfg_dir;
    }
    default_data_dir.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_data_dir_roundtrip_and_reset() {
        let root = std::env::temp_dir().join(format!(
            "vexel_bootstrap_test_{}",
            std::process::id()
        ));
        let default_dir = root.join("data");
        let custom_dir = root.join("custom_vault");
        let _ = fs::remove_dir_all(&root);

        assert_eq!(read_bootstrap_data_dir(&default_dir), None);
        write_bootstrap_data_dir(&default_dir, Some(&custom_dir)).unwrap();
        assert_eq!(
            read_bootstrap_data_dir(&default_dir),
            Some(custom_dir.clone())
        );

        write_bootstrap_data_dir(&default_dir, None).unwrap();
        assert_eq!(read_bootstrap_data_dir(&default_dir), None);

        let _ = fs::remove_dir_all(&root);
    }
}
