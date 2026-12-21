pub mod asset;
pub mod backend_plugin;
pub mod bootstrap;
pub mod error;
pub mod events;
pub mod gatekeeper;
pub mod path;
pub mod plugin;
pub mod registry;
pub mod services;
pub mod traits;
pub mod workspace;

pub use asset::{
    resolve_asset_review_hash, AssetEntry, AssetKind, AssetLocator, AssetRef, SourceHealth,
    WorkspaceConfig,
};
pub use backend_plugin::{BackendPlugin, DispatchRequest};
pub use bootstrap::{
    bootstrap_config_path, read_bootstrap_data_dir, resolve_data_dir_with_bootstrap,
    write_bootstrap_data_dir,
};
pub use error::{KernelError, KernelResult};
pub use events::{
    EventBus, HostEventSink, NoopEventSink, EVENT_AGENT_REVIEW_COMPLETED, EVENT_AGENT_STREAM,
    EVENT_LARGE_CACHE_PROGRESS, EVENT_NAS_POLL, EVENT_PLUGIN_TOGGLED,
    EVENT_REVIEW_EXTERNAL_CHANGE, EVENT_WORKSPACE_REMOVED,
};
pub use gatekeeper::CapabilityGatekeeper;
pub use path::{display_clean_os_path, normalize_os_path};
pub use plugin::{
    BackendRpcSpec, Capability, ContributionPoints, FrontendEntry, PluginManifest, PluginTier,
    CURRENT_PLUGIN_API_VERSION,
};
pub use registry::{
    sanitize_rel_subpath, validate_plugin_id, InstalledPluginRecord, PluginRegistry,
};
pub use services::{
    default_snapshot_ignore_globs, AssetVerdictEnricher, ReviewService, ServiceRegistry,
    SnapshotAttachSettings, SnapshotIngestOutcome, SnapshotPreviewSummary, SnapshotRevisionBrief,
    SnapshotService, StorageContributor, StorageContributorAction, StorageContributorReport,
    StorageMetricCard,
};
pub use traits::{
    AssetByteSource, AssetReviewKey, ChangeKind, DiffBundle, DiffEntry, ReviewRecord,
    ReviewStatus, RevisionMeta, ReviewStore, SourceProvider, VersionProvider,
};
pub use workspace::WorkspaceStore;
