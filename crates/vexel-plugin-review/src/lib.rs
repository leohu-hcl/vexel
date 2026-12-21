use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use async_trait::async_trait;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use vexel_kernel::{
    AssetReviewKey, KernelError, KernelResult, ReviewRecord, ReviewService, ReviewStatus,
    ReviewStore, StorageContributor, StorageContributorReport,
};

pub mod lint;
pub mod report;
pub mod sync;
pub mod webhook;

pub use lint::{
    run_lint_and_governance, AssetGovernanceSummary, DuplicateGroup, FormatBucket, HeavyAssetItem,
    LintGovernanceReport, LintIssue, LintRules, LintSeverity,
};
pub use report::{generate_html_report, generate_markdown_report, ReportAssetRow};
pub use sync::{
    execute_sync, parse_nine_slice_from_note, preview_sync, resolve_target_rel_path,
    write_unity_meta_sprite_border, ExportSyncConfig, PathMappingRule, SyncExecutionResult,
    SyncItemInput, SyncItemOutcome, SyncPreviewItem, SyncPreviewResult,
};
pub use webhook::{
    build_webhook_payload, send_webhook, WebhookConfig, WebhookKind, WebhookSendResult,
};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewConfig {
    #[serde(default)]
    pub lint_rules: LintRules,
    #[serde(default)]
    pub export_sync: ExportSyncConfig,
    #[serde(default)]
    pub webhook: WebhookConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecordView {
    pub workspace_id: String,
    pub rel_path: String,
    pub content_hash: String,
    pub status: ReviewStatus,
    pub human_note: String,
    pub consumer_note: String,
    pub actor: String,
    pub updated_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHistoryEntry {
    pub id: String,
    pub workspace_id: String,
    pub target_root: String,
    pub exported_count: usize,
    pub overwritten_count: usize,
    pub skipped_identical_count: usize,
    pub failed_count: usize,
    pub unity_meta_updated_count: usize,
    pub backup_dir: Option<String>,
    pub created_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchReviewItemInput {
    pub rel_path: String,
    #[serde(default)]
    pub content_hash: String,
    pub status: ReviewStatus,
    pub human_note: Option<String>,
    pub consumer_note: Option<String>,
}

fn status_to_str(status: ReviewStatus) -> &'static str {
    match status {
        ReviewStatus::Pending => "pending",
        ReviewStatus::Approved => "approved",
        ReviewStatus::Rejected => "rejected",
        ReviewStatus::Synced => "synced",
        ReviewStatus::Ignored => "ignored",
    }
}

pub fn parse_review_status(raw: &str) -> KernelResult<ReviewStatus> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "pending" => Ok(ReviewStatus::Pending),
        "approved" | "approve" | "pass" => Ok(ReviewStatus::Approved),
        "rejected" | "reject" | "fail" => Ok(ReviewStatus::Rejected),
        "synced" | "sync" => Ok(ReviewStatus::Synced),
        "ignored" | "ignore" => Ok(ReviewStatus::Ignored),
        other => Err(KernelError::InvalidArgument(format!(
            "不支持的审核状态 '{other}'（可选：pending / approved / rejected / synced / ignored）"
        ))),
    }
}

fn normalize_rel_path(raw: &str) -> String {
    raw.trim().replace('\\', "/").trim_start_matches('/').to_string()
}

pub use vexel_kernel::resolve_asset_review_hash;

