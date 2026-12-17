use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Unified asset locator decoupling downstream viewers/tools from NAS or CAS specifics.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssetLocator {
    /// Direct local filesystem path (zero-config Local Folder or Ad-hoc Drop).
    Disk { abs_path: String },
    /// Content-addressed blob inside a Snapshot/CAS vault.
    Cas { vault_id: String, sha256: String },
    /// Virtual stream supplied by an external or specialized plugin.
    Virtual { plugin_id: String, uri: String },
}

/// Universal handle passed across every Vexel Viewer, Diff, Tool, and Workflow plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetRef {
    pub workspace_id: String,
    pub rel_path: String,
    pub revision_id: Option<String>,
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
pub struct AssetEntry {
    pub asset_ref: AssetRef,
    pub kind: AssetKind,
    pub mime_type: String,
    pub size_bytes: u64,
    pub modified_ms: i64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub metadata_only: bool,
    #[serde(default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Unified workspace abstraction: Local Folder, Ad-hoc Diff, NAS Vault, or future Git/P4V.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceConfig {
    pub id: String,
    pub name: String,
    /// Identifies which SourceProvider plugin owns this workspace ("local" | "adhoc" | "nas" | ...).
    pub source_kind: String,
    /// Optional attached snapshot/versioning provider ("snapshot" | "git" | ...).
    pub version_provider: Option<String>,
    /// Plugin-specific configuration payload.
    #[serde(default)]
    pub settings: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceHealth {
    pub online: bool,
    pub latency_ms: Option<u64>,
    pub message: Option<String>,
}
