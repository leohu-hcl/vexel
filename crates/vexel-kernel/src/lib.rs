pub mod asset;
pub mod error;
pub mod gatekeeper;
pub mod plugin;
pub mod traits;

pub use asset::{AssetEntry, AssetKind, AssetLocator, AssetRef, SourceHealth, WorkspaceConfig};
pub use error::{KernelError, KernelResult};
pub use gatekeeper::CapabilityGatekeeper;
pub use plugin::{
    BackendRpcSpec, Capability, ContributionPoints, FrontendEntry, PluginManifest, PluginTier,
    CURRENT_PLUGIN_API_VERSION,
};
pub use traits::{
    AssetByteSource, AssetReviewKey, ChangeKind, DiffBundle, DiffEntry, ReviewRecord,
    ReviewStatus, RevisionMeta, ReviewStore, SourceProvider, VersionProvider,
};
