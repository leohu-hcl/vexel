use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use vexel_kernel::{
    AssetVerdictEnricher, KernelError, KernelResult, StorageContributor, StorageContributorReport,
};

pub mod cli;
pub mod review;

pub use cli::{
    build_agent_invocation, detect_agent_tools, fetch_agent_models, parse_agy_stream_line,
    parse_claude_stream_line, parse_codex_stream_line, resolve_executable, stream_mode_for_tool,
    test_agent_connection, AgentGlobalConfig, AgentModelOption, AgentProfileConfig,
    AgentStreamCallback, AgentStreamEvent, AgentTestResult, AgentToolKind, AgentToolStatus,
    CliStreamMode, StreamParseState, AGY_HEADLESS_SETTINGS,
};
pub use review::{
    execute_directory_review, execute_single_review, parse_directory_review_output,
    parse_single_review_output, AgentDirectoryReviewRecord, AgentItemReviewRecord, AgentRiskLevel,
    AgentVerdict, DirectoryItemVerdict, DirectoryReviewIssue, SingleReviewTarget,
};

pub struct AgentEngine {
    root_dir: PathBuf,
    conn: Mutex<Connection>,
    active_runs: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl AgentEngine {
    pub fn open(root_dir: impl Into<PathBuf>) -> KernelResult<Self> {
        let root_dir = root_dir.into();
        fs::create_dir_all(&root_dir)?;
        let db_path = root_dir.join("agent_reviews.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| KernelError::Internal(format!("打开 agent_reviews.db 失败: {e}")))?;

        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS agent_config (
                id          INTEGER PRIMARY KEY CHECK (id = 1),
                config_json TEXT NOT NULL,
                updated_ms  INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS agent_item_reviews (
                id           TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL,
                rel_path     TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                tool         TEXT NOT NULL,
                model        TEXT NOT NULL,
                verdict      TEXT NOT NULL,
                risk         TEXT NOT NULL,
                summary      TEXT NOT NULL,
                findings_json TEXT NOT NULL,
                suggested_note TEXT NOT NULL,
                raw_output   TEXT NOT NULL,
                trace        TEXT NOT NULL,
                duration_ms  INTEGER NOT NULL,
                created_ms   INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_agent_item_ws
                ON agent_item_reviews(workspace_id, created_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_agent_item_ws_path
                ON agent_item_reviews(workspace_id, rel_path, created_ms DESC);

            CREATE TABLE IF NOT EXISTS agent_dir_reviews (
                id              TEXT PRIMARY KEY,
                workspace_id    TEXT NOT NULL,
                dir_prefix      TEXT NOT NULL,
                asset_count     INTEGER NOT NULL,
                tool            TEXT NOT NULL,
                model           TEXT NOT NULL,
                verdict         TEXT NOT NULL,
                risk            TEXT NOT NULL,
                summary         TEXT NOT NULL,
                issues_json     TEXT NOT NULL,
                items_json      TEXT NOT NULL,
                raw_output      TEXT NOT NULL,
                trace           TEXT NOT NULL,
                duration_ms     INTEGER NOT NULL,
                created_ms      INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_agent_dir_ws
                ON agent_dir_reviews(workspace_id, created_ms DESC);
            "#,
        )
        .map_err(|e| KernelError::Internal(format!("初始化 agent_reviews.db 表结构失败: {e}")))?;

        Ok(Self {
            root_dir,
            conn: Mutex::new(conn),
            active_runs: Mutex::new(HashMap::new()),
        })
    }

    pub fn db_path(&self) -> PathBuf {
        self.root_dir.join("agent_reviews.db")
    }

    pub fn checkpoint_wal(&self) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }

    pub fn delete_workspace_data(&self, workspace_id: &str) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let _ = conn.execute(
            "DELETE FROM agent_item_reviews WHERE workspace_id = ?1",
            params![workspace_id],
        );
        let _ = conn.execute(
            "DELETE FROM agent_dir_reviews WHERE workspace_id = ?1",
            params![workspace_id],
        );
        Ok(())
    }

    pub fn get_config(&self) -> KernelResult<AgentGlobalConfig> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let raw: Option<String> = conn
            .query_row("SELECT config_json FROM agent_config WHERE id = 1", [], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| KernelError::Internal(e.to_string()))?;

        match raw {
            Some(s) => serde_json::from_str(&s)
                .map_err(|e| KernelError::Internal(format!("解析 Agent 配置失败: {e}"))),
            None => Ok(AgentGlobalConfig::default()),
        }
    }

    pub fn set_config(&self, cfg: &AgentGlobalConfig) -> KernelResult<AgentGlobalConfig> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let json_str = serde_json::to_string(cfg)
            .map_err(|e| KernelError::Internal(format!("序列化 Agent 配置失败: {e}")))?;
        let now = Utc::now().timestamp_millis();
        conn.execute(
            r#"
            INSERT INTO agent_config (id, config_json, updated_ms)
            VALUES (1, ?1, ?2)
            ON CONFLICT(id) DO UPDATE SET
                config_json = excluded.config_json,
                updated_ms = excluded.updated_ms
            "#,
            params![json_str, now],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        Ok(cfg.clone())
    }

    pub fn detect_tools(&self) -> KernelResult<Vec<AgentToolStatus>> {
        let cfg = self.get_config()?;
        Ok(detect_agent_tools(&cfg))
    }

    pub fn fetch_models(&self, tool: AgentToolKind) -> KernelResult<Vec<AgentModelOption>> {
        let cfg = self.get_config()?;
        let custom = cfg
            .profiles
            .get(tool.as_str())
            .map(|p| p.executable_path.as_str());
        fetch_agent_models(tool, custom)
    }

    pub fn test_tool(&self, tool: AgentToolKind) -> KernelResult<AgentTestResult> {
        let cfg = self.get_config()?;
        let profile = cfg.profile_for(tool);
        Ok(test_agent_connection(tool, &profile, cfg.timeout_secs))
    }

    fn register_run(&self, run_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.active_runs.lock() {
            guard.insert(run_id.to_string(), flag.clone());
        }
        flag
    }

    fn unregister_run(&self, run_id: &str) {
        if let Ok(mut guard) = self.active_runs.lock() {
            guard.remove(run_id);
        }
    }

    pub fn cancel_run(&self, run_id: &str) -> bool {
        if let Ok(guard) = self.active_runs.lock() {
            if run_id.trim().is_empty() || run_id == "*" {
                for flag in guard.values() {
                    flag.store(true, Ordering::SeqCst);
                }
                return !guard.is_empty();
            }
            if let Some(flag) = guard.get(run_id) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    pub fn save_item_review(&self, rec: &AgentItemReviewRecord) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let findings_json = serde_json::to_string(&rec.findings)
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO agent_item_reviews (
                id, workspace_id, rel_path, content_hash, tool, model, verdict, risk,
                summary, findings_json, suggested_note, raw_output, trace, duration_ms, created_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            "#,
            params![
                rec.id,
                rec.workspace_id,
                rec.rel_path,
                rec.content_hash,
                rec.tool,
                rec.model,
                rec.verdict.as_str(),
                rec.risk.as_str(),
                rec.summary,
                findings_json,
                rec.suggested_note,
                rec.raw_output,
                rec.trace,
                rec.duration_ms as i64,
                rec.created_ms
            ],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        Ok(())
    }

    pub fn save_directory_review(&self, rec: &AgentDirectoryReviewRecord) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let issues_json =
            serde_json::to_string(&rec.issues).map_err(|e| KernelError::Internal(e.to_string()))?;
        let items_json = serde_json::to_string(&rec.item_verdicts)
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        conn.execute(
            r#"
            INSERT INTO agent_dir_reviews (
                id, workspace_id, dir_prefix, asset_count, tool, model, verdict, risk,
                summary, issues_json, items_json, raw_output, trace, duration_ms, created_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            "#,
            params![
                rec.id,
                rec.workspace_id,
                rec.dir_prefix,
                rec.asset_count as i64,
                rec.tool,
                rec.model,
                rec.verdict.as_str(),
                rec.risk.as_str(),
                rec.summary,
                issues_json,
                items_json,
                rec.raw_output,
                rec.trace,
                rec.duration_ms as i64,
                rec.created_ms
            ],
        )
        .map_err(|e| KernelError::Internal(e.to_string()))?;
        Ok(())
    }

    pub fn run_single_review(
        &self,
        run_id: &str,
        tool_override: Option<AgentToolKind>,
        target: &SingleReviewTarget,
        on_stream: Option<AgentStreamCallback<'_>>,
    ) -> KernelResult<AgentItemReviewRecord> {
        let cfg = self.get_config()?;
        let cancel_flag = self.register_run(run_id);
        let res = execute_single_review(
            run_id,
            &cfg,
            tool_override,
            target,
            Some(&cancel_flag),
            on_stream,
        );
        self.unregister_run(run_id);
        let rec = res?;
        self.save_item_review(&rec)?;
        Ok(rec)
    }

    pub fn run_directory_review(
        &self,
        run_id: &str,
        workspace_id: &str,
        dir_prefix: &str,
        tool_override: Option<AgentToolKind>,
        targets: &[SingleReviewTarget],
        max_images: usize,
        on_stream: Option<AgentStreamCallback<'_>>,
    ) -> KernelResult<AgentDirectoryReviewRecord> {
        let cfg = self.get_config()?;
        let cancel_flag = self.register_run(run_id);
        let res = execute_directory_review(
            run_id,
            workspace_id,
            dir_prefix,
            &cfg,
            tool_override,
            targets,
            max_images,
            Some(&cancel_flag),
            on_stream,
        );
        self.unregister_run(run_id);
        let rec = res?;
        self.save_directory_review(&rec)?;
        Ok(rec)
    }

    pub fn list_item_reviews(
        &self,
        workspace_id: &str,
        rel_path: Option<&str>,
        limit: usize,
    ) -> KernelResult<Vec<AgentItemReviewRecord>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let lim = limit.clamp(1, 200) as i64;
        let mut out = Vec::new();
        if let Some(rp) = rel_path.filter(|s| !s.trim().is_empty()) {
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT id, workspace_id, rel_path, content_hash, tool, model, verdict, risk,
                           summary, findings_json, suggested_note, raw_output, trace, duration_ms, created_ms
                    FROM agent_item_reviews
                    WHERE workspace_id = ?1 AND rel_path = ?2
                    ORDER BY created_ms DESC
                    LIMIT ?3
                    "#,
                )
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map(params![workspace_id, rp, lim], row_to_item_record)
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            for r in rows {
                out.push(r.map_err(|e| KernelError::Internal(e.to_string()))?);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    r#"
                    SELECT id, workspace_id, rel_path, content_hash, tool, model, verdict, risk,
                           summary, findings_json, suggested_note, raw_output, trace, duration_ms, created_ms
                    FROM agent_item_reviews
                    WHERE workspace_id = ?1
                    ORDER BY created_ms DESC
                    LIMIT ?2
                    "#,
                )
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            let rows = stmt
                .query_map(params![workspace_id, lim], row_to_item_record)
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            for r in rows {
                out.push(r.map_err(|e| KernelError::Internal(e.to_string()))?);
            }
        }
        Ok(out)
    }

    pub fn list_directory_reviews(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> KernelResult<Vec<AgentDirectoryReviewRecord>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("agent db lock poisoned".into()))?;
        let lim = limit.clamp(1, 100) as i64;
        let mut stmt = conn
            .prepare(
                r#"
                SELECT id, workspace_id, dir_prefix, asset_count, tool, model, verdict, risk,
                       summary, issues_json, items_json, raw_output, trace, duration_ms, created_ms
                FROM agent_dir_reviews
                WHERE workspace_id = ?1
                ORDER BY created_ms DESC
                LIMIT ?2
                "#,
            )
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![workspace_id, lim], |r| {
                let verdict_str: String = r.get(6)?;
                let risk_str: String = r.get(7)?;
                let issues_json: String = r.get(9)?;
                let items_json: String = r.get(10)?;
                Ok(AgentDirectoryReviewRecord {
                    id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    dir_prefix: r.get(2)?,
                    asset_count: r.get::<_, i64>(3)? as usize,
                    tool: r.get(4)?,
                    model: r.get(5)?,
                    verdict: AgentVerdict::from_raw(&verdict_str),
                    risk: AgentRiskLevel::from_raw(&risk_str),
                    summary: r.get(8)?,
                    issues: serde_json::from_str(&issues_json).unwrap_or_default(),
                    item_verdicts: serde_json::from_str(&items_json).unwrap_or_default(),
                    raw_output: r.get(11)?,
                    trace: r.get(12)?,
                    duration_ms: r.get::<_, i64>(13)? as u64,
                    created_ms: r.get(14)?,
                })
            })
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| KernelError::Internal(e.to_string()))?);
        }
        Ok(out)
    }
}

