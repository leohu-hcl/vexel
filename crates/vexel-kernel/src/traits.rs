use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::asset::{AssetEntry, AssetRef, SourceHealth, WorkspaceConfig};
use crate::error::KernelResult;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionMeta {
    pub id: String,
    pub seq_no: Option<i64>,
    pub label: String,
    pub created_ms: i64,
    pub note: String,
    pub is_baseline: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffEntry {
    pub rel_path: String,
    pub prev_rel_path: Option<String>,
    pub change: ChangeKind,
    pub old_asset: Option<AssetEntry>,
    pub new_asset: Option<AssetEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffBundle {
    pub workspace_id: String,
    pub from_rev: String,
    pub to_rev: String,
    pub items: Vec<DiffEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewStatus {
    Pending,
    Approved,
    Rejected,
    Synced,
    Ignored,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetReviewKey {
    pub workspace_id: String,
    pub rel_path: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecord {
    pub key: AssetReviewKey,
    pub status: ReviewStatus,
    pub human_note: String,
    pub consumer_note: String,
    pub updated_ms: i64,
}

#[derive(Debug, Clone)]
pub enum AssetByteSource {
    FilePath(PathBuf),
    Bytes { mime_type: String, data: Vec<u8> },
}

/// 1. Source Provider: Local Folder, Ad-hoc Drop, NAS, Git, Perforce, S3...
#[async_trait]
pub trait SourceProvider: Send + Sync {
    fn source_kind(&self) -> &'static str;
    fn supports_snapshot_attach(&self) -> bool {
        false
    }
    async fn check_health(&self, ws: &WorkspaceConfig) -> KernelResult<SourceHealth>;
    async fn list_entries(
        &self,
        ws: &WorkspaceConfig,
        dir_prefix: Option<&str>,
    ) -> KernelResult<Vec<AssetEntry>>;
    async fn resolve_bytes(
        &self,
        ws: &WorkspaceConfig,
        asset: &AssetRef,
    ) -> KernelResult<AssetByteSource>;
}

/// 2. Version Provider: Generic CAS Snapshot Engine, Git, Perforce...
#[async_trait]
pub trait VersionProvider: Send + Sync {
    fn provider_id(&self) -> &'static str;
    async fn list_revisions(&self, workspace_id: &str) -> KernelResult<Vec<RevisionMeta>>;
    async fn get_baseline(&self, workspace_id: &str) -> KernelResult<Option<String>>;
    async fn set_baseline(&self, workspace_id: &str, rev_id: &str) -> KernelResult<()>;
    async fn diff(
        &self,
        workspace_id: &str,
        from_selector: &str,
        to_selector: &str,
    ) -> KernelResult<DiffBundle>;
}

/// 3. Review & Gate Store: Decoupled from versioning so plain local folders support review too.
#[async_trait]
pub trait ReviewStore: Send + Sync {
    async fn get_review(&self, key: &AssetReviewKey) -> KernelResult<Option<ReviewRecord>>;
    async fn set_review(
        &self,
        key: &AssetReviewKey,
        status: ReviewStatus,
        human_note: Option<String>,
        consumer_note: Option<String>,
    ) -> KernelResult<ReviewRecord>;
}
