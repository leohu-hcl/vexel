use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{KernelError, KernelResult};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapConfig {
    #[serde(default)]
    data_dir: Option<String>,
    #[serde(default)]
    locale: Option<String>,
}

/// Anchored sibling file next to the OS default `data/` directory (e.g.
/// `%LOCALAPPDATA%\vexel\Vexel\bootstrap.json`) so custom vault paths and host
/// preferences persist cleanly across desktop & CLI without colliding with migrated
/// data directories.
pub fn bootstrap_config_path(default_data_dir: &Path) -> PathBuf {
    default_data_dir
        .parent()
        .unwrap_or(default_data_dir)
        .join("bootstrap.json")
}

fn read_bootstrap_config(default_data_dir: &Path) -> BootstrapConfig {
    let cfg_path = bootstrap_config_path(default_data_dir);
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return BootstrapConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_bootstrap_config(default_data_dir: &Path, cfg: &BootstrapConfig) -> KernelResult<()> {
    let cfg_path = bootstrap_config_path(default_data_dir);
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| KernelError::Internal(format!("序列化 bootstrap.json 失败: {e}")))?;
    fs::write(&cfg_path, json)?;
    Ok(())
}

pub fn read_bootstrap_data_dir(default_data_dir: &Path) -> Option<PathBuf> {
    read_bootstrap_config(default_data_dir)
        .data_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub fn write_bootstrap_data_dir(
    default_data_dir: &Path,
    custom_dir: Option<&Path>,
) -> KernelResult<()> {
    let mut cfg = read_bootstrap_config(default_data_dir);
    cfg.data_dir = custom_dir
        .map(|p| p.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty());
    write_bootstrap_config(default_data_dir, &cfg)
}

/// Normalizes a user locale preference string (`"system"`, `"zh-CN"`, `"en"`, etc.).
pub fn normalize_locale_preference(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.replace('_', "-").to_ascii_lowercase();
    if lower == "system" || lower == "auto" {
        return Some("system".to_string());
    }
    if lower == "zh" || lower == "zh-cn" || lower == "zh-hans" || lower == "zh-hans-cn" || lower == "zh-sg" {
        return Some("zh-CN".to_string());
    }
    if lower == "en" || lower.starts_with("en-") {
        return Some("en".to_string());
    }
    // Preserve other valid BCP-47-like tags for forward extensibility (e.g. ja, ko, zh-TW).
    let valid = trimmed.len() <= 32
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return None;
    }
    let parts: Vec<String> = trimmed
        .replace('_', "-")
        .split('-')
        .filter(|s| !s.is_empty())
        .enumerate()
        .map(|(i, seg)| {
            if i == 0 {
                seg.to_ascii_lowercase()
            } else if seg.len() == 2 {
                seg.to_ascii_uppercase()
            } else if seg.len() == 4 {
                let mut ch = seg.chars();
                match ch.next() {
                    Some(first) => format!("{}{}", first.to_ascii_uppercase(), ch.as_str().to_ascii_lowercase()),
                    None => String::new(),
                }
            } else {
                seg.to_ascii_lowercase()
            }
        })
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("-"))
    }
}

/// Maps a preference (`"system"` or explicit tag) + optional OS/browser locale hint
/// to one of Vexel's currently supported host locales (`"zh-CN"` | `"en"`).
pub fn resolve_effective_locale(preference: &str, system_hint: Option<&str>) -> String {
    let norm_pref = normalize_locale_preference(preference).unwrap_or_else(|| "system".into());
    let candidate = if norm_pref == "system" {
        system_hint
            .and_then(normalize_locale_preference)
            .filter(|s| s != "system")
            .or_else(detect_os_locale_env)
            .unwrap_or_else(|| "zh-CN".to_string())
    } else {
        norm_pref
    };

    let lower = candidate.to_ascii_lowercase();
    if lower == "zh" || lower.starts_with("zh-") {
        "zh-CN".to_string()
    } else if lower == "en" || lower.starts_with("en-") {
        "en".to_string()
    } else {
        "en".to_string()
    }
}

fn detect_os_locale_env() -> Option<String> {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(var) {
            let base = val.split('.').next().unwrap_or(&val);
            if let Some(norm) = normalize_locale_preference(base) {
                if norm != "system" {
                    return Some(norm);
                }
            }
        }
    }
    None
}

pub fn read_bootstrap_locale(default_data_dir: &Path) -> Option<String> {
    read_bootstrap_config(default_data_dir)
        .locale
        .as_deref()
        .and_then(normalize_locale_preference)
}

pub fn write_bootstrap_locale(
    default_data_dir: &Path,
    locale: Option<&str>,
) -> KernelResult<()> {
    let mut cfg = read_bootstrap_config(default_data_dir);
    cfg.locale = match locale {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                let norm = normalize_locale_preference(trimmed).ok_or_else(|| {
                    KernelError::InvalidArgument(format!("invalid locale preference '{raw}'"))
                })?;
                Some(norm)
            }
        }
        None => None,
    };
    write_bootstrap_config(default_data_dir, &cfg)
}

/// Resolves the effective locale preference in priority order:
/// 1. `VEXEL_LOCALE` environment variable
/// 2. `bootstrap.json` `locale` configured via desktop settings
/// 3. `"system"`
pub fn resolve_locale_preference_with_bootstrap(default_data_dir: &Path) -> String {
    if let Ok(custom) = std::env::var("VEXEL_LOCALE") {
        if let Some(norm) = normalize_locale_preference(&custom) {
            return norm;
        }
    }
    if let Some(saved) = read_bootstrap_locale(default_data_dir) {
        return saved;
    }
    "system".to_string()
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

        // Locale and dataDir updates must not clobber each other.
        write_bootstrap_locale(&default_dir, Some("en-US")).unwrap();
        assert_eq!(read_bootstrap_locale(&default_dir).as_deref(), Some("en"));
        assert_eq!(
            read_bootstrap_data_dir(&default_dir),
            Some(custom_dir.clone())
        );

        write_bootstrap_data_dir(&default_dir, None).unwrap();
        assert_eq!(read_bootstrap_data_dir(&default_dir), None);
        assert_eq!(read_bootstrap_locale(&default_dir).as_deref(), Some("en"));

        write_bootstrap_locale(&default_dir, Some("system")).unwrap();
        assert_eq!(read_bootstrap_locale(&default_dir).as_deref(), Some("system"));
        assert_eq!(resolve_effective_locale("system", Some("en-US")), "en");
        assert_eq!(resolve_effective_locale("system", Some("zh-CN")), "zh-CN");
        assert_eq!(resolve_effective_locale("zh-Hans", Some("en-US")), "zh-CN");

        let _ = fs::remove_dir_all(&root);
    }
}
