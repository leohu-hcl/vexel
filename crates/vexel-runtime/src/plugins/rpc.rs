use std::path::Path;
use std::sync::Arc;

use serde_json::Value;

use vexel_kernel::{BackendPlugin, Capability, DispatchRequest, KernelError, KernelResult};

use crate::RuntimeContext;

pub struct RpcBackendPlugin {
    ctx: Arc<RuntimeContext>,
}

impl RpcBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>) -> Self {
        Self { ctx }
    }
}

impl BackendPlugin for RpcBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.rpc"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["rpc"]
    }

    fn require_owner_enabled(&self) -> bool {
        // Tier 2 external plugins are checked via caller's `ProcessSidecar` capability
        false
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        self.ctx
            .gatekeeper
            .require(plugin_id, Capability::ProcessSidecar)?;
        let rec = self.ctx.registry.get_plugin(plugin_id)?;
        let spec = rec.manifest.backend.as_ref().ok_or_else(|| {
            KernelError::InvalidArgument(format!(
                "插件 '{plugin_id}' 未在 manifest.json 中声明 Tier 2 backend 规范"
            ))
        })?;
        let install_dir = rec.install_dir.as_deref().ok_or_else(|| {
            KernelError::InvalidArgument(format!(
                "插件 '{plugin_id}' 缺少外部安装目录，无法启动 Sidecar"
            ))
        })?;
        self.ctx.sidecars.call(
            plugin_id,
            Path::new(install_dir),
            spec,
            req.action,
            req.payload,
        )
    }
}