pub struct ReviewEngine {
    root_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl ReviewEngine {
    pub fn open(root_dir: impl Into<PathBuf>) -> KernelResult<Self> {
        let root_dir = root_dir.into();
        fs::create_dir_all(&root_dir)?;
        fs::create_dir_all(root_dir.join("sync_backups"))?;

        let db_path = root_dir.join("reviews.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| KernelError::Internal(format!("打开 reviews.db 失败: {e}")))?;

        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS reviews (
                workspace_id  TEXT NOT NULL,
                rel_path      TEXT NOT NULL,
                content_hash  TEXT NOT NULL,
                status        TEXT NOT NULL,
                human_note    TEXT NOT NULL DEFAULT '',
                consumer_note TEXT NOT NULL DEFAULT '',
                actor         TEXT NOT NULL DEFAULT 'human',
                updated_ms    INTEGER NOT NULL,
                PRIMARY KEY (workspace_id, rel_path, content_hash)
            );
            CREATE INDEX IF NOT EXISTS idx_reviews_ws_path
                ON reviews(workspace_id, rel_path, updated_ms DESC);

            CREATE TABLE IF NOT EXISTS workspace_review_configs (
                workspace_id  TEXT PRIMARY KEY,
                config_json   TEXT NOT NULL,
                updated_ms    INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_logs (
                id                       TEXT PRIMARY KEY,
                workspace_id             TEXT NOT NULL,
                target_root              TEXT NOT NULL,
                exported_count           INTEGER NOT NULL,
                overwritten_count        INTEGER NOT NULL,
                skipped_identical_count  INTEGER NOT NULL,
                failed_count             INTEGER NOT NULL,
                unity_meta_updated_count INTEGER NOT NULL,
                backup_dir               TEXT,
                created_ms               INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sync_logs_ws
                ON sync_logs(workspace_id, created_ms DESC);
            "#,
        )
        .map_err(|e| KernelError::Internal(format!("初始化 reviews.db 表结构失败: {e}")))?;

        Ok(Self {
            root_dir,
            conn: Mutex::new(conn),
        })
    }

    pub fn backups_dir(&self) -> PathBuf {
        self.root_dir.join("sync_backups")
    }

    pub fn db_path(&self) -> PathBuf {
        self.root_dir.join("reviews.db")
    }

    pub fn checkpoint_wal(&self) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }

    pub fn delete_workspace_data(&self, workspace_id: &str) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let _ = conn.execute("DELETE FROM reviews WHERE workspace_id = ?1", params![workspace_id]);
        let _ = conn.execute(
            "DELETE FROM workspace_review_configs WHERE workspace_id = ?1",
            params![workspace_id],
        );
        let _ = conn.execute("DELETE FROM sync_logs WHERE workspace_id = ?1", params![workspace_id]);
        Ok(())
    }

    /// Lightweight WAL change marker combining SQLite `PRAGMA data_version` and row watermarks
    /// so external `vexel-cli` mutations are detected by desktop within seconds.
    pub fn db_change_marker(&self) -> KernelResult<String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let data_ver: i64 = conn
            .query_row("PRAGMA data_version;", [], |r| r.get(0))
            .unwrap_or(0);
        let (rev_cnt, rev_max): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(updated_ms), 0) FROM reviews",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        let (cfg_cnt, cfg_max): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(updated_ms), 0) FROM workspace_review_configs",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        Ok(format!("{data_ver}:{rev_cnt}:{rev_max}:{cfg_cnt}:{cfg_max}"))
    }

    /// Returns SQLite `PRAGMA data_version`, which increments ONLY when another
    /// connection (e.g. `vexel-cli`) commits a transaction — never on this connection's
    /// own writes — preventing redundant full-queue reloads after every in-app click.
    pub fn external_data_version(&self) -> KernelResult<i64> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        conn.query_row("PRAGMA data_version;", [], |r| r.get(0))
            .map_err(|e| KernelError::Internal(e.to_string()))
    }

    pub fn get_review_sync(&self, key: &AssetReviewKey) -> KernelResult<Option<ReviewRecordView>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let rel = normalize_rel_path(&key.rel_path);

        // 1. Try exact (workspace_id, rel_path, content_hash) match first
        let exact = if !key.content_hash.trim().is_empty() {
            conn.query_row(
                r#"
                SELECT workspace_id, rel_path, content_hash, status, human_note, consumer_note, actor, updated_ms
                FROM reviews
                WHERE workspace_id = ?1 AND rel_path = ?2 AND content_hash = ?3
                "#,
                params![key.workspace_id, rel, key.content_hash],
                row_to_review_view,
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?
        } else {
            None
        };

        if exact.is_some() {
            return Ok(exact);
        }

        // 2. Fallback to wildcard (empty hash) or latest entry for same path when caller omitted hash
        let sql = if key.content_hash.trim().is_empty() {
            r#"
            SELECT workspace_id, rel_path, content_hash, status, human_note, consumer_note, actor, updated_ms
            FROM reviews
            WHERE workspace_id = ?1 AND rel_path = ?2
            ORDER BY updated_ms DESC LIMIT 1
            "#
        } else {
            r#"
            SELECT workspace_id, rel_path, content_hash, status, human_note, consumer_note, actor, updated_ms
            FROM reviews
            WHERE workspace_id = ?1 AND rel_path = ?2 AND content_hash = ''
            ORDER BY updated_ms DESC LIMIT 1
            "#
        };
        conn.query_row(sql, params![key.workspace_id, rel], row_to_review_view)
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))
    }

    /// O(1) indexed single-asset review lookup matching `ReviewLookup::find` precedence:
    /// exact `(workspace_id, rel_path, content_hash)` -> wildcard empty hash -> latest record for `(workspace_id, rel_path)`.
    pub fn get_review_for_asset(
        &self,
        workspace_id: &str,
        rel_path: &str,
        content_hash: &str,
    ) -> KernelResult<Option<ReviewRecordView>> {
        let key = AssetReviewKey {
            workspace_id: workspace_id.to_string(),
            rel_path: rel_path.to_string(),
            content_hash: content_hash.trim().to_string(),
        };
        if let Some(hit) = self.get_review_sync(&key)? {
            return Ok(Some(hit));
        }
        if !key.content_hash.is_empty() {
            let latest_key = AssetReviewKey {
                workspace_id: workspace_id.to_string(),
                rel_path: rel_path.to_string(),
                content_hash: String::new(),
            };
            return self.get_review_sync(&latest_key);
        }
        Ok(None)
    }

    pub fn set_review_sync(
        &self,
        workspace_id: &str,
        rel_path: &str,
        content_hash: &str,
        status: ReviewStatus,
        human_note: Option<String>,
        consumer_note: Option<String>,
        actor: &str,
    ) -> KernelResult<ReviewRecordView> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let rel = normalize_rel_path(rel_path);
        let hash = content_hash.trim().to_string();
        let now = Utc::now().timestamp_millis();

        let existing = conn
            .query_row(
                r#"
                SELECT human_note, consumer_note
                FROM reviews
                WHERE workspace_id = ?1 AND rel_path = ?2 AND content_hash = ?3
                "#,
                params![workspace_id, rel, hash],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        let (prev_human, prev_consumer) = existing.unwrap_or_default();
        let next_human = human_note.unwrap_or(prev_human);
        let next_consumer = consumer_note.unwrap_or(prev_consumer);

        conn.execute(
            r#"
            INSERT INTO reviews (workspace_id, rel_path, content_hash, status, human_note, consumer_note, actor, updated_ms)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(workspace_id, rel_path, content_hash) DO UPDATE SET
                status = excluded.status,
                human_note = excluded.human_note,
                consumer_note = excluded.consumer_note,
                actor = excluded.actor,
                updated_ms = excluded.updated_ms
            "#,
            params![
                workspace_id,
                rel,
                hash,
                status_to_str(status),
                next_human,
                next_consumer,
                actor,
                now
            ],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;

        Ok(ReviewRecordView {
            workspace_id: workspace_id.to_string(),
            rel_path: rel,
            content_hash: hash,
            status,
            human_note: next_human,
            consumer_note: next_consumer,
            actor: actor.to_string(),
            updated_ms: now,
        })
    }

    pub fn batch_set_review(
        &self,
        workspace_id: &str,
        items: &[BatchReviewItemInput],
        actor: &str,
    ) -> KernelResult<Vec<ReviewRecordView>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let now = Utc::now().timestamp_millis();
        let tx = conn
            .transaction()
            .map_err(|e| KernelError::Internal(format!("开启批量审核事务失败: {e}")))?;

        let mut results = Vec::with_capacity(items.len());
        {
            let mut select_stmt = tx
                .prepare_cached(
                    r#"
                    SELECT human_note, consumer_note
                    FROM reviews
                    WHERE workspace_id = ?1 AND rel_path = ?2 AND content_hash = ?3
                    "#,
                )
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            let mut upsert_stmt = tx
                .prepare_cached(
                    r#"
                    INSERT INTO reviews (workspace_id, rel_path, content_hash, status, human_note, consumer_note, actor, updated_ms)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                    ON CONFLICT(workspace_id, rel_path, content_hash) DO UPDATE SET
                        status = excluded.status,
                        human_note = excluded.human_note,
                        consumer_note = excluded.consumer_note,
                        actor = excluded.actor,
                        updated_ms = excluded.updated_ms
                    "#,
                )
                .map_err(|e| KernelError::Internal(e.to_string()))?;

            for item in items {
                let rel = normalize_rel_path(&item.rel_path);
                let hash = item.content_hash.trim().to_string();
                let existing = select_stmt
                    .query_row(params![workspace_id, rel, hash], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .optional()
                    .map_err(|e| KernelError::Internal(e.to_string()))?;

                let (prev_human, prev_consumer) = existing.unwrap_or_default();
                let next_human = item.human_note.clone().unwrap_or(prev_human);
                let next_consumer = item.consumer_note.clone().unwrap_or(prev_consumer);

                upsert_stmt
                    .execute(params![
                        workspace_id,
                        rel,
                        hash,
                        status_to_str(item.status),
                        next_human,
                        next_consumer,
                        actor,
                        now
                    ])
                    .map_err(|e| KernelError::Internal(e.to_string()))?;

                results.push(ReviewRecordView {
                    workspace_id: workspace_id.to_string(),
                    rel_path: rel,
                    content_hash: hash,
                    status: item.status,
                    human_note: next_human,
                    consumer_note: next_consumer,
                    actor: actor.to_string(),
                    updated_ms: now,
                });
            }
        }
        tx.commit()
            .map_err(|e| KernelError::Internal(format!("提交批量审核事务失败: {e}")))?;
        Ok(results)
    }

    pub fn list_reviews(&self, workspace_id: &str) -> KernelResult<Vec<ReviewRecordView>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                r#"
                SELECT workspace_id, rel_path, content_hash, status, human_note, consumer_note, actor, updated_ms
                FROM reviews
                WHERE workspace_id = ?1
                ORDER BY updated_ms DESC, rel_path ASC
                "#,
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id], row_to_review_view)
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| KernelError::Internal(e.to_string()))?);
        }
        Ok(out)
    }

    /// Resolves the best matching review record for each `(rel_path, content_hash)` pair.
    pub fn build_review_lookup(&self, workspace_id: &str) -> KernelResult<ReviewLookup> {
        let all = self.list_reviews(workspace_id)?;
        let mut exact: HashMap<(String, String), ReviewRecordView> = HashMap::new();
        let mut latest_by_path: HashMap<String, ReviewRecordView> = HashMap::new();

        for rec in all {
            exact.insert((rec.rel_path.clone(), rec.content_hash.clone()), rec.clone());
            latest_by_path
                .entry(rec.rel_path.clone())
                .and_modify(|cur| {
                    if rec.updated_ms > cur.updated_ms {
                        *cur = rec.clone();
                    }
                })
                .or_insert(rec);
        }
        Ok(ReviewLookup {
            exact,
            latest_by_path,
        })
    }

    pub fn get_workspace_config(&self, workspace_id: &str) -> KernelResult<WorkspaceReviewConfig> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT config_json FROM workspace_review_configs WHERE workspace_id = ?1",
                params![workspace_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        match raw {
            Some(s) => serde_json::from_str(&s)
                .map_err(|e| KernelError::Internal(format!("解析审核配置 JSON 失败: {e}"))),
            None => Ok(WorkspaceReviewConfig::default()),
        }
    }

    pub fn set_workspace_config(
        &self,
        workspace_id: &str,
        config: &WorkspaceReviewConfig,
    ) -> KernelResult<WorkspaceReviewConfig> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let json_str = serde_json::to_string(config)
            .map_err(|e| KernelError::Internal(format!("序列化审核配置失败: {e}")))?;
        let now = Utc::now().timestamp_millis();

        conn.execute(
            r#"
            INSERT INTO workspace_review_configs (workspace_id, config_json, updated_ms)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(workspace_id) DO UPDATE SET
                config_json = excluded.config_json,
                updated_ms = excluded.updated_ms
            "#,
            params![workspace_id, json_str, now],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        Ok(config.clone())
    }

    pub fn record_sync_result(&self, res: &SyncExecutionResult) -> KernelResult<SyncHistoryEntry> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();

        conn.execute(
            r#"
            INSERT INTO sync_logs (
                id, workspace_id, target_root, exported_count, overwritten_count,
                skipped_identical_count, failed_count, unity_meta_updated_count, backup_dir, created_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            "#,
            params![
                id,
                res.workspace_id,
                res.target_root,
                res.exported_count as i64,
                res.overwritten_count as i64,
                res.skipped_identical_count as i64,
                res.failed_count as i64,
                res.unity_meta_updated_count as i64,
                res.backup_dir,
                now
            ],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;

        Ok(SyncHistoryEntry {
            id,
            workspace_id: res.workspace_id.clone(),
            target_root: res.target_root.clone(),
            exported_count: res.exported_count,
            overwritten_count: res.overwritten_count,
            skipped_identical_count: res.skipped_identical_count,
            failed_count: res.failed_count,
            unity_meta_updated_count: res.unity_meta_updated_count,
            backup_dir: res.backup_dir.clone(),
            created_ms: now,
        })
    }

    pub fn list_sync_logs(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> KernelResult<Vec<SyncHistoryEntry>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("reviews db lock poisoned".into()))?;
        let mut stmt = conn
            .prepare(
                r#"
                SELECT id, workspace_id, target_root, exported_count, overwritten_count,
                       skipped_identical_count, failed_count, unity_meta_updated_count, backup_dir, created_ms
                FROM sync_logs
                WHERE workspace_id = ?1
                ORDER BY created_ms DESC
                LIMIT ?2
                "#,
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id, limit.max(1) as i64], |r| {
                Ok(SyncHistoryEntry {
                    id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    target_root: r.get(2)?,
                    exported_count: r.get::<_, i64>(3)? as usize,
                    overwritten_count: r.get::<_, i64>(4)? as usize,
                    skipped_identical_count: r.get::<_, i64>(5)? as usize,
                    failed_count: r.get::<_, i64>(6)? as usize,
                    unity_meta_updated_count: r.get::<_, i64>(7)? as usize,
                    backup_dir: r.get(8)?,
                    created_ms: r.get(9)?,
                })
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| KernelError::Internal(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn write_report_file(
        &self,
        out_path: &Path,
        content: &str,
    ) -> KernelResult<PathBuf> {
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(out_path, content)?;
        Ok(out_path.to_path_buf())
    }
}

pub struct ReviewLookup {
    exact: HashMap<(String, String), ReviewRecordView>,
    latest_by_path: HashMap<String, ReviewRecordView>,
}

impl ReviewLookup {
    pub fn find(&self, rel_path: &str, content_hash: &str) -> Option<&ReviewRecordView> {
        let rel = normalize_rel_path(rel_path);
        if !content_hash.is_empty() {
            if let Some(hit) = self.exact.get(&(rel.clone(), content_hash.to_string())) {
                return Some(hit);
            }
            if let Some(wild) = self.exact.get(&(rel.clone(), String::new())) {
                return Some(wild);
            }
        }
        self.latest_by_path.get(&rel)
    }
}

fn row_to_review_view(r: &rusqlite::Row<'_>) -> rusqlite::Result<ReviewRecordView> {
    let status_str: String = r.get(3)?;
    let status = parse_review_status(&status_str).unwrap_or(ReviewStatus::Pending);
    Ok(ReviewRecordView {
        workspace_id: r.get(0)?,
        rel_path: r.get(1)?,
        content_hash: r.get(2)?,
        status,
        human_note: r.get(4)?,
        consumer_note: r.get(5)?,
        actor: r.get(6)?,
        updated_ms: r.get(7)?,
    })
}

impl ReviewService for ReviewEngine {
    fn get_human_note(
        &self,
        workspace_id: &str,
        rel_path: &str,
        content_hash: &str,
    ) -> Option<String> {
        self.get_review_for_asset(workspace_id, rel_path, content_hash)
            .ok()
            .flatten()
            .map(|r| r.human_note)
    }

    fn writeback_verdict(
        &self,
        workspace_id: &str,
        rel_path: &str,
        content_hash: &str,
        status: ReviewStatus,
        note: String,
        actor: &str,
    ) -> KernelResult<()> {
        self.set_review_sync(
            workspace_id,
            rel_path,
            content_hash,
            status,
            Some(note),
            None,
            actor,
        )?;
        Ok(())
    }
}

impl StorageContributor for ReviewEngine {
    fn contributor_id(&self) -> &'static str {
        "review-gate"
    }

    fn plugin_id(&self) -> &'static str {
        "vexel.workflow.review"
    }

    fn checkpoint_wal(&self) -> KernelResult<()> {
        ReviewEngine::checkpoint_wal(self)
    }

    fn inspect_storage(&self) -> KernelResult<StorageContributorReport> {
        let db_bytes = fs::metadata(self.db_path()).map(|m| m.len()).unwrap_or(0);
        Ok(StorageContributorReport {
            id: self.contributor_id().into(),
            plugin_id: self.plugin_id().into(),
            label: "审核门禁记录".into(),
            disk_bytes: 0,
            db_bytes,
            has_residual_data: false,
            residual_bytes: 0,
            residual_summary: String::new(),
            residual_detail: String::new(),
            metrics: Vec::new(),
            residual_actions: Vec::new(),
            details: serde_json::Value::Null,
        })
    }

    fn on_workspace_removed(&self, workspace_id: &str) -> KernelResult<()> {
        self.delete_workspace_data(workspace_id)
    }
}

