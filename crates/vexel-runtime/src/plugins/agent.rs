use std::collections::HashSet;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use vexel_kernel::{
    resolve_asset_review_hash, BackendPlugin, Capability, DispatchRequest, KernelError,
    KernelResult, EVENT_AGENT_REVIEW_COMPLETED, EVENT_AGENT_STREAM,
};
use vexel_media_core::{extension_lower, probe_dimensions_fast};
use vexel_plugin_agent::{AgentEngine, AgentGlobalConfig, AgentToolKind, SingleReviewTarget};

use crate::RuntimeContext;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentToolReq {
    tool: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentCancelReq {
    #[serde(default)]
    run_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentRunSingleReq {
    run_id: Option<String>,
    workspace_id: String,
    rel_path: String,
    content_hash: Option<String>,
    sha256: Option<String>,
    compare_sha256: Option<String>,
    tool: Option<String>,
    change: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentRunDirectoryReq {
    run_id: Option<String>,
    workspace_id: String,
    #[serde(default)]
    dir_prefix: String,
    rev_id: Option<String>,
    rel_paths: Option<Vec<String>>,
    tool: Option<String>,
    max_images: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentListReq {
    workspace_id: String,
    rel_path: Option<String>,
    limit: Option<usize>,
}

pub struct AgentBackendPlugin {
    ctx: Arc<RuntimeContext>,
    agents: Arc<AgentEngine>,
}

impl AgentBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>, agents: Arc<AgentEngine>) -> Self {
        Self { ctx, agents }
    }
}

impl BackendPlugin for AgentBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.workflow.agent"
    }

    fn display_name(&self) -> &'static str {
        "AI 审图插件"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["agent"]
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match req.action {
            "getConfig" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let cfg = self.agents.get_config()?;
                serde_json::to_value(cfg).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "setConfig" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let cfg: AgentGlobalConfig = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let saved = self.agents.set_config(&cfg)?;
                serde_json::to_value(saved).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "detectTools" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ProcessSidecar)?;
                let tools = self.agents.detect_tools()?;
                serde_json::to_value(tools).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "fetchModels" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ProcessSidecar)?;
                let body: AgentToolReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let tool = AgentToolKind::parse(&body.tool)?;
                let models = self.agents.fetch_models(tool)?;
                serde_json::to_value(models).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "testTool" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ProcessSidecar)?;
                let body: AgentToolReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let tool = AgentToolKind::parse(&body.tool)?;
                let res = self.agents.test_tool(tool)?;
                serde_json::to_value(res).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "cancel" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ProcessSidecar)?;
                let body: AgentCancelReq =
                    serde_json::from_value(req.payload).unwrap_or(AgentCancelReq {
                        run_id: "*".into(),
                    });
                let cancelled = self.agents.cancel_run(&body.run_id);
                Ok(json!({ "cancelled": cancelled }))
            }
            "runSingle" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ProcessSidecar)?;
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: AgentRunSingleReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;

                let source_path = self.ctx.resolve_asset_path(
                    &ws.id,
                    &body.rel_path,
                    body.sha256.as_deref(),
                    false,
                )?;
                let compare_source_path = body.compare_sha256.as_deref().and_then(|h| {
                    if !h.is_empty() && !h.starts_with("meta:") {
                        self.ctx
                            .services
                            .snapshot_service()
                            .and_then(|s| s.resolve_cas_blob(h).ok())
                    } else {
                        None
                    }
                });
                let meta = std::fs::metadata(&source_path).ok();
                let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let ext = extension_lower(&body.rel_path);
                let dims = probe_dimensions_fast(&source_path, &ext);
                let content_hash = body
                    .content_hash
                    .or(body.sha256)
                    .unwrap_or_else(|| format!("live:{size_bytes}"));

                let existing_note = self
                    .ctx
                    .services
                    .review_service()
                    .and_then(|r| r.get_human_note(&ws.id, &body.rel_path, &content_hash))
                    .unwrap_or_default();

                let tool_override = match body.tool.as_deref() {
                    Some(t) if !t.trim().is_empty() => Some(AgentToolKind::parse(t)?),
                    _ => None,
                };
                let run_id = body
                    .run_id
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| Uuid::new_v4().to_string());

                let target = SingleReviewTarget {
                    workspace_id: ws.id.clone(),
                    rel_path: body.rel_path.clone(),
                    content_hash: content_hash.clone(),
                    source_path,
                    compare_source_path,
                    width: dims.map(|d| d.0),
                    height: dims.map(|d| d.1),
                    size_bytes,
                    change: body.change.unwrap_or_else(|| "current".into()),
                    existing_note,
                    lint_hints: Vec::new(),
                };

                let events = self.ctx.events.clone();
                let cb = move |ev: vexel_plugin_agent::AgentStreamEvent| {
                    if let Ok(val) = serde_json::to_value(&ev) {
                        events.emit(EVENT_AGENT_STREAM, &val);
                    }
                };
                let rec = self
                    .agents
                    .run_single_review(&run_id, tool_override, &target, Some(&cb))?;

                let writeback_mode = self
                    .agents
                    .get_config()
                    .map(|c| c.writeback_mode)
                    .unwrap_or_else(|_| "suggest_only".into());
                if let Ok(mut val) = serde_json::to_value(&rec) {
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("writebackMode".into(), Value::String(writeback_mode));
                    }
                    self.ctx.events.emit(EVENT_AGENT_REVIEW_COMPLETED, &val);
                }

                serde_json::to_value(rec).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "runDirectory" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::ProcessSidecar)?;
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: AgentRunDirectoryReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let (raw_items, _) = self.ctx.collect_workspace_entries(
                    &ws,
                    body.rev_id.as_deref(),
                    None,
                    None,
                    false,
                )?;
                let dir_clean = body
                    .dir_prefix
                    .trim()
                    .replace('\\', "/")
                    .trim_matches('/')
                    .to_string();
                let explicit_set: Option<HashSet<String>> = body.rel_paths.as_ref().map(|v| {
                    v.iter()
                        .map(|s| s.trim().replace('\\', "/"))
                        .collect()
                });

                let mut targets = Vec::new();
                for (change, _, asset, _) in raw_items {
                    let rel = asset.asset_ref.rel_path.replace('\\', "/");
                    if let Some(ref set) = explicit_set {
                        if !set.contains(&rel) {
                            continue;
                        }
                    } else if !dir_clean.is_empty()
                        && !rel.starts_with(&format!("{dir_clean}/"))
                        && rel != dir_clean
                    {
                        continue;
                    }
                    let Some(src_path) = self.ctx.resolve_entry_file_path(&asset, &ws) else {
                        continue;
                    };
                    targets.push(SingleReviewTarget {
                        workspace_id: ws.id.clone(),
                        rel_path: rel,
                        content_hash: resolve_asset_review_hash(&asset),
                        source_path: src_path,
                        compare_source_path: None,
                        width: asset.width,
                        height: asset.height,
                        size_bytes: asset.size_bytes,
                        change,
                        existing_note: String::new(),
                        lint_hints: Vec::new(),
                    });
                }

                let tool_override = match body.tool.as_deref() {
                    Some(t) if !t.trim().is_empty() => Some(AgentToolKind::parse(t)?),
                    _ => None,
                };
                let run_id = body
                    .run_id
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let events = self.ctx.events.clone();
                let cb = move |ev: vexel_plugin_agent::AgentStreamEvent| {
                    if let Ok(val) = serde_json::to_value(&ev) {
                        events.emit(EVENT_AGENT_STREAM, &val);
                    }
                };
                let rec = self.agents.run_directory_review(
                    &run_id,
                    &ws.id,
                    &dir_clean,
                    tool_override,
                    &targets,
                    body.max_images.unwrap_or(12),
                    Some(&cb),
                )?;
                serde_json::to_value(rec).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "listItemReviews" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: AgentListReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let list = self.agents.list_item_reviews(
                    &body.workspace_id,
                    body.rel_path.as_deref(),
                    body.limit.unwrap_or(50),
                )?;
                serde_json::to_value(list).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "listDirectoryReviews" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: AgentListReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let list = self
                    .agents
                    .list_directory_reviews(&body.workspace_id, body.limit.unwrap_or(20))?;
                serde_json::to_value(list).map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action 'agent.{}'",
                req.action
            ))),
        }
    }
}
