use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use crate::asset::WorkspaceConfig;
use crate::error::{KernelError, KernelResult};
use crate::path::normalize_os_path;
use crate::registry::sanitize_rel_subpath;

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedWorkspaces {
    workspaces: Vec<WorkspaceConfig>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "lastActiveWorkspaceId"
    )]
    last_active_workspace_id: Option<String>,
}

/// Manages active Vexel workspaces (Local, Ad-hoc Diff, NAS, Git...) and safe root resolution.
pub struct WorkspaceStore {
    state_file: PathBuf,
    workspaces: RwLock<HashMap<String, WorkspaceConfig>>,
    last_active_workspace_id: RwLock<Option<String>>,
    root_canon_cache: RwLock<HashMap<String, PathBuf>>,
}

impl WorkspaceStore {
    pub fn open(data_dir: impl AsRef<Path>) -> KernelResult<Self> {
        let data_dir = data_dir.as_ref();
        fs::create_dir_all(data_dir)?;
        let state_file = data_dir.join("workspaces.json");
        let mut map = HashMap::new();
        let mut last_active = None;
        if state_file.exists() {
            if let Ok(raw) = fs::read_to_string(&state_file) {
                if let Ok(parsed) = serde_json::from_str::<PersistedWorkspaces>(&raw) {
                    for ws in parsed.workspaces {
                        map.insert(ws.id.clone(), ws);
                    }
                    last_active = parsed
                        .last_active_workspace_id
                        .filter(|id| map.contains_key(id));
                }
            }
        }
        Ok(Self {
            state_file,
            workspaces: RwLock::new(map),
            last_active_workspace_id: RwLock::new(last_active),
            root_canon_cache: RwLock::new(HashMap::new()),
        })
    }

    pub fn get_last_active(&self) -> KernelResult<Option<String>> {
        let active = self
            .last_active_workspace_id
            .read()
            .map_err(|_| KernelError::Internal("last_active lock poisoned".into()))?
            .clone();
        let Some(id) = active else {
            return Ok(None);
        };
        let map = self
            .workspaces
            .read()
            .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
        Ok(if map.contains_key(&id) { Some(id) } else { None })
    }

    pub fn set_last_active(&self, workspace_id: Option<&str>) -> KernelResult<()> {
        let next = match workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                let map = self
                    .workspaces
                    .read()
                    .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
                if !map.contains_key(id) {
                    return Err(KernelError::WorkspaceNotFound(id.to_string()));
                }
                Some(id.to_string())
            }
            None => None,
        };
        let changed = {
            let mut guard = self
                .last_active_workspace_id
                .write()
                .map_err(|_| KernelError::Internal("last_active lock poisoned".into()))?;
            if *guard == next {
                false
            } else {
                *guard = next;
                true
            }
        };
        if changed {
            self.persist()?;
        }
        Ok(())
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
        self.invalidate_root_cache(&ws.id);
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
        if let Ok(mut guard) = self.last_active_workspace_id.write() {
            if guard.as_deref() == Some(workspace_id) {
                *guard = None;
            }
        }
        self.invalidate_root_cache(workspace_id);
        self.persist()
    }

    pub fn rename(&self, workspace_id: &str, new_name: &str) -> KernelResult<WorkspaceConfig> {
        let trimmed = new_name.trim();
        if trimmed.is_empty() {
            return Err(KernelError::InvalidArgument(
                "工作区名称不能为空".into(),
            ));
        }
        let updated = {
            let mut map = self
                .workspaces
                .write()
                .map_err(|_| KernelError::Internal("workspaces lock poisoned".into()))?;
            let ws = map
                .get_mut(workspace_id)
                .ok_or_else(|| KernelError::WorkspaceNotFound(workspace_id.to_string()))?;
            ws.name = trimmed.to_string();
            ws.clone()
        };
        self.persist()?;
        Ok(updated)
    }

    fn invalidate_root_cache(&self, workspace_id: &str) {
        if let Ok(mut cache) = self.root_canon_cache.write() {
            let prefix = format!("{workspace_id}:");
            cache.retain(|k, _| !k.starts_with(&prefix));
        }
    }

    fn resolve_cached_root(&self, cache_key: &str, raw_root: &str) -> KernelResult<PathBuf> {
        if let Ok(cache) = self.root_canon_cache.read() {
            if let Some(hit) = cache.get(cache_key) {
                return Ok(hit.clone());
            }
        }
        let root_norm = normalize_os_path(raw_root);
        let canon = fs::canonicalize(&root_norm)?;
        if let Ok(mut cache) = self.root_canon_cache.write() {
            cache.insert(cache_key.to_string(), canon.clone());
        }
        Ok(canon)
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
            let side_canon =
                self.resolve_cached_root(&format!("{workspace_id}:{side_key}"), side_str)?;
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
        let root_canon = self.resolve_cached_root(&format!("{workspace_id}:root"), root_str)?;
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
        let last_active_workspace_id = self
            .last_active_workspace_id
            .read()
            .map_err(|_| KernelError::Internal("last_active lock poisoned".into()))?
            .clone()
            .filter(|id| list.iter().any(|w| w.id == *id));
        let payload = PersistedWorkspaces {
            workspaces: list,
            last_active_workspace_id,
        };
        let json = serde_json::to_string_pretty(&payload)
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        fs::write(&self.state_file, json)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::WorkspaceStore;
    use crate::asset::WorkspaceConfig;
    use serde_json::json;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn persists_and_restores_last_active_workspace_across_reopen() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "vexel-ws-active-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();

        let store = WorkspaceStore::open(&dir).unwrap();
        store
            .upsert(WorkspaceConfig {
                id: "local_aaa".into(),
                name: "First".into(),
                source_kind: "local".into(),
                version_provider: None,
                settings: json!({ "rootPath": dir }),
            })
            .unwrap();
        store
            .upsert(WorkspaceConfig {
                id: "nas_zzz".into(),
                name: "Second".into(),
                source_kind: "nas".into(),
                version_provider: None,
                settings: json!({ "rootPath": dir }),
            })
            .unwrap();

        assert_eq!(store.get_last_active().unwrap(), None);
        store.set_last_active(Some("nas_zzz")).unwrap();
        assert_eq!(store.get_last_active().unwrap().as_deref(), Some("nas_zzz"));
        assert!(store.set_last_active(Some("missing_ws")).is_err());

        // Reopen from disk and ensure lastActiveWorkspaceId survives restart
        let reopened = WorkspaceStore::open(&dir).unwrap();
        assert_eq!(
            reopened.get_last_active().unwrap().as_deref(),
            Some("nas_zzz")
        );

        // Removing the active workspace clears last_active_workspace_id
        reopened.remove("nas_zzz").unwrap();
        assert_eq!(reopened.get_last_active().unwrap(), None);

        let reopened2 = WorkspaceStore::open(&dir).unwrap();
        assert_eq!(reopened2.get_last_active().unwrap(), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
