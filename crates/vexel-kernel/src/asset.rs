use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Unified asset locator decoupling downstream viewers/tools from NAS or CAS specifics.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssetLocator {
    /// Direct local filesystem path (zero-config Local Folder or Ad-hoc Drop).
    Disk {
        #[serde(rename = "absPath", alias = "abs_path")]
        abs_path: String,
    },
    /// Content-addressed blob inside a Snapshot/CAS vault.
    Cas {
        #[serde(rename = "vaultId", alias = "vault_id")]
        vault_id: String,
        sha256: String,
    },
    /// Virtual stream supplied by an external or specialized plugin.
    Virtual {
        #[serde(rename = "pluginId", alias = "plugin_id")]
        plugin_id: String,
        uri: String,
    },
}

/// Universal handle passed across every Vexel Viewer, Diff, Tool, and Workflow plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRef {
    #[serde(alias = "workspace_id")]
    pub workspace_id: String,
    #[serde(alias = "rel_path")]
    pub rel_path: String,
    #[serde(alias = "revision_id")]
    pub revision_id: Option<String>,
    #[serde(alias = "content_hash")]
    pub content_hash: Option<String>,
    pub locator: AssetLocator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Image,
    Psd,
    Spine,
    Font,
    Audio,
    Video,
    Text,
    Model3d,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetEntry {
    #[serde(alias = "asset_ref")]
    pub asset_ref: AssetRef,
    pub kind: AssetKind,
    #[serde(alias = "mime_type")]
    pub mime_type: String,
    #[serde(alias = "size_bytes")]
    pub size_bytes: u64,
    #[serde(alias = "modified_ms")]
    pub modified_ms: i64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(alias = "metadata_only")]
    pub metadata_only: bool,
    #[serde(default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Unified workspace abstraction: Local Folder, Ad-hoc Diff, NAS Vault, or future Git/P4V.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConfig {
    pub id: String,
    pub name: String,
    /// Identifies which SourceProvider plugin owns this workspace ("local" | "adhoc" | "nas" | ...).
    #[serde(alias = "source_kind")]
    pub source_kind: String,
    /// Optional attached snapshot/versioning provider ("snapshot" | "git" | ...).
    #[serde(alias = "version_provider")]
    pub version_provider: Option<String>,
    /// Plugin-specific configuration payload.
    #[serde(default)]
    pub settings: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHealth {
    pub online: bool,
    #[serde(alias = "latency_ms")]
    pub latency_ms: Option<u64>,
    pub message: Option<String>,
}

/// Deterministic content key for per-asset annotations/reviews: uses CAS SHA-256
/// when available, or a lightweight live-file fingerprint (`live:<size>:<mtime>`).
pub fn resolve_asset_review_hash(entry: &AssetEntry) -> String {
    if let Some(h) = entry.asset_ref.content_hash.as_deref() {
        if !h.is_empty() {
            return h.to_string();
        }
    }
    format!("live:{}:{}", entry.size_bytes, entry.modified_ms)
}
