use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const CURRENT_PLUGIN_API_VERSION: &str = "1.0";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginTier {
    /// Tier 0: Built-in core plugin (in-process Rust trait + shared frontend SDK).
    BuiltIn,
    /// Tier 1: External pure ESM plugin (.vpkg) using host Rust primitives & browser WASM/Worker.
    ExternalEsm,
    /// Tier 2: External plugin with an out-of-process JSON-RPC/MCP sidecar backend.
    ExternalBridge,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Capability {
    #[serde(rename = "assets:read")]
    AssetsRead,
    #[serde(rename = "fs:workspace-read")]
    FsWorkspaceRead,
    #[serde(rename = "fs:workspace-write")]
    FsWorkspaceWrite,
    #[serde(rename = "storage:plugin-kv")]
    StoragePluginKv,
    #[serde(rename = "image:primitives")]
    ImagePrimitives,
    #[serde(rename = "clipboard:write")]
    ClipboardWrite,
    #[serde(rename = "http:fetch")]
    HttpFetch,
    #[serde(rename = "process:sidecar")]
    ProcessSidecar,
    #[serde(rename = "ui:toast")]
    UiToast,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendEntry {
    pub entry: String,
    #[serde(default)]
    pub style: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendRpcSpec {
    pub protocol: String, // "jsonrpc-stdio" | "mcp-stdio" | "mcp-http"
    pub entry: BTreeMap<String, String>,
    #[serde(default = "default_idle_timeout")]
    pub idle_timeout_sec: u64,
    #[serde(default)]
    pub provides: Vec<String>,
}

fn default_idle_timeout() -> u64 {
    300
}

fn default_locale_code() -> String {
    "zh-CN".to_string()
}

fn default_locales_dir() -> String {
    "locales".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLocalesSpec {
    #[serde(default = "default_locale_code")]
    pub default: String,
    #[serde(default)]
    pub supported: Vec<String>,
    #[serde(default = "default_locales_dir")]
    pub dir: String,
}

/// Locale -> (manifest field path -> localized text), extracted from plugin `locales/*.json`
/// `$manifest` sections or inline `manifestL10n` in `manifest.json`.
pub type ManifestL10nMap = BTreeMap<String, BTreeMap<String, String>>;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContributionPoints {
    #[serde(default)]
    pub activity_rail: Vec<serde_json::Value>,
    #[serde(default)]
    pub workspace_sources: Vec<serde_json::Value>,
    #[serde(default)]
    pub version_providers: Vec<serde_json::Value>,
    #[serde(default)]
    pub asset_viewers: Vec<serde_json::Value>,
    #[serde(default)]
    pub canvas_tools: Vec<serde_json::Value>,
    #[serde(default)]
    pub inspector_panels: Vec<serde_json::Value>,
    #[serde(default)]
    pub commands: Vec<serde_json::Value>,
    #[serde(default)]
    pub settings_sections: Vec<serde_json::Value>,
    #[serde(default)]
    pub workspace_actions: Vec<serde_json::Value>,
    #[serde(default)]
    pub toolbar_actions: Vec<serde_json::Value>,
    #[serde(default)]
    pub asset_actions: Vec<serde_json::Value>,
    #[serde(default)]
    pub context_menus: Vec<serde_json::Value>,
    #[serde(default)]
    pub dock_panels: Vec<serde_json::Value>,
    #[serde(default)]
    pub menus: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: String,
    pub tier: PluginTier,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub frontend: Option<FrontendEntry>,
    #[serde(default)]
    pub backend: Option<BackendRpcSpec>,
    #[serde(default)]
    pub locales: Option<PluginLocalesSpec>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub manifest_l10n: ManifestL10nMap,
    #[serde(default)]
    pub activation_events: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<Capability>,
    #[serde(default)]
    pub contributes: ContributionPoints,
}
