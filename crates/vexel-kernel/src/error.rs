use serde_json::{json, Value};
use thiserror::Error;

use crate::plugin::Capability;

pub const WIRE_ERROR_PREFIX: &str = "VEXEL_ERR::";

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

impl KernelError {
    pub fn code(&self) -> &'static str {
        match self {
            KernelError::PermissionDenied { .. } => "kernel.permission_denied",
            KernelError::PluginInactive(_) => "kernel.plugin_inactive",
            KernelError::IncompatibleApiVersion { .. } => "kernel.incompatible_api_version",
            KernelError::WorkspaceNotFound(_) => "kernel.workspace_not_found",
            KernelError::AssetNotFound(_) => "kernel.asset_not_found",
            KernelError::InvalidArgument(_) => "kernel.invalid_argument",
            KernelError::Io(_) => "kernel.io_error",
            KernelError::Internal(_) => "kernel.internal_error",
        }
    }

    pub fn params(&self) -> Value {
        match self {
            KernelError::PermissionDenied {
                plugin_id,
                capability,
            } => json!({
                "pluginId": plugin_id,
                "capability": capability,
            }),
            KernelError::PluginInactive(plugin_id) => json!({ "pluginId": plugin_id }),
            KernelError::IncompatibleApiVersion { found, expected } => {
                json!({ "found": found, "expected": expected })
            }
            KernelError::WorkspaceNotFound(workspace_id) => json!({ "workspaceId": workspace_id }),
            KernelError::AssetNotFound(asset) => json!({ "asset": asset }),
            KernelError::InvalidArgument(detail) => json!({ "detail": detail }),
            KernelError::Io(err) => json!({ "detail": err.to_string() }),
            KernelError::Internal(detail) => json!({ "detail": detail }),
        }
    }

    /// Serializes a structured error payload (`VEXEL_ERR::{code, params, message}`)
    /// so frontend hosts can localize known error codes while preserving fallback detail.
    pub fn to_wire_string(&self) -> String {
        let payload = json!({
            "code": self.code(),
            "params": self.params(),
            "message": self.to_string(),
        });
        format!("{WIRE_ERROR_PREFIX}{payload}")
    }
}

pub type KernelResult<T> = Result<T, KernelError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kernel_error_serializes_structured_wire_payload() {
        let err = KernelError::PermissionDenied {
            plugin_id: "com.demo.p".into(),
            capability: Capability::FsWorkspaceWrite,
        };
        let wire = err.to_wire_string();
        assert!(wire.starts_with(WIRE_ERROR_PREFIX));
        let parsed: Value =
            serde_json::from_str(wire.strip_prefix(WIRE_ERROR_PREFIX).unwrap()).unwrap();
        assert_eq!(parsed["code"], "kernel.permission_denied");
        assert_eq!(parsed["params"]["pluginId"], "com.demo.p");
        assert_eq!(parsed["params"]["capability"], "fs:workspace-write");
    }
}