#[async_trait]
impl ReviewStore for ReviewEngine {
    async fn get_review(&self, key: &AssetReviewKey) -> KernelResult<Option<ReviewRecord>> {
        Ok(self.get_review_sync(key)?.map(|v| ReviewRecord {
            key: AssetReviewKey {
                workspace_id: v.workspace_id,
                rel_path: v.rel_path,
                content_hash: v.content_hash,
            },
            status: v.status,
            human_note: v.human_note,
            consumer_note: v.consumer_note,
            updated_ms: v.updated_ms,
        }))
    }

    async fn set_review(
        &self,
        key: &AssetReviewKey,
        status: ReviewStatus,
        human_note: Option<String>,
        consumer_note: Option<String>,
    ) -> KernelResult<ReviewRecord> {
        let v = self.set_review_sync(
            &key.workspace_id,
            &key.rel_path,
            &key.content_hash,
            status,
            human_note,
            consumer_note,
            "human",
        )?;
        Ok(ReviewRecord {
            key: AssetReviewKey {
                workspace_id: v.workspace_id,
                rel_path: v.rel_path,
                content_hash: v.content_hash,
            },
            status: v.status,
            human_note: v.human_note,
            consumer_note: v.consumer_note,
            updated_ms: v.updated_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GenericImageView, Rgba, RgbaImage};
    use vexel_kernel::{AssetEntry, AssetKind, AssetLocator, AssetRef};

    fn make_temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vexel_review_test_{name}_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn review_crud_and_wal_change_marker() {
        let dir = make_temp_dir("crud");
        let engine = ReviewEngine::open(&dir).unwrap();
        let m0 = engine.db_change_marker().unwrap();

        let rec = engine
            .set_review_sync(
                "ws_local_1",
                "ui/btn_play.png",
                "sha256_aaa",
                ReviewStatus::Approved,
                Some("清晰，可直接导入 [9-Slice Unity L=12 B=14 R=12 T=16]".into()),
                None,
                "human",
            )
            .unwrap();
        assert_eq!(rec.status, ReviewStatus::Approved);

        let m1 = engine.db_change_marker().unwrap();
        assert_ne!(m0, m1);

        let lookup = engine.build_review_lookup("ws_local_1").unwrap();
        assert_eq!(
            lookup.find("ui/btn_play.png", "sha256_aaa").unwrap().status,
            ReviewStatus::Approved
        );
        // Verify O(1) indexed single-asset lookup matches exact hash and falls back to latest
        let direct_exact = engine
            .get_review_for_asset("ws_local_1", "ui/btn_play.png", "sha256_aaa")
            .unwrap()
            .unwrap();
        assert_eq!(direct_exact.status, ReviewStatus::Approved);
        let direct_fallback = engine
            .get_review_for_asset("ws_local_1", "ui/btn_play.png", "sha256_other")
            .unwrap()
            .unwrap();
        assert_eq!(direct_fallback.status, ReviewStatus::Approved);

        // External connection simulating vexel-cli writing to the same WAL DB
        let cli_engine = ReviewEngine::open(&dir).unwrap();
        cli_engine
            .set_review_sync(
                "ws_local_1",
                "ui/btn_play.png",
                "sha256_aaa",
                ReviewStatus::Synced,
                None,
                Some("cli synced".into()),
                "cli",
            )
            .unwrap();
        let m2 = engine.db_change_marker().unwrap();
        assert_ne!(m1, m2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lint_checks_dimensions_margin_and_exemptions() {
        let dir = make_temp_dir("lint");
        let img_path = dir.join("padded.png");
        // 20x20 transparent canvas with only 4x4 opaque center -> 96% wasted margin
        let mut rgba = RgbaImage::from_pixel(20, 20, Rgba([0, 0, 0, 0]));
        for y in 8..12 {
            for x in 8..12 {
                rgba.put_pixel(x, y, Rgba([255, 80, 140, 255]));
            }
        }
        rgba.save(&img_path).unwrap();

        let entry = AssetEntry {
            asset_ref: AssetRef {
                workspace_id: "ws1".into(),
                rel_path: "UI/测试 按钮.png".into(),
                revision_id: None,
                content_hash: Some("hash1".into()),
                locator: AssetLocator::Disk {
                    abs_path: img_path.to_string_lossy().to_string(),
                },
            },
            kind: AssetKind::Image,
            mime_type: "image/png".into(),
            size_bytes: 512,
            modified_ms: 1000,
            width: Some(21),
            height: Some(21),
            metadata_only: false,
            extra: Default::default(),
        };

        let rules = LintRules {
            require_multiple_of_4: true,
            max_transparent_margin_pct: 50,
            ..LintRules::default()
        };
        let report = run_lint_and_governance("ws1", &[entry], |_| Some(img_path.clone()), &rules);
        let codes: Vec<&str> = report.issues.iter().map(|i| i.rule_code.as_str()).collect();
        assert!(codes.contains(&"FILENAME_INVALID_CHARS"));
        assert!(codes.contains(&"FILENAME_NON_ASCII"));
        assert!(codes.contains(&"NOT_MULTIPLE_OF_4"));
        assert!(codes.contains(&"EXCESSIVE_TRANSPARENT_MARGIN"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unity_sync_trims_pads_patches_meta_and_backs_up() {
        let dir = make_temp_dir("sync");
        let src_dir = dir.join("src");
        let dst_dir = dir.join("unity");
        let bak_dir = dir.join("backups");
        fs::create_dir_all(&src_dir).unwrap();
        fs::create_dir_all(dst_dir.join("Assets/UI")).unwrap();

        let src_png = src_dir.join("btn.png");
        let mut rgba = RgbaImage::from_pixel(14, 14, Rgba([0, 0, 0, 0]));
        for y in 4..9 {
            for x in 4..9 {
                rgba.put_pixel(x, y, Rgba([60, 130, 246, 255]));
            }
        }
        rgba.save(&src_png).unwrap();

        // Pre-existing asset + Unity .meta to verify overwrite backup and spriteBorder writeback
        let target_png = dst_dir.join("Assets/UI/btn.png");
        fs::write(&target_png, b"old-binary-content").unwrap();
        let target_meta = dst_dir.join("Assets/UI/btn.png.meta");
        fs::write(
            &target_meta,
            "fileFormatVersion: 2\nguid: abcdef123456\nTextureImporter:\n  spriteBorder: {x: 0, y: 0, z: 0, w: 0}\n  mipmapEnabled: 0\n",
        )
        .unwrap();

        let cfg = ExportSyncConfig {
            target_root: dst_dir.to_string_lossy().to_string(),
            mappings: vec![PathMappingRule {
                source_prefix: "ui".into(),
                target_prefix: "Assets/UI".into(),
            }],
            flat: false,
            trim_transparent: true,
            align_multiple_of_4: true,
            write_unity_meta: true,
            backup_before_overwrite: true,
            auto_mark_synced: true,
        };

        let items = vec![SyncItemInput {
            rel_path: "ui/btn.png".into(),
            source_path: src_png.clone(),
            content_hash: "h1".into(),
            human_note: "放行 [9-Slice Unity L=10 B=12 R=14 T=16]".into(),
            nine_slice_override: None,
        }];

        let res = execute_sync("ws1", &bak_dir, &cfg, &items).unwrap();
        assert_eq!(res.overwritten_count, 1);
        assert_eq!(res.unity_meta_updated_count, 1);
        assert!(res.backup_dir.is_some());

        // Trimmed 5x5 -> padded to 8x8 (multiple of 4)
        let out_img = image::open(&target_png).unwrap();
        assert_eq!(out_img.dimensions(), (8, 8));

        let meta_after = fs::read_to_string(&target_meta).unwrap();
        assert!(meta_after.contains("spriteBorder: {x: 10, y: 12, z: 14, w: 16}"));
        assert!(meta_after.contains("guid: abcdef123456"));

        // Second run should be byte-exact skipped
        let res2 = execute_sync("ws1", &bak_dir, &cfg, &items).unwrap();
        assert_eq!(res2.skipped_identical_count, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nine_slice_parser_supports_v1_and_v2_formats() {
        assert_eq!(
            parse_nine_slice_from_note("[9-Slice Unity L=12 B=14 R=16 T=18]"),
            Some([12, 14, 16, 18])
        );
        assert_eq!(
            parse_nine_slice_from_note("九宫格 l:4 b:6 r:8 t:10"),
            Some([4, 6, 8, 10])
        );
    }

    #[test]
    fn reports_and_webhook_payload_generate_cleanly() {
        let rows = vec![ReportAssetRow {
            rel_path: "ui/hero.png".into(),
            change: "modified".into(),
            status: ReviewStatus::Rejected,
            size_bytes: 24576,
            width: Some(512),
            height: Some(512),
            human_note: "边缘有锯齿，请羽化处理".into(),
            consumer_note: String::new(),
            lint_warnings: 1,
            ai_verdict: Some("needs_review".into()),
        }];
        let md = generate_markdown_report("本周审核报告", "DemoWS", "r1 -> r2", &rows);
        assert!(md.contains("需返修清单"));
        assert!(md.contains("ui/hero.png"));

        let html = generate_html_report("本周审核报告", "DemoWS", "r1 -> r2", &rows);
        assert!(html.contains("Vexel V2 Review Report"));
        assert!(html.contains("pill-rejected"));

        let feishu = build_webhook_payload(WebhookKind::Feishu, "审核完成", &md);
        assert_eq!(feishu["msg_type"], "interactive");
    }

    #[test]
    fn batch_set_review_is_transactional_and_external_data_version_ignores_self_writes() {
        let dir = make_temp_dir("batch_ext_ver");
        let engine = ReviewEngine::open(&dir).unwrap();
        let v0 = engine.external_data_version().unwrap();

        let batch1 = vec![
            BatchReviewItemInput {
                rel_path: "ui/a.png".into(),
                content_hash: "h_a".into(),
                status: ReviewStatus::Approved,
                human_note: Some("note A".into()),
                consumer_note: None,
            },
            BatchReviewItemInput {
                rel_path: "ui/b.png".into(),
                content_hash: "h_b".into(),
                status: ReviewStatus::Rejected,
                human_note: Some("fix edge".into()),
                consumer_note: Some("sync_meta".into()),
            },
        ];
        let res1 = engine.batch_set_review("ws1", &batch1, "human").unwrap();
        assert_eq!(res1.len(), 2);
        assert_eq!(res1[0].status, ReviewStatus::Approved);
        assert_eq!(res1[1].human_note, "fix edge");

        // Follow-up batch with None notes must preserve existing human/consumer notes
        let batch2 = vec![BatchReviewItemInput {
            rel_path: "ui/b.png".into(),
            content_hash: "h_b".into(),
            status: ReviewStatus::Synced,
            human_note: None,
            consumer_note: None,
        }];
        let res2 = engine.batch_set_review("ws1", &batch2, "sync").unwrap();
        assert_eq!(res2[0].status, ReviewStatus::Synced);
        assert_eq!(res2[0].human_note, "fix edge");
        assert_eq!(res2[0].consumer_note, "sync_meta");

        // Self-writes on the same SQLite connection must NOT bump PRAGMA data_version
        let v1 = engine.external_data_version().unwrap();
        assert_eq!(v0, v1);

        // External connection (simulating vexel-cli) MUST bump PRAGMA data_version
        let cli_engine = ReviewEngine::open(&dir).unwrap();
        cli_engine
            .set_review_sync(
                "ws1",
                "ui/a.png",
                "h_a",
                ReviewStatus::Synced,
                None,
                Some("cli".into()),
                "cli",
            )
            .unwrap();
        let v2 = engine.external_data_version().unwrap();
        assert_ne!(v1, v2);

        let _ = fs::remove_dir_all(&dir);
    }
}
