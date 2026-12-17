use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use crate::asset::WorkspaceConfig;
use crate::error::{KernelError, KernelResult};
use crate::registry::sanitize_rel_subpath;

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedWorkspaces {
    workspaces: Vec<WorkspaceConfig>,
}

/// Manages active Vexel workspaces (Local, Ad-hoc Diff, NAS, Git...) and safe root resolution.
pub struct WorkspaceStore {
    state_file: PathBuf,
    workspaces: RwLock<HashMap<String, WorkspaceConfig>>,
}

impl WorkspaceStore {
    pub fn open(data_dir: impl AsRef<Path>) -> KernelResult<Self> {
        let data_dir = data_dir.as_ref();
        fs::create_dir_all(data_dir)?;
        let state_file = data_dir.join("workspaces.json");
        let mut map = HashMap::new();
        if state_file.exists() {
            if let Ok(raw) = fs::read_to_string(&state_file) {
                if let Ok(parsed) = serde_json::from_str::<PersistedWorkspaces>(&raw) {
                    for ws in parsed.workspaces {
                        map.insert(ws.id.clone(), ws);
                    }
                }
            }
        }
        Ok(Self {
            state_file,
            workspaces: RwLock::new(map),
        })
    }

    pub fn list(&self) -> KernelResult<Vec<WorkspaceConfig>> {
        let map = self
            .workspaces
            .read()
            .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
        let mut items: Vec<WorkspaceConfig> = map.values().cloned().collect();
        items.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(items)
    }

    pub fn get(&self, workspace_id: &str) -> KernelResult<WorkspaceConfig> {
        let map = self
            .workspaces
            .read()
            .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
        map.get(workspace_id)
            .cloned()
            .ok_or_else(|| KernelError::WorkspaceNotFound(workspace_id.to_string()))
    }

    pub fn upsert(&self, ws: WorkspaceConfig) -> KernelResult<WorkspaceConfig> {
        if ws.id.trim().is_empty() || ws.name.trim().is_empty() {
            return Err(KernelError::InvalidArgument(
                "workspace id and name cannot be empty".into(),
            ));
        }
        {
            let mut map = self
                .workspaces
                .write()
                .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
            map.insert(ws.id.clone(), ws.clone());
        }
        self.persist()?;
        Ok(ws)
    }

    pub fn remove(&self, workspace_id: &str) -> KernelResult<()> {
        {
            let mut map = self
                .workspaces
                .write()
                .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
            map.remove(workspace_id);
        }
        self.persist()
    }

    /// Resolve a workspace-relative path safely, guaranteeing canonical containment inside workspace root
    /// (supports standard `rootPath` workspaces as well as `__left/` and `__right/` ad-hoc diff roots).
    pub fn resolve_scoped_path(&self, workspace_id: &str, rel_path: &str) -> KernelResult<PathBuf> {
        let ws = self.get(workspace_id)?;
        let normalized = rel_path.replace('\\', "/");

        if ws.source_kind == "adhoc" {
            let (side_key, sub) = if let Some(rest) = normalized.strip_prefix("__left/") {
                ("leftPath", rest)
            } else if let Some(rest) = normalized.strip_prefix("__right/") {
                ("rightPath", rest)
            } else {
                return Err(KernelError::InvalidArgument(format!(
                    "adhoc workspace path must start with '__left/' or '__right/': '{rel_path}'"
                )));
            };
            let side_str = ws
                .settings
                .get(side_key)
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::InvalidArgument(format!(
                        "adhoc workspace '{workspace_id}' missing '{side_key}'"
                    ))
                })?;
            let side_canon = fs::canonicalize(side_str)?;
            if side_canon.is_file() {
                return Ok(side_canon);
            }
            let safe_sub = sanitize_rel_subpath(sub)?;
            let target = fs::canonicalize(side_canon.join(safe_sub))
                .map_err(|_| KernelError::AssetNotFound(rel_path.to_string()))?;
            if !target.starts_with(&side_canon) {
                return Err(KernelError::InvalidArgument(
                    "path escapes adhoc workspace root".into(),
                ));
            }
            return Ok(target);
        }

        let root_str = ws
            .settings
            .get("rootPath")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                KernelError::InvalidArgument(format!(
                    "workspace '{workspace_id}' has no 'rootPath' configured"
                ))
            })?;
        let root_norm = normalize_root_path(root_str);
        let root_canon = fs::canonicalize(&root_norm)?;
        let target = if normalized.trim().is_empty() || normalized == "." {
            root_canon.clone()
        } else {
            let safe_rel = sanitize_rel_subpath(&normalized)?;
            fs::canonicalize(root_canon.join(safe_rel))
                .map_err(|_| KernelError::AssetNotFound(rel_path.to_string()))?
        };
        if !target.starts_with(&root_canon) {
            return Err(KernelError::InvalidArgument(
                "path escapes registered workspace root".into(),
            ));
        }
        Ok(target)
    }

    fn persist(&self) -> KernelResult<()> {
        let list = self.list()?;
        let payload = PersistedWorkspaces { workspaces: list };
        let json = serde_json::to_string_pretty(&payload)
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        fs::write(&self.state_file, json)?;
        Ok(())
    }
}

fn normalize_root_path(raw: &str) -> PathBuf {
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
        PathBuf::from(replaced)
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(trimmed)
    }
}
