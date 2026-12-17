use std::fs;
use std::io::Read;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use image::ImageReader;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use vexel_kernel::{
    Capability, CapabilityGatekeeper, KernelError, KernelResult, WorkspaceStore,
};

use crate::kv::PluginKvStore;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedDirEntry {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageProbeResult {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvKeyReq {
    key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvSetReq {
    key: String,
    value: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopedPathReq {
    workspace_id: String,
    #[serde(default)]
    rel_path: String,
}

/// Single capability-enforced Rust gateway for all frontend plugin primitive calls.
pub struct PrimitiveDispatcher {
    gatekeeper: Arc<CapabilityGatekeeper>,
    workspaces: Arc<WorkspaceStore>,
    kv: Arc<PluginKvStore>,
}

impl PrimitiveDispatcher {
    pub fn new(
        gatekeeper: Arc<CapabilityGatekeeper>,
        workspaces: Arc<WorkspaceStore>,
        kv: Arc<PluginKvStore>,
    ) -> Self {
        Self {
            gatekeeper,
            workspaces,
            kv,
        }
    }

    pub fn dispatch(
        &self,
        plugin_id: &str,
        namespace: &str,
        action: &str,
        payload: Value,
    ) -> KernelResult<Value> {
        match (namespace, action) {
            ("kv", "get") => {
                self.gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let req: KvKeyReq = serde_json::from_value(payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                Ok(self.kv.get(plugin_id, &req.key)?.unwrap_or(Value::Null))
            }
            ("kv", "set") => {
                self.gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let req: KvSetReq = serde_json::from_value(payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                self.kv.set(plugin_id, &req.key, &req.value)?;
                Ok(json!({ "ok": true }))
            }
            ("kv", "delete") => {
                self.gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let req: KvKeyReq = serde_json::from_value(payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let deleted = self.kv.delete(plugin_id, &req.key)?;
                Ok(json!({ "deleted": deleted }))
            }
            ("kv", "listKeys") => {
                self.gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let keys = self.kv.list_keys(plugin_id)?;
                Ok(json!({ "keys": keys }))
            }
            ("fs", "listDir") => {
                self.gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let req: ScopedPathReq = serde_json::from_value(payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let dir = self
                    .workspaces
                    .resolve_scoped_path(&req.workspace_id, &req.rel_path)?;
                let base_prefix = req.rel_path.trim().trim_matches('/').replace('\\', "/");
                let mut entries = Vec::new();
                for item in fs::read_dir(&dir)? {
                    let item = item?;
                    let meta = item.metadata()?;
                    let name = item.file_name().to_string_lossy().to_string();
                    let rel_path = if base_prefix.is_empty() {
                        name.clone()
                    } else {
                        format!("{base_prefix}/{name}")
                    };
                    let modified_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    entries.push(ScopedDirEntry {
                        name,
                        rel_path,
                        is_dir: meta.is_dir(),
                        size_bytes: if meta.is_dir() { 0 } else { meta.len() },
                        modified_ms,
                    });
                }
                entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
                serde_json::to_value(entries).map_err(|e| KernelError::Internal(e.to_string()))
            }
            ("fs", "readText") => {
                self.gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let req: ScopedPathReq = serde_json::from_value(payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let target = self
                    .workspaces
                    .resolve_scoped_path(&req.workspace_id, &req.rel_path)?;
                let meta = fs::metadata(&target)?;
                if meta.len() > 4 * 1024 * 1024 {
                    return Err(KernelError::InvalidArgument(
                        "readText limited to files <= 4 MB".into(),
                    ));
                }
                let text = fs::read_to_string(&target)?;
                Ok(json!({ "text": text, "sizeBytes": meta.len() }))
            }
            ("image", "probe") => {
                self.gatekeeper
                    .require(plugin_id, Capability::ImagePrimitives)?;
                let req: ScopedPathReq = serde_json::from_value(payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let target = self
                    .workspaces
                    .resolve_scoped_path(&req.workspace_id, &req.rel_path)?;
                let meta = fs::metadata(&target)?;

                let reader = ImageReader::open(&target)?
                    .with_guessed_format()
                    .map_err(KernelError::Io)?;
                let fmt = reader
                    .format()
                    .map(|f| format!("{f:?}").to_lowercase())
                    .unwrap_or_else(|| "unknown".into());
                let (width, height) = reader
                    .into_dimensions()
                    .map_err(|e| KernelError::InvalidArgument(format!("image probe error: {e}")))?;

                let mut f = fs::File::open(&target)?;
                let mut hasher = Sha256::new();
                let mut buf = [0u8; 64 * 1024];
                loop {
                    let n = f.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    hasher.update(&buf[..n]);
                }
                let sha256 = hex::encode(hasher.finalize());

                serde_json::to_value(ImageProbeResult {
                    width,
                    height,
                    format: fmt,
                    size_bytes: meta.len(),
                    sha256,
                })
                .map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown primitive '{namespace}.{action}'"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use vexel_kernel::{ContributionPoints, PluginManifest, PluginTier, WorkspaceConfig, CURRENT_PLUGIN_API_VERSION};

    fn test_manifest(id: &str, caps: Vec<Capability>) -> PluginManifest {
        PluginManifest {
            id: id.into(),
            name: id.into(),
            version: "1.0.0".into(),
            api_version: CURRENT_PLUGIN_API_VERSION.into(),
            tier: PluginTier::ExternalEsm,
            author: "test".into(),
            description: String::new(),
            frontend: None,
            backend: None,
            activation_events: vec![],
            capabilities: caps,
            contributes: ContributionPoints::default(),
        }
    }

    #[test]
    fn enforces_permissions_path_scoping_and_kv_isolation() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_prim_test_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(3)
        ));
        let ws_root = tmp.join("ws");
        let outside = tmp.join("secret.txt");
        fs::create_dir_all(&ws_root).unwrap();
        fs::write(ws_root.join("hello.txt"), "world").unwrap();
        fs::write(&outside, "top-secret").unwrap();

        let gate = Arc::new(CapabilityGatekeeper::new());
        let ws_store = Arc::new(WorkspaceStore::open(tmp.join("data")).unwrap());
        ws_store
            .upsert(WorkspaceConfig {
                id: "local_1".into(),
                name: "Local".into(),
                source_kind: "local".into(),
                version_provider: None,
                settings: json!({ "rootPath": ws_root.to_string_lossy() }),
            })
            .unwrap();
        let kv = Arc::new(PluginKvStore::open(tmp.join("data/kv.db")).unwrap());
        let dispatcher = PrimitiveDispatcher::new(gate.clone(), ws_store, kv);

        let p_a = test_manifest(
            "com.ext.a",
            vec![Capability::StoragePluginKv, Capability::FsWorkspaceRead],
        );
        let p_b = test_manifest("com.ext.b", vec![Capability::StoragePluginKv]);

        gate.register_plugin(
            &p_a,
            true,
            &[Capability::StoragePluginKv, Capability::FsWorkspaceRead],
        )
        .unwrap();
        gate.register_plugin(&p_b, true, &[Capability::StoragePluginKv])
            .unwrap();

        // 1. KV isolation between plugin A and plugin B
        dispatcher
            .dispatch("com.ext.a", "kv", "set", json!({ "key": "token", "value": "alpha" }))
            .unwrap();
        assert_eq!(
            dispatcher
                .dispatch("com.ext.a", "kv", "get", json!({ "key": "token" }))
                .unwrap(),
            json!("alpha")
        );
        assert_eq!(
            dispatcher
                .dispatch("com.ext.b", "kv", "get", json!({ "key": "token" }))
                .unwrap(),
            Value::Null
        );

        // 2. Unauthorized fs read denied for plugin B
        assert!(matches!(
            dispatcher.dispatch(
                "com.ext.b",
                "fs",
                "readText",
                json!({ "workspaceId": "local_1", "relPath": "hello.txt" })
            ),
            Err(KernelError::PermissionDenied { .. })
        ));

        // 3. Authorized fs read succeeds inside workspace, rejects traversal outside
        let ok = dispatcher
            .dispatch(
                "com.ext.a",
                "fs",
                "readText",
                json!({ "workspaceId": "local_1", "relPath": "hello.txt" }),
            )
            .unwrap();
        assert_eq!(ok["text"], json!("world"));

        assert!(dispatcher
            .dispatch(
                "com.ext.a",
                "fs",
                "readText",
                json!({ "workspaceId": "local_1", "relPath": "../secret.txt" })
            )
            .is_err());

        let _ = fs::remove_dir_all(&tmp);
    }
}
