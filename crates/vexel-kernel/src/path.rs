use std::path::{Path, PathBuf};

/// Normalizes a user-supplied filesystem / UNC / SMB path into an OS-safe path.
/// On Windows, translates UNC paths (`\\Server\Share\...`) into extended-length UNC
/// (`\\?\UNC\Server\Share\...`) and long drive paths (> 220 chars) into `\\?\C:\...`
/// so long paths and CJK folder names never fail.
pub fn normalize_os_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim().trim_matches('"');
    #[cfg(windows)]
    {
        let replaced = trimmed.replace('/', "\\");
        if replaced.starts_with(r"\\?\") {
            return PathBuf::from(replaced);
        }
        if let Some(unc_rest) = replaced.strip_prefix(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{unc_rest}"));
        }
        if replaced.len() >= 2 && replaced.as_bytes()[1] == b':' && replaced.len() > 220 {
            return PathBuf::from(format!(r"\\?\{replaced}"));
        }
        PathBuf::from(replaced)
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(trimmed)
    }
}

/// Strips Windows `\\?\` and `\\?\UNC\` extended-length prefixes back to clean display strings.
pub fn display_clean_os_path(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_display_roundtrip() {
        #[cfg(windows)]
        {
            let norm = normalize_os_path(r"\\art-nas\share\UI/Icons");
            assert_eq!(norm.to_string_lossy(), r"\\?\UNC\art-nas\share\UI\Icons");
            assert_eq!(display_clean_os_path(&norm), r"\\art-nas\share\UI\Icons");
        }
        let plain = normalize_os_path("  ./assets/ui  ");
        assert!(!plain.as_os_str().is_empty());
    }
}
