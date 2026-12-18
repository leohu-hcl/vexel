use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use vexel_kernel::{
    AssetEntry, AssetLocator, Capability, CapabilityGatekeeper, ChangeKind, ReviewStatus,
    WorkspaceConfig, WorkspaceStore,
};
use vexel_plugin_agent::{
    AgentEngine, AgentGlobalConfig, AgentRiskLevel, AgentToolKind, AgentVerdict,
    SingleReviewTarget,
};
use vexel_plugin_local::scan_local_folder;
use vexel_plugin_nas::normalize_nas_path;
use vexel_plugin_review::{
    execute_sync, generate_html_report, generate_markdown_report, parse_review_status,
    preview_sync, resolve_asset_review_hash, run_lint_and_governance, send_webhook,
    BatchReviewItemInput, ExportSyncConfig, ReportAssetRow, ReviewEngine, SyncItemInput,
    WebhookConfig, WorkspaceReviewConfig,
};
use vexel_plugin_snapshot::SnapshotEngine;

use crate::HostState;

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
    format: Option<String>, // "html" | "md"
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

fn workspace_root_path(ws: &WorkspaceConfig) -> Result<PathBuf, String> {
    let raw = ws
        .settings
        .get("rootPath")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("工作区 '{}' 缺少 rootPath 配置", ws.id))?;
    Ok(normalize_nas_path(raw))
}

fn resolve_entry_file_path(
    entry: &AssetEntry,
    ws: &WorkspaceConfig,
    snapshots: &SnapshotEngine,
) -> Option<PathBuf> {
    match &entry.asset_ref.locator {
        AssetLocator::Cas { sha256, .. } if !sha256.is_empty() && !sha256.starts_with("meta:") => {
            snapshots.resolve_cas_blob(sha256).ok()
        }
        AssetLocator::Disk { abs_path } if !abs_path.is_empty() => Some(PathBuf::from(abs_path)),
        _ => workspace_root_path(ws)
            .ok()
            .map(|r| r.join(entry.asset_ref.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))),
    }
}

fn change_str(change: ChangeKind) -> &'static str {
    match change {
        ChangeKind::Added => "added",
        ChangeKind::Modified => "modified",
        ChangeKind::Deleted => "deleted",
        ChangeKind::Renamed => "renamed",
    }
}

fn collect_entries_for_review(
    ws: &WorkspaceConfig,
    snapshots: &SnapshotEngine,
    rev_id: Option<&str>,
    from_rev: Option<&str>,
    to_rev: Option<&str>,
) -> Result<(Vec<(String, Option<String>, AssetEntry, Option<AssetEntry>)>, String), String> {
    let root_hint = workspace_root_path(ws).ok();

    if let (Some(f), Some(t)) = (from_rev, to_rev) {
        let diff = snapshots
            .diff_revisions_sync(&ws.id, f, t, root_hint.as_deref())
            .map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(diff.items.len());
        for item in diff.items {
            if let Some(asset) = item.new_asset.clone().or_else(|| item.old_asset.clone()) {
                out.push((
                    change_str(item.change).to_string(),
                    item.prev_rel_path,
                    asset,
                    item.old_asset,
                ));
            }
        }
        let scope = format!(
            "diff:{}->{}",
            diff.from_rev
                .as_ref()
                .map(|r| r.id.as_str())
                .unwrap_or("empty"),
            diff.to_rev.id
        );
        return Ok((out, scope));
    }

    if let Some(rid) = rev_id.filter(|s| !s.trim().is_empty()) {
        let revs = snapshots
            .list_revisions_sync(&ws.id)
            .map_err(|e| e.to_string())?;
        let resolved = if rid.eq_ignore_ascii_case("latest") {
            revs.first()
                .map(|r| r.id.clone())
                .ok_or_else(|| "工作区尚无快照版本".to_string())?
        } else {
            rid.to_string()
        };
        let entries = snapshots
            .list_revision_entries(&ws.id, &resolved, root_hint.as_deref())
            .map_err(|e| e.to_string())?;
        let out = entries
            .into_iter()
            .map(|e| ("snapshot".to_string(), None, e, None))
            .collect();
        return Ok((out, format!("snapshot:{resolved}")));
    }

    // Default: if workspace has revisions, still allow reviewing live folder OR latest snapshot
    if ws.source_kind == "nas" && ws.version_provider.is_some() {
        if let Ok(revs) = snapshots.list_revisions_sync(&ws.id) {
            if let Some(latest) = revs.first() {
                let entries = snapshots
                    .list_revision_entries(&ws.id, &latest.id, root_hint.as_deref())
                    .map_err(|e| e.to_string())?;
                let out = entries
                    .into_iter()
                    .map(|e| ("snapshot".to_string(), None, e, None))
                    .collect();
                return Ok((out, format!("snapshot:{}", latest.id)));
            }
        }
    }

    let root = workspace_root_path(ws)?;
    let scan = scan_local_folder(&ws.id, &root).map_err(|e| e.to_string())?;
    let out = scan
        .entries
        .into_iter()
        .map(|e| ("live".to_string(), None, e, None))
        .collect();
    Ok((out, "live-folder".to_string()))
}

