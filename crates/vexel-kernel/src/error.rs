use thiserror::Error;

use crate::plugin::Capability;

#[derive(Debug, Error)]
pub enum KernelError {
    #[error("permission denied: plugin '{plugin_id}' lacks capability '{capability:?}'")]
    PermissionDenied {
        plugin_id: String,
        capability: Capability,
    },

    #[error("plugin not registered or disabled: '{0}'")]
    PluginInactive(String),

    #[error("incompatible plugin apiVersion '{found}', expected '{expected}'")]
    IncompatibleApiVersion { found: String, expected: String },

    #[error("workspace not found: '{0}'")]
    WorkspaceNotFound(String),

    #[error("asset not found: '{0}'")]
    AssetNotFound(String),

    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("internal error: {0}")]
    Internal(String),
}

pub type KernelResult<T> = Result<T, KernelError>;