fn row_to_item_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<AgentItemReviewRecord> {
    let verdict_str: String = r.get(6)?;
    let risk_str: String = r.get(7)?;
    let findings_json: String = r.get(9)?;
    Ok(AgentItemReviewRecord {
        id: r.get(0)?,
        workspace_id: r.get(1)?,
        rel_path: r.get(2)?,
        content_hash: r.get(3)?,
        tool: r.get(4)?,
        model: r.get(5)?,
        verdict: AgentVerdict::from_raw(&verdict_str),
        risk: AgentRiskLevel::from_raw(&risk_str),
        summary: r.get(8)?,
        findings: serde_json::from_str(&findings_json).unwrap_or_default(),
        suggested_note: r.get(10)?,
        raw_output: r.get(11)?,
        trace: r.get(12)?,
        duration_ms: r.get::<_, i64>(13)? as u64,
        created_ms: r.get(14)?,
    })
}

impl AssetVerdictEnricher for AgentEngine {
    fn plugin_id(&self) -> &'static str {
        "vexel.workflow.agent"
    }

    fn workspace_verdicts(&self, workspace_id: &str) -> HashMap<String, String> {
        let items = self
            .list_item_reviews(workspace_id, None, 200)
            .unwrap_or_default();
        let mut by_path = HashMap::new();
        for ai in items {
            by_path
                .entry(ai.rel_path)
                .or_insert_with(|| ai.verdict.as_str().to_string());
        }
        by_path
    }
}

