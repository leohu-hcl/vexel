use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use vexel_kernel::{
    resolve_asset_review_hash, AssetEntry, BackendPlugin, Capability, DispatchRequest, KernelError,
    KernelResult, ReviewStatus, WorkspaceConfig, EVENT_AGENT_REVIEW_COMPLETED,
    EVENT_REVIEW_EXTERNAL_CHANGE,
};
use vexel_plugin_review::{
    execute_sync, generate_html_report, generate_markdown_report, parse_review_status,
    preview_sync, run_lint_and_governance, send_webhook, BatchReviewItemInput, ExportSyncConfig,
    ReportAssetRow, ReviewEngine, SyncItemInput, WebhookConfig, WorkspaceReviewConfig,
};

use crate::RuntimeContext;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewListReq {
    workspace_id: String,
    rev_id: Option<String>,
    from_rev: Option<String>,
    to_rev: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewGetReq {
    workspace_id: String,
    rel_path: String,
    #[serde(default)]
    content_hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewSetReq {
    workspace_id: String,
    rel_path: String,
    #[serde(default)]
    content_hash: String,
    status: String,
    human_note: Option<String>,
    consumer_note: Option<String>,
    actor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewBatchSetReq {
    workspace_id: String,
    items: Vec<BatchReviewItemInput>,
    actor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceOnlyReq {
    workspace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewSetConfigReq {
    workspace_id: String,
    config: WorkspaceReviewConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewLintReq {
    workspace_id: String,
    rev_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewReportReq {
    workspace_id: String,
    format: Option<String>,
    title: Option<String>,
    from_rev: Option<String>,
    to_rev: Option<String>,
    rev_id: Option<String>,
    out_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewSyncReq {
    workspace_id: String,
    rev_id: Option<String>,
    from_rev: Option<String>,
    to_rev: Option<String>,
    status_filter: Option<String>,
    rel_paths: Option<Vec<String>>,
    config_override: Option<ExportSyncConfig>,
    nine_slice_map: Option<HashMap<String, [u32; 4]>>,
    notify_webhook: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewWebhookReq {
    workspace_id: String,
    config_override: Option<WebhookConfig>,
    title: String,
    markdown: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewQueueItem {
    rel_path: String,
    prev_rel_path: Option<String>,
    change: String,
    content_hash: String,
    asset: AssetEntry,
    old_asset: Option<AssetEntry>,
    status: ReviewStatus,
    human_note: String,
    consumer_note: String,
    actor: String,
    updated_ms: i64,
}

pub struct ReviewBackendPlugin {
    ctx: Arc<RuntimeContext>,
    reviews: Arc<ReviewEngine>,
}

impl ReviewBackendPlugin {
    pub fn new(ctx: Arc<RuntimeContext>, reviews: Arc<ReviewEngine>) -> Self {
        let ctx_sub = ctx.clone();
        let reviews_sub = reviews.clone();
        ctx.events
            .subscribe(EVENT_AGENT_REVIEW_COMPLETED, move |payload| {
                if !ctx_sub.gatekeeper.is_enabled("vexel.workflow.review") {
                    return;
                }
                let Some(ws_id) = payload.get("workspaceId").and_then(|v| v.as_str()) else {
                    return;
                };
                let Some(rel_path) = payload.get("relPath").and_then(|v| v.as_str()) else {
                    return;
                };
                let content_hash = payload
                    .get("contentHash")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let verdict = payload
                    .get("verdict")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let risk = payload
                    .get("risk")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let tool = payload
                    .get("tool")
                    .and_then(|v| v.as_str())
                    .unwrap_or("ai");
                let suggested = payload
                    .get("suggestedNote")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let summary = payload
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let mode = payload
                    .get("writebackMode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("suggest_only");

                let target_status = match mode {
                    "mark_rejected" if verdict == "reject" => Some(ReviewStatus::Rejected),
                    "auto_approve_low_risk" => {
                        if verdict == "approve" && risk == "low" {
                            Some(ReviewStatus::Approved)
                        } else if verdict == "reject" {
                            Some(ReviewStatus::Rejected)
                        } else {
                            None
                        }
                    }
                    _ => None,
                };

                let Some(status) = target_status else {
                    return;
                };
                let note = if !suggested.is_empty() {
                    format!("[AI/{tool}] {suggested}")
                } else {
                    format!("[AI/{tool}] {summary}")
                };
                if reviews_sub
                    .set_review_sync(
                        ws_id,
                        rel_path,
                        content_hash,
                        status,
                        Some(note),
                        None,
                        "agent",
                    )
                    .is_ok()
                {
                    let now = chrono::Utc::now().timestamp_millis();
                    ctx_sub.events.emit(
                        EVENT_REVIEW_EXTERNAL_CHANGE,
                        &json!({
                            "source": "agent-writeback",
                            "workspaceId": ws_id,
                            "relPath": rel_path,
                            "timestampMs": now,
                        }),
                    );
                }
            });

        Self { ctx, reviews }
    }

    fn build_sync_inputs(
        &self,
        ws: &WorkspaceConfig,
        req: &ReviewSyncReq,
    ) -> KernelResult<Vec<SyncItemInput>> {
        let (entries, _) = self.ctx.collect_workspace_entries(
            ws,
            req.rev_id.as_deref(),
            req.from_rev.as_deref(),
            req.to_rev.as_deref(),
            false,
        )?;
        let lookup = self.reviews.build_review_lookup(&ws.id)?;
        let explicit: Option<HashSet<String>> = req.rel_paths.as_ref().map(|v| {
            v.iter()
                .map(|s| s.trim().replace('\\', "/"))
                .filter(|s| !s.is_empty())
                .collect()
        });
        let target_status = match req.status_filter.as_deref() {
            Some(s) if !s.trim().is_empty() => parse_review_status(s)?,
            _ => ReviewStatus::Approved,
        };

        let mut out = Vec::new();
        for (_change, _prev, asset, _old) in entries {
            let rel = asset.asset_ref.rel_path.replace('\\', "/");
            let hash = resolve_asset_review_hash(&asset);
            let rev_rec = lookup.find(&rel, &hash);
            let include = if let Some(ref set) = explicit {
                set.contains(&rel)
            } else {
                rev_rec.map(|r| r.status == target_status).unwrap_or(false)
            };
            if !include {
                continue;
            }
            let Some(src_path) = self.ctx.resolve_entry_file_path(&asset, ws) else {
                continue;
            };
            let nine_slice_override = req
                .nine_slice_map
                .as_ref()
                .and_then(|m| m.get(&rel).copied());
            out.push(SyncItemInput {
                rel_path: rel,
                source_path: src_path,
                content_hash: hash,
                human_note: rev_rec.map(|r| r.human_note.clone()).unwrap_or_default(),
                nine_slice_override,
            });
        }
        Ok(out)
    }
}

impl BackendPlugin for ReviewBackendPlugin {
    fn plugin_id(&self) -> &'static str {
        "vexel.workflow.review"
    }

    fn display_name(&self) -> &'static str {
        "审核门禁插件"
    }

    fn namespaces(&self) -> &'static [&'static str] {
        &["review"]
    }

    fn dispatch(&self, req: DispatchRequest<'_>) -> KernelResult<Value> {
        let plugin_id = req.caller_plugin_id;
        match req.action {
            "get" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: ReviewGetReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let rec = self.reviews.get_review_for_asset(
                    &body.workspace_id,
                    &body.rel_path,
                    &body.content_hash,
                )?;
                serde_json::to_value(rec).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "listRecords" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let list = self.reviews.list_reviews(&body.workspace_id)?;
                serde_json::to_value(list).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "list" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: ReviewListReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let (raw_items, scope) = self.ctx.collect_workspace_entries(
                    &ws,
                    body.rev_id.as_deref(),
                    body.from_rev.as_deref(),
                    body.to_rev.as_deref(),
                    false,
                )?;
                let lookup = self.reviews.build_review_lookup(&ws.id)?;

                let mut queue = Vec::with_capacity(raw_items.len());
                let mut counts = (0usize, 0usize, 0usize, 0usize, 0usize);
                for (change, prev_rel, asset, old_asset) in raw_items {
                    let rel = asset.asset_ref.rel_path.replace('\\', "/");
                    let hash = resolve_asset_review_hash(&asset);
                    let rec = lookup.find(&rel, &hash);
                    let status = rec.map(|r| r.status).unwrap_or(ReviewStatus::Pending);
                    match status {
                        ReviewStatus::Pending => counts.0 += 1,
                        ReviewStatus::Approved => counts.1 += 1,
                        ReviewStatus::Rejected => counts.2 += 1,
                        ReviewStatus::Synced => counts.3 += 1,
                        ReviewStatus::Ignored => counts.4 += 1,
                    }
                    queue.push(ReviewQueueItem {
                        rel_path: rel,
                        prev_rel_path: prev_rel,
                        change,
                        content_hash: hash,
                        asset,
                        old_asset,
                        status,
                        human_note: rec.map(|r| r.human_note.clone()).unwrap_or_default(),
                        consumer_note: rec.map(|r| r.consumer_note.clone()).unwrap_or_default(),
                        actor: rec
                            .map(|r| r.actor.clone())
                            .unwrap_or_else(|| "none".into()),
                        updated_ms: rec.map(|r| r.updated_ms).unwrap_or(0),
                    });
                }

                Ok(json!({
                    "workspaceId": ws.id,
                    "scope": scope,
                    "stats": {
                        "total": queue.len(),
                        "pending": counts.0,
                        "approved": counts.1,
                        "rejected": counts.2,
                        "synced": counts.3,
                        "ignored": counts.4,
                    },
                    "items": queue,
                }))
            }
            "set" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let body: ReviewSetReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let status = parse_review_status(&body.status)?;
                let rec = self.reviews.set_review_sync(
                    &body.workspace_id,
                    &body.rel_path,
                    &body.content_hash,
                    status,
                    body.human_note,
                    body.consumer_note,
                    body.actor.as_deref().unwrap_or("human"),
                )?;
                serde_json::to_value(rec).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "batchSet" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let body: ReviewBatchSetReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let list = self.reviews.batch_set_review(
                    &body.workspace_id,
                    &body.items,
                    body.actor.as_deref().unwrap_or("human"),
                )?;
                serde_json::to_value(list).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "getConfig" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let cfg = self.reviews.get_workspace_config(&body.workspace_id)?;
                serde_json::to_value(cfg).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "setConfig" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::StoragePluginKv)?;
                let body: ReviewSetConfigReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let saved = self
                    .reviews
                    .set_workspace_config(&body.workspace_id, &body.config)?;
                serde_json::to_value(saved).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "lint" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: ReviewLintReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let (raw_items, _scope) = self.ctx.collect_workspace_entries(
                    &ws,
                    body.rev_id.as_deref(),
                    None,
                    None,
                    false,
                )?;
                let entries: Vec<AssetEntry> = raw_items.into_iter().map(|(_, _, a, _)| a).collect();
                let cfg = self.reviews.get_workspace_config(&ws.id)?;
                let report = run_lint_and_governance(
                    &ws.id,
                    &entries,
                    |e| self.ctx.resolve_entry_file_path(e, &ws),
                    &cfg.lint_rules,
                );
                serde_json::to_value(report).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "generateReport" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: ReviewReportReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                if body
                    .out_path
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false)
                {
                    self.ctx
                        .gatekeeper
                        .require(plugin_id, Capability::FsWorkspaceWrite)?;
                }
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let (raw_items, scope) = self.ctx.collect_workspace_entries(
                    &ws,
                    body.rev_id.as_deref(),
                    body.from_rev.as_deref(),
                    body.to_rev.as_deref(),
                    false,
                )?;
                let lookup = self.reviews.build_review_lookup(&ws.id)?;

                // Decoupled verdict enrichment via ServiceRegistry (no direct AgentEngine coupling)
                let mut ai_by_path: HashMap<String, String> = HashMap::new();
                for enricher in self.ctx.services.verdict_enrichers() {
                    if self.ctx.gatekeeper.is_enabled(enricher.plugin_id()) {
                        for (path, verdict) in enricher.workspace_verdicts(&ws.id) {
                            ai_by_path.entry(path).or_insert(verdict);
                        }
                    }
                }

                let rows: Vec<ReportAssetRow> = raw_items
                    .into_iter()
                    .map(|(change, _, asset, _)| {
                        let rel = asset.asset_ref.rel_path.replace('\\', "/");
                        let hash = resolve_asset_review_hash(&asset);
                        let rec = lookup.find(&rel, &hash);
                        ReportAssetRow {
                            rel_path: rel.clone(),
                            change,
                            status: rec.map(|r| r.status).unwrap_or(ReviewStatus::Pending),
                            size_bytes: asset.size_bytes,
                            width: asset.width,
                            height: asset.height,
                            human_note: rec.map(|r| r.human_note.clone()).unwrap_or_default(),
                            consumer_note: rec.map(|r| r.consumer_note.clone()).unwrap_or_default(),
                            lint_warnings: 0,
                            ai_verdict: ai_by_path.get(&rel).cloned(),
                        }
                    })
                    .collect();

                let format = body.format.unwrap_or_else(|| "html".into());
                let title = body
                    .title
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("{} 美术资产审核报告", ws.name));
                let content = if format.eq_ignore_ascii_case("md")
                    || format.eq_ignore_ascii_case("markdown")
                {
                    generate_markdown_report(&title, &ws.name, &scope, &rows)
                } else {
                    generate_html_report(&title, &ws.name, &scope, &rows)
                };

                let mut saved_path: Option<String> = None;
                if let Some(out_str) = body.out_path.filter(|s| !s.trim().is_empty()) {
                    let p = PathBuf::from(out_str);
                    self.reviews.write_report_file(&p, &content)?;
                    saved_path = Some(p.to_string_lossy().to_string());
                }

                Ok(json!({
                    "format": format,
                    "title": title,
                    "itemCount": rows.len(),
                    "savedPath": saved_path,
                    "content": content,
                }))
            }
            "previewSync" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceRead)?;
                let body: ReviewSyncReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let ws_cfg = self.reviews.get_workspace_config(&ws.id)?;
                let sync_cfg = body.config_override.clone().unwrap_or(ws_cfg.export_sync);
                let items = self.build_sync_inputs(&ws, &body)?;
                let preview = preview_sync(&ws.id, &sync_cfg, &items)?;
                serde_json::to_value(preview).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "executeSync" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceWrite)?;
                let body: ReviewSyncReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let ws = self.ctx.workspaces.get(&body.workspace_id)?;
                let ws_cfg = self.reviews.get_workspace_config(&ws.id)?;
                let sync_cfg = body.config_override.clone().unwrap_or(ws_cfg.export_sync);
                let items = self.build_sync_inputs(&ws, &body)?;
                let res =
                    execute_sync(&ws.id, &self.reviews.backups_dir(), &sync_cfg, &items)?;
                let _ = self.reviews.record_sync_result(&res);

                if sync_cfg.auto_mark_synced && !res.marked_synced_paths.is_empty() {
                    let synced_set: HashSet<&str> = res
                        .marked_synced_paths
                        .iter()
                        .map(|s| s.as_str())
                        .collect();
                    let consumer_note = format!("Synced -> {}", res.target_root);
                    let batch: Vec<BatchReviewItemInput> = items
                        .iter()
                        .filter(|item| synced_set.contains(item.rel_path.as_str()))
                        .map(|item| BatchReviewItemInput {
                            rel_path: item.rel_path.clone(),
                            content_hash: item.content_hash.clone(),
                            status: ReviewStatus::Synced,
                            human_note: None,
                            consumer_note: Some(consumer_note.clone()),
                        })
                        .collect();
                    let _ = self.reviews.batch_set_review(&ws.id, &batch, "sync");
                }

                if body.notify_webhook.unwrap_or(false) && ws_cfg.webhook.enabled {
                    if self
                        .ctx
                        .gatekeeper
                        .require(plugin_id, Capability::HttpFetch)
                        .is_ok()
                    {
                        let msg = format!(
                            "- 工作区：**{}**\n- 目标工程：`{}`\n- 新增：{} · 覆盖：{} · 跳过相同：{} · Unity `.meta` 回写：{}",
                            ws.name,
                            res.target_root,
                            res.exported_count,
                            res.overwritten_count,
                            res.skipped_identical_count,
                            res.unity_meta_updated_count
                        );
                        let _ = send_webhook(
                            &ws_cfg.webhook,
                            &format!("Vexel 资产同步完成 — {}", ws.name),
                            &msg,
                        );
                    }
                }

                serde_json::to_value(res).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "listSyncLogs" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::AssetsRead)?;
                let body: WorkspaceOnlyReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let logs = self.reviews.list_sync_logs(&body.workspace_id, 20)?;
                serde_json::to_value(logs).map_err(|e| KernelError::Internal(e.to_string()))
            }
            "sendWebhook" => {
                self.ctx
                    .gatekeeper
                    .require(plugin_id, Capability::HttpFetch)?;
                let body: ReviewWebhookReq = serde_json::from_value(req.payload)
                    .map_err(|e| KernelError::InvalidArgument(e.to_string()))?;
                let cfg = match body.config_override {
                    Some(c) => c,
                    None => self.reviews.get_workspace_config(&body.workspace_id)?.webhook,
                };
                let res = send_webhook(&cfg, &body.title, &body.markdown)?;
                serde_json::to_value(res).map_err(|e| KernelError::Internal(e.to_string()))
            }
            _ => Err(KernelError::InvalidArgument(format!(
                "unknown action 'review.{}'",
                req.action
            ))),
        }
    }
}
