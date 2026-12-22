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
    bootstrap_config_path, normalize_locale_preference, read_bootstrap_data_dir,
    read_bootstrap_locale, resolve_data_dir_with_bootstrap, resolve_effective_locale,
    resolve_locale_preference_with_bootstrap, write_bootstrap_data_dir, write_bootstrap_locale,
};
pub use error::{KernelError, KernelResult, WIRE_ERROR_PREFIX};
pub use events::{
    EventBus, HostEventSink, NoopEventSink, EVENT_APP_UPDATE_PROGRESS, EVENT_LARGE_CACHE_PROGRESS,
    EVENT_LOCALE_CHANGED, EVENT_NAS_POLL, EVENT_PLUGIN_INSTALL_PROGRESS, EVENT_PLUGIN_TOGGLED,
    EVENT_WORKSPACE_REMOVED,
};
pub use gatekeeper::CapabilityGatekeeper;
pub use path::{display_clean_os_path, normalize_os_path};
pub use plugin::{
    BackendRpcSpec, Capability, ContributionPoints, FrontendEntry, ManifestL10nMap,
    PluginLocalesSpec, PluginManifest, PluginTier, CURRENT_PLUGIN_API_VERSION,
};
pub use registry::{
    extract_manifest_l10n_from_json, sanitize_rel_subpath, validate_plugin_id,
    InstalledPluginRecord, PluginRegistry,
};
pub use services::{
    default_snapshot_ignore_globs, ServiceRegistry, SnapshotAttachSettings, SnapshotIngestOutcome,
    SnapshotPreviewSummary, SnapshotRevisionBrief, SnapshotService, StorageContributor,
    StorageContributorAction, StorageContributorReport, StorageMetricCard,
};
pub use traits::{
    AssetByteSource, AssetReviewKey, ChangeKind, DiffBundle, DiffEntry, ReviewRecord,
    ReviewStatus, RevisionMeta, ReviewStore, SourceProvider, VersionProvider,
};
pub use workspace::WorkspaceStore;