impl StorageContributor for AgentEngine {
    fn contributor_id(&self) -> &'static str {
        "agent-reviews"
    }

    fn plugin_id(&self) -> &'static str {
        "vexel.workflow.agent"
    }

    fn checkpoint_wal(&self) -> KernelResult<()> {
        AgentEngine::checkpoint_wal(self)
    }

    fn inspect_storage(&self) -> KernelResult<StorageContributorReport> {
        let db_bytes = fs::metadata(self.db_path()).map(|m| m.len()).unwrap_or(0);
        Ok(StorageContributorReport {
            id: self.contributor_id().into(),
            plugin_id: StorageContributor::plugin_id(self).into(),
            label: "AI 审图记录".into(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use uuid::Uuid;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vexel_agent_test_{tag}_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn builds_cli_invocations_for_all_five_tools() {
        let dir = make_temp_dir("inv");
        let profile = AgentProfileConfig {
            executable_path: String::new(),
            model: "test-model".into(),
            reasoning_effort: "high".into(),
            extra_args: String::new(),
        };
        let imgs = vec!["target.png".to_string()];

        let (agy_args, agy_in) =
            build_agent_invocation(AgentToolKind::Agy, &profile, &dir, "review this", &imgs, true)
                .unwrap();
        assert!(agy_args.contains(&AGY_HEADLESS_SETTINGS.to_string()));
        assert!(agy_args.contains(&"stream-json".to_string()));
        assert!(agy_in.is_none());

        let (codex_args, codex_in) = build_agent_invocation(
            AgentToolKind::Codex,
            &profile,
            &dir,
            "review this",
            &imgs,
            true,
        )
        .unwrap();
        assert!(codex_args.contains(&"--json".to_string()));
        assert!(codex_args.contains(&"read-only".to_string()));
        assert_eq!(codex_in.as_deref(), Some("review this"));

        let (claude_args, claude_in) = build_agent_invocation(
            AgentToolKind::Claude,
            &profile,
            &dir,
            "review this",
            &imgs,
            true,
        )
        .unwrap();
        assert!(claude_args.contains(&"stream-json".to_string()));
        assert_eq!(claude_in.as_deref(), Some("review this"));

        let (omp_args, _) =
            build_agent_invocation(AgentToolKind::Omp, &profile, &dir, "review this", &imgs, false)
                .unwrap();
        assert!(omp_args.iter().any(|a| a == "@target.png"));

        let (pi_args, _) =
            build_agent_invocation(AgentToolKind::Pi, &profile, &dir, "review this", &imgs, false)
                .unwrap();
        assert!(pi_args.iter().any(|a| a == "@prompt.md"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_stream_lines_and_verdict_json() {
        let trace = Mutex::new(Vec::new());
        let events = Mutex::new(Vec::<AgentStreamEvent>::new());
        let mut state = StreamParseState::default();

        parse_agy_stream_line(
            "run1",
            r#"{"type":"step_update","step_update":{"step_type":"agent_response","text_delta":"{\"verdict\":\"approve\"}"}}"#,
            &mut state,
            &trace,
            &|ev| events.lock().unwrap().push(ev),
        );
        assert_eq!(state.accumulated_text, r#"{"verdict":"approve"}"#);
        assert_eq!(events.lock().unwrap().len(), 1);

        let raw = r#"思考过程...
```json
{
  "verdict": "reject",
  "risk": "high",
  "summary": "图标右边缘残留白色杂边",
  "findings": ["右缘 2px 白边", "文字对比度不足"],
  "suggested_note": "请清理透明边缘白边并加深字色"
}
```"#;
        let (v, r, s, f, n) = parse_single_review_output(raw);
        assert_eq!(v, AgentVerdict::Reject);
        assert_eq!(r, AgentRiskLevel::High);
        assert!(s.contains("白色杂边"));
        assert_eq!(f.len(), 2);
        assert!(n.contains("白边"));
    }

    #[test]
    fn sqlite_wal_persists_config_and_reviews() {
        let dir = make_temp_dir("db");
        let engine = AgentEngine::open(&dir).unwrap();

        let mut cfg = engine.get_config().unwrap();
        cfg.active_tool = AgentToolKind::Codex;
        cfg.timeout_secs = 180;
        engine.set_config(&cfg).unwrap();
        assert_eq!(engine.get_config().unwrap().active_tool, AgentToolKind::Codex);

        let rec = AgentItemReviewRecord {
            id: Uuid::new_v4().to_string(),
            workspace_id: "ws1".into(),
            rel_path: "ui/icon.png".into(),
            content_hash: "h1".into(),
            tool: "codex".into(),
            model: "o4-mini".into(),
            verdict: AgentVerdict::Approve,
            risk: AgentRiskLevel::Low,
            summary: "规范清晰".into(),
            findings: vec![],
            suggested_note: "放行".into(),
            raw_output: "{}".into(),
            trace: String::new(),
            duration_ms: 1200,
            created_ms: Utc::now().timestamp_millis(),
        };
        engine.save_item_review(&rec).unwrap();
        let list = engine.list_item_reviews("ws1", Some("ui/icon.png"), 10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].verdict, AgentVerdict::Approve);

        let _ = fs::remove_dir_all(&dir);
    }
}
