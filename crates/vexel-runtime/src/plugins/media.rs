use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use vexel_kernel::{BackendPlugin, Capability, DispatchRequest, KernelError, KernelResult};
use vexel_media_core::{extension_lower, inspect_psd_details, render_psd_layers};
use vexel_plugin_media::compute_pixel_diff_with_ext;

use crate::RuntimeContext;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PixelDiffReq {
    workspace_id_a: String,
    rel_path_a: String,
    sha256_a: Option<String>,
    workspace_id_b: String,
    rel_path_b: String,
    sha256_b: Option<String>,
    #[serde(default)]
    tolerance: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectPsdReq {
    workspace_id: String,
    rel_path: String,
    sha256: Option<String>,
    #[serde(default)]
    force_full_decode: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderPsdLayersReq {
    workspace_id: String,
    rel_path: String,
    sha256: Option<String>,
    visible_indices: Vec<usize>,
    max_side: Option<u32>,
}

pub struct MediaBackendPlugin {
    ctx: Arc<RuntimeContext>,
}

impl MediaBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>) -> Self {
        Self { ctx }
    }
}

impl BackendPlugin for MediaBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.viewer.image-diff"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["media"]
    }

    fn require_owner_enabled(&self) -> bool {
        // Shared by both `vexel.viewer.image-diff` and `vexel.viewer.rich-formats`
        false
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match req.action {
            "pixelDiff" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ImagePrimitives)?;
                let body: PixelDiffReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let path_a = self.ctx.resolve_asset_path(
                    &body.workspace_id_a,
                    &body.rel_path_a,
                    body.sha256_a.as_deref(),
                    false,
                )?;
                let path_b = self.ctx.resolve_asset_path(
                    &body.workspace_id_b,
                    &body.rel_path_b,
                    body.sha256_b.as_deref(),
                    false,
                )?;
                let ext_a = extension_lower(&body.rel_path_a);
                let ext_b = extension_lower(&body.rel_path_b);
                let diff = compute_pixel_diff_with_ext(
                    &self.ctx.media_cache,
                    &path_a,
                    &ext_a,
                    &path_b,
                    &ext_b,
                    body.tolerance,
                )?;
                serde_json::to_value(diff).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "inspectPsd" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ImagePrimitives)?;
                let body: InspectPsdReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let path = self.ctx.resolve_asset_path(
                    &body.workspace_id,
                    &body.rel_path,
                    body.sha256.as_deref(),
                    false,
                )?;
                let details = inspect_psd_details(&path, body.force_full_decode)?;
                serde_json::to_value(details).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "renderPsdLayers" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ImagePrimitives)?;
                let body: RenderPsdLayersReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let path = self.ctx.resolve_asset_path(
                    &body.workspace_id,
                    &body.rel_path,
                    body.sha256.as_deref(),
                    true,
                )?;
                let max_side = body.max_side.unwrap_or(2048);
                let result = render_psd_layers(
                    &self.ctx.media_cache,
                    &path,
                    &body.visible_indices,
                    max_side,
                )?;
                serde_json::to_value(result).map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action 'media.{}'",
                req.action
            ))),
        }
    }
}