fn build_sync_inputs(
    ws: &WorkspaceConfig,
    snapshots: &SnapshotEngine,
    reviews: &ReviewEngine,
    req: &ReviewSyncReq,
) -> Result<Vec<SyncItemInput>, String> {
    let (entries, _) = collect_entries_for_review(
        ws,
        snapshots,
        req.rev_id.as_deref(),
        req.from_rev.as_deref(),
        req.to_rev.as_deref(),
    )?;
    let lookup = reviews
        .build_review_lookup(&ws.id)
        .map_err(|e| e.to_string())?;
    let explicit: Option<HashSet<String>> = req.rel_paths.as_ref().map(|v| {
        v.iter()
            .map(|s| s.trim().replace('\\', "/"))
            .filter(|s| !s.is_empty())
            .collect()
    });
    let target_status = match req.status_filter.as_deref() {
        Some(s) if !s.trim().is_empty() => parse_review_status(s).map_err(|e| e.to_string())?,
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
        let Some(src_path) = resolve_entry_file_path(&asset, ws, snapshots) else {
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

#[allow(clippy::too_many_arguments)]
pub fn try_dispatch_m5(
    app: &AppHandle,
    gatekeeper: &Arc<CapabilityGatekeeper>,
    workspaces: &Arc<WorkspaceStore>,
    snapshots: &Arc<SnapshotEngine>,
    reviews: &Arc<ReviewEngine>,
    agents: &Arc<AgentEngine>,
    plugin_id: &str,
    namespace: &str,
    action: &str,
    payload: &Value,
) -> Option<Result<Value, String>> {
    if namespace == "review" {
        if let Err(e) = gatekeeper.require_enabled("vexel.workflow.review") {
            return Some(Err(format!(
                "审核门禁插件（vexel.workflow.review）已停用，无法执行 review.{action}: {e}"
            )));
        }
    } else if namespace == "agent" {
        if let Err(e) = gatekeeper.require_enabled("vexel.workflow.agent") {
            return Some(Err(format!(
                "AI 审图插件（vexel.workflow.agent）已停用，无法执行 agent.{action}: {e}"
            )));
        }
    }

    match (namespace, action) {
        ("review", "get") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: ReviewGetReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let rec = reviews
                .get_review_for_asset(&req.workspace_id, &req.rel_path, &req.content_hash)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        })()),
        ("review", "list") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: ReviewListReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            let (raw_items, scope) = collect_entries_for_review(
                &ws,
                snapshots,
                req.rev_id.as_deref(),
                req.from_rev.as_deref(),
                req.to_rev.as_deref(),
            )?;
            let lookup = reviews
                .build_review_lookup(&ws.id)
                .map_err(|e| e.to_string())?;

            let mut queue = Vec::with_capacity(raw_items.len());
            let mut counts = (0usize, 0usize, 0usize, 0usize, 0usize); // pending, approved, rejected, synced, ignored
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
        })()),
        ("review", "set") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            gatekeeper
                .require(plugin_id, Capability::StoragePluginKv)
                .map_err(|e| e.to_string())?;
            let req: ReviewSetReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let status = parse_review_status(&req.status).map_err(|e| e.to_string())?;
            let rec = reviews
                .set_review_sync(
                    &req.workspace_id,
                    &req.rel_path,
                    &req.content_hash,
                    status,
                    req.human_note,
                    req.consumer_note,
                    req.actor.as_deref().unwrap_or("human"),
                )
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        })()),
        ("review", "batchSet") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            gatekeeper
                .require(plugin_id, Capability::StoragePluginKv)
                .map_err(|e| e.to_string())?;
            let req: ReviewBatchSetReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let list = reviews
                .batch_set_review(
                    &req.workspace_id,
                    &req.items,
                    req.actor.as_deref().unwrap_or("human"),
                )
                .map_err(|e| e.to_string())?;
            serde_json::to_value(list).map_err(|e| e.to_string())
        })()),
        ("review", "getConfig") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: WorkspaceOnlyReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let cfg = reviews
                .get_workspace_config(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(cfg).map_err(|e| e.to_string())
        })()),
        ("review", "setConfig") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            gatekeeper
                .require(plugin_id, Capability::StoragePluginKv)
                .map_err(|e| e.to_string())?;
            let req: ReviewSetConfigReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let saved = reviews
                .set_workspace_config(&req.workspace_id, &req.config)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(saved).map_err(|e| e.to_string())
        })()),
        ("review", "lint") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: ReviewLintReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            let (raw_items, _scope) =
                collect_entries_for_review(&ws, snapshots, req.rev_id.as_deref(), None, None)?;
            let entries: Vec<AssetEntry> = raw_items.into_iter().map(|(_, _, a, _)| a).collect();
            let cfg = reviews
                .get_workspace_config(&ws.id)
                .map_err(|e| e.to_string())?;
            let report = run_lint_and_governance(
                &ws.id,
                &entries,
                |e| resolve_entry_file_path(e, &ws, snapshots),
                &cfg.lint_rules,
            );
            serde_json::to_value(report).map_err(|e| e.to_string())
        })()),
        ("review", "generateReport") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: ReviewReportReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            if req.out_path.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                gatekeeper
                    .require(plugin_id, Capability::FsWorkspaceWrite)
                    .map_err(|e| e.to_string())?;
            }
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            let (raw_items, scope) = collect_entries_for_review(
                &ws,
                snapshots,
                req.rev_id.as_deref(),
                req.from_rev.as_deref(),
                req.to_rev.as_deref(),
            )?;
            let lookup = reviews
                .build_review_lookup(&ws.id)
                .map_err(|e| e.to_string())?;
            let ai_items = agents.list_item_reviews(&ws.id, None, 200).unwrap_or_default();
            let mut ai_by_path: HashMap<String, String> = HashMap::new();
            for ai in ai_items {
                ai_by_path
                    .entry(ai.rel_path)
                    .or_insert_with(|| ai.verdict.as_str().to_string());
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

            let format = req.format.unwrap_or_else(|| "html".into());
            let title = req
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
            if let Some(out_str) = req.out_path.filter(|s| !s.trim().is_empty()) {
                let p = PathBuf::from(out_str);
                reviews
                    .write_report_file(&p, &content)
                    .map_err(|e| e.to_string())?;
                saved_path = Some(p.to_string_lossy().to_string());
            }

            Ok(json!({
                "format": format,
                "title": title,
                "itemCount": rows.len(),
                "savedPath": saved_path,
                "content": content,
            }))
        })()),
        ("review", "previewSync") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: ReviewSyncReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            let ws_cfg = reviews
                .get_workspace_config(&ws.id)
                .map_err(|e| e.to_string())?;
            let sync_cfg = req.config_override.clone().unwrap_or(ws_cfg.export_sync);
            let items = build_sync_inputs(&ws, snapshots, reviews, &req)?;
            let preview = preview_sync(&ws.id, &sync_cfg, &items).map_err(|e| e.to_string())?;
            serde_json::to_value(preview).map_err(|e| e.to_string())
        })()),
        ("review", "executeSync") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceWrite)
                .map_err(|e| e.to_string())?;
            let req: ReviewSyncReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            let ws_cfg = reviews
                .get_workspace_config(&ws.id)
                .map_err(|e| e.to_string())?;
            let sync_cfg = req.config_override.clone().unwrap_or(ws_cfg.export_sync);
            let items = build_sync_inputs(&ws, snapshots, reviews, &req)?;
            let res = execute_sync(&ws.id, &reviews.backups_dir(), &sync_cfg, &items)
                .map_err(|e| e.to_string())?;
            let _ = reviews.record_sync_result(&res);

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
                let _ = reviews.batch_set_review(&ws.id, &batch, "sync");
            }

            if req.notify_webhook.unwrap_or(false) && ws_cfg.webhook.enabled {
                if gatekeeper.require(plugin_id, Capability::HttpFetch).is_ok() {
                    let body = format!(
                        "- 工作区：**{}**\n- 目标工程：`{}`\n- 新增：{} · 覆盖：{} · 跳过相同：{} · Unity `.meta` 回写：{}",
                        ws.name,
                        res.target_root,
                        res.exported_count,
                        res.overwritten_count,
                        res.skipped_identical_count,
                        res.unity_meta_updated_count
                    );
                    let _ = send_webhook(&ws_cfg.webhook, &format!("Vexel 资产同步完成 — {}", ws.name), &body);
                }
            }

            serde_json::to_value(res).map_err(|e| e.to_string())
        })()),
        ("review", "listSyncLogs") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: WorkspaceOnlyReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let logs = reviews
                .list_sync_logs(&req.workspace_id, 20)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(logs).map_err(|e| e.to_string())
        })()),
        ("review", "sendWebhook") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::HttpFetch)
                .map_err(|e| e.to_string())?;
            let req: ReviewWebhookReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let cfg = match req.config_override {
                Some(c) => c,
                None => reviews
                    .get_workspace_config(&req.workspace_id)
                    .map_err(|e| e.to_string())?
                    .webhook,
            };
            let res = send_webhook(&cfg, &req.title, &req.markdown).map_err(|e| e.to_string())?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        })()),

        // ===================== AI Agent Multi-CLI Orchestration =====================
        ("agent", "getConfig") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let cfg = agents.get_config().map_err(|e| e.to_string())?;
            serde_json::to_value(cfg).map_err(|e| e.to_string())
        })()),
        ("agent", "setConfig") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            gatekeeper
                .require(plugin_id, Capability::StoragePluginKv)
                .map_err(|e| e.to_string())?;
            let cfg: AgentGlobalConfig =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let saved = agents.set_config(&cfg).map_err(|e| e.to_string())?;
            serde_json::to_value(saved).map_err(|e| e.to_string())
        })()),
        ("agent", "detectTools") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::ProcessSidecar)
                .map_err(|e| e.to_string())?;
            let tools = agents.detect_tools().map_err(|e| e.to_string())?;
            serde_json::to_value(tools).map_err(|e| e.to_string())
        })()),
        ("agent", "fetchModels") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::ProcessSidecar)
                .map_err(|e| e.to_string())?;
            let req: AgentToolReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let tool = AgentToolKind::parse(&req.tool).map_err(|e| e.to_string())?;
            let models = agents.fetch_models(tool).map_err(|e| e.to_string())?;
            serde_json::to_value(models).map_err(|e| e.to_string())
        })()),
        ("agent", "testTool") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::ProcessSidecar)
                .map_err(|e| e.to_string())?;
            let req: AgentToolReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let tool = AgentToolKind::parse(&req.tool).map_err(|e| e.to_string())?;
            let res = agents.test_tool(tool).map_err(|e| e.to_string())?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        })()),
        ("agent", "cancel") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::ProcessSidecar)
                .map_err(|e| e.to_string())?;
            let req: AgentCancelReq =
                serde_json::from_value(payload.clone()).unwrap_or(AgentCancelReq {
                    run_id: "*".into(),
                });
            let cancelled = agents.cancel_run(&req.run_id);
            Ok(json!({ "cancelled": cancelled }))
        })()),
        ("agent", "runSingle") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::ProcessSidecar)
                .map_err(|e| e.to_string())?;
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: AgentRunSingleReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;

            let source_path = match req.sha256.as_deref() {
                Some(h) if !h.is_empty() && !h.starts_with("meta:") => {
                    snapshots.resolve_cas_blob(h).map_err(|e| e.to_string())?
                }
                _ => workspaces
                    .resolve_scoped_path(&ws.id, &req.rel_path)
                    .map_err(|e| e.to_string())?,
            };
            let compare_source_path = req.compare_sha256.as_deref().and_then(|h| {
                if !h.is_empty() && !h.starts_with("meta:") {
                    snapshots.resolve_cas_blob(h).ok()
                } else {
                    None
                }
            });
            let meta = std::fs::metadata(&source_path).ok();
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let ext = vexel_plugin_media::extension_lower(&req.rel_path);
            let dims = vexel_plugin_media::probe_dimensions_fast(&source_path, &ext);
            let content_hash = req
                .content_hash
                .or(req.sha256)
                .unwrap_or_else(|| format!("live:{size_bytes}"));
            let existing_note = reviews
                .get_review_for_asset(&ws.id, &req.rel_path, &content_hash)
                .ok()
                .flatten()
                .map(|r| r.human_note)
                .unwrap_or_default();

            let tool_override = match req.tool.as_deref() {
                Some(t) if !t.trim().is_empty() => {
                    Some(AgentToolKind::parse(t).map_err(|e| e.to_string())?)
                }
                _ => None,
            };
            let run_id = req
                .run_id
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| Uuid::new_v4().to_string());

            let target = SingleReviewTarget {
                workspace_id: ws.id.clone(),
                rel_path: req.rel_path.clone(),
                content_hash: content_hash.clone(),
                source_path,
                compare_source_path,
                width: dims.map(|d| d.0),
                height: dims.map(|d| d.1),
                size_bytes,
                change: req.change.unwrap_or_else(|| "current".into()),
                existing_note,
                lint_hints: Vec::new(),
            };

            let app_clone = app.clone();
            let cb = move |ev: vexel_plugin_agent::AgentStreamEvent| {
                let _ = app_clone.emit("vexel:agent-stream", &ev);
            };
            let rec = agents
                .run_single_review(&run_id, tool_override, &target, Some(&cb))
                .map_err(|e| e.to_string())?;

            // Optional review gate writeback according to configured policy (only when review plugin is enabled)
            if gatekeeper.is_enabled("vexel.workflow.review") {
                if let Ok(cfg) = agents.get_config() {
                let note = if !rec.suggested_note.is_empty() {
                    format!("[AI/{}] {}", rec.tool, rec.suggested_note)
                } else {
                    format!("[AI/{}] {}", rec.tool, rec.summary)
                };
                match cfg.writeback_mode.as_str() {
                    "mark_rejected" if rec.verdict == AgentVerdict::Reject => {
                        let _ = reviews.set_review_sync(
                            &ws.id,
                            &rec.rel_path,
                            &rec.content_hash,
                            ReviewStatus::Rejected,
                            Some(note),
                            None,
                            "agent",
                        );
                    }
                    "auto_approve_low_risk" => {
                        if rec.verdict == AgentVerdict::Approve && rec.risk == AgentRiskLevel::Low {
                            let _ = reviews.set_review_sync(
                                &ws.id,
                                &rec.rel_path,
                                &rec.content_hash,
                                ReviewStatus::Approved,
                                Some(note),
                                None,
                                "agent",
                            );
                        } else if rec.verdict == AgentVerdict::Reject {
                            let _ = reviews.set_review_sync(
                                &ws.id,
                                &rec.rel_path,
                                &rec.content_hash,
                                ReviewStatus::Rejected,
                                Some(note),
                                None,
                                "agent",
                            );
                        }
                    }
                    _ => {}
                }
            }
            }

            serde_json::to_value(rec).map_err(|e| e.to_string())
        })()),
        ("agent", "runDirectory") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::ProcessSidecar)
                .map_err(|e| e.to_string())?;
            gatekeeper
                .require(plugin_id, Capability::FsWorkspaceRead)
                .map_err(|e| e.to_string())?;
            let req: AgentRunDirectoryReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let ws = workspaces
                .get(&req.workspace_id)
                .map_err(|e| e.to_string())?;
            let (raw_items, _) =
                collect_entries_for_review(&ws, snapshots, req.rev_id.as_deref(), None, None)?;
            let dir_clean = req
                .dir_prefix
                .trim()
                .replace('\\', "/")
                .trim_matches('/')
                .to_string();
            let explicit_set: Option<HashSet<String>> = req.rel_paths.as_ref().map(|v| {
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
                let Some(src_path) = resolve_entry_file_path(&asset, &ws, snapshots) else {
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

            let tool_override = match req.tool.as_deref() {
                Some(t) if !t.trim().is_empty() => {
                    Some(AgentToolKind::parse(t).map_err(|e| e.to_string())?)
                }
                _ => None,
            };
            let run_id = req
                .run_id
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let app_clone = app.clone();
            let cb = move |ev: vexel_plugin_agent::AgentStreamEvent| {
                let _ = app_clone.emit("vexel:agent-stream", &ev);
            };
            let rec = agents
                .run_directory_review(
                    &run_id,
                    &ws.id,
                    &dir_clean,
                    tool_override,
                    &targets,
                    req.max_images.unwrap_or(12),
                    Some(&cb),
                )
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        })()),
        ("agent", "listItemReviews") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: AgentListReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let list = agents
                .list_item_reviews(&req.workspace_id, req.rel_path.as_deref(), req.limit.unwrap_or(50))
                .map_err(|e| e.to_string())?;
            serde_json::to_value(list).map_err(|e| e.to_string())
        })()),
        ("agent", "listDirectoryReviews") => Some((|| {
            gatekeeper
                .require(plugin_id, Capability::AssetsRead)
                .map_err(|e| e.to_string())?;
            let req: AgentListReq =
                serde_json::from_value(payload.clone()).map_err(|e| e.to_string())?;
            let list = agents
                .list_directory_reviews(&req.workspace_id, req.limit.unwrap_or(20))
                .map_err(|e| e.to_string())?;
            serde_json::to_value(list).map_err(|e| e.to_string())
        })()),
        _ => None,
    }
}

