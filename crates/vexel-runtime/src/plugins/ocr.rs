use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use vexel_kernel::{BackendPlugin, Capability, DispatchRequest, KernelError, KernelResult};
use vexel_media_core::extension_lower;
use vexel_plugin_ocr::{
    download_ocr_models, inspect_ocr_status, recognize_image_file_with_ext, OcrConfig,
    OcrModelVariant,
};

use crate::RuntimeContext;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OcrStatusReq {
    #[serde(default)]
    variant: OcrModelVariant,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OcrDownloadReq {
    #[serde(default)]
    variant: OcrModelVariant,
    #[serde(default)]
    force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OcrRecognizeReq {
    workspace_id: String,
    rel_path: String,
    sha256: Option<String>,
    #[serde(default)]
    variant: OcrModelVariant,
    min_confidence: Option<f32>,
}

pub struct OcrBackendPlugin {
    ctx: Arc<RuntimeContext>,
}

impl OcrBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>) -> Self {
        Self { ctx }
    }
}

impl BackendPlugin for OcrBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.tools.canvas"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["ocr"]
    }

    fn require_owner_enabled(&self) -> bool {
        false
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match req.action {
            "status" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ImagePrimitives)?;
                let body: OcrStatusReq = if req.payload.is_null() {
                    OcrStatusReq {
                        variant: OcrModelVariant::Mobile,
                    }
                } else {
                    serde_json::from_value(req.payload)
                        .map_err(|e| KernelError::InvalidArgument(e.to_string()))?
                };
                let cfg = OcrConfig {
                    variant: body.variant,
                    ..OcrConfig::default()
                };
                let status = inspect_ocr_status(&self.ctx.data_dir, &cfg)?;
                serde_json::to_value(status).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "downloadModels" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::HttpFetch)?;
                let body: OcrDownloadReq = if req.payload.is_null() {
                    OcrDownloadReq {
                        variant: OcrModelVariant::Mobile,
                        force: false,
                    }
                } else {
                    serde_json::from_value(req.payload)
                        .map_err(|e| KernelError::InvalidArgument(e.to_string()))?
                };
                let cfg = OcrConfig {
                    variant: body.variant,
                    ..OcrConfig::default()
                };
                let status = download_ocr_models(&self.ctx.data_dir, &cfg, body.force)?;
                serde_json::to_value(status).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "recognize" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ImagePrimitives)?;
                let body: OcrRecognizeReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let path = self.ctx.resolve_asset_path(
                    &body.workspace_id,
                    &body.rel_path,
                    body.sha256.as_deref(),
                    false,
                )?;
                let mut cfg = OcrConfig {
                    variant: body.variant,
                    ..OcrConfig::default()
                };
                if let Some(mc) = body.min_confidence {
                    cfg.min_confidence = mc;
                }
                let ext = extension_lower(&body.rel_path);
                let result = recognize_image_file_with_ext(&self.ctx.data_dir, &path, &ext, &cfg)?;
                serde_json::to_value(result).map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action 'ocr.{}'",
                req.action
            ))),
        }
    }
}
