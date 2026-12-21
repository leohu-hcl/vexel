use serde_json::Value;

use crate::error::KernelResult;

/// Normalized request envelope passed to a `BackendPlugin::dispatch` handler.
pub struct DispatchRequest<'a> {
    pub caller_plugin_id: &'a str,
    pub namespace: &'a str,
    pub action: &'a str,
    pub payload: Value,
}

/// Unified contract for self-registering backend plugins inside `vexel-runtime`.
pub trait BackendPlugin: Send + Sync {
    /// Owning plugin ID matching `manifest.json` (e.g. `"vexel.versioning"`).
    fn plugin_id(&self) -> &'static str;

    /// Dispatch namespaces handled by this plugin (e.g. `&["snapshot"]`).
    fn namespaces(&self) -> &'static [&'static str];

    /// When true, the runtime automatically blocks dispatch if `plugin_id()` is disabled.
    fn require_owner_enabled(&self) -> bool {
        true
    }

    /// Optional human-readable label for disabled-plugin error messages.
    fn display_name(&self) -> &'static str {
        self.plugin_id()
    }

    /// Handles a capability-checked `(namespace, action)` request.
    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value>;
}