/// Polls SQLite `PRAGMA data_version` of `reviews.db` every 3 seconds so external `vexel-cli`
/// mutations trigger an automatic live refresh in the desktop Review Gate UI without self-refresh loops.
/// Stays completely idle when `vexel.workflow.review` is disabled.
pub fn start_review_wal_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let (gatekeeper, reviews) = {
            let state = app.state::<HostState>();
            (state.gatekeeper.clone(), state.reviews.clone())
        };
        let reviews_init = reviews.clone();
        let mut last_version = tokio::task::spawn_blocking(move || {
            reviews_init.external_data_version().unwrap_or(0)
        })
        .await
        .unwrap_or(0);
        let mut interval = tokio::time::interval(Duration::from_secs(3));
        interval.tick().await;
        loop {
            interval.tick().await;
            if !gatekeeper.is_enabled("vexel.workflow.review") {
                continue;
            }
            let reviews_poll = reviews.clone();
            let current = tokio::task::spawn_blocking(move || {
                reviews_poll.external_data_version().unwrap_or(last_version)
            })
            .await
            .unwrap_or(last_version);
            if current != last_version {
                last_version = current;
                let _ = app.emit(
                    "vexel:review-external-change",
                    json!({
                        "dataVersion": current,
                        "timestampMs": chrono::Utc::now().timestamp_millis(),
                    }),
                );
            }
        }
    });
}
