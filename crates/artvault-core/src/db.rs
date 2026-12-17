use std::collections::{HashMap, HashSet};
use std::path::Path;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::error::{Result, VaultError};
use crate::models::{
    AgentReviewRecord, AgentRiskLevel, AgentVerdict, AssetAnnotation, AssetKind, AssetMeta,
    AuditLogEntry, CreateAnnotationRequest, DirectoryAgentReviewRecord, LintWarning,
    OcrImageResult, OcrTextLine, Project, ProjectConfig, ProjectTagCount, ReviewProgress,
    ReviewStateRecord, ReviewStatus, ReviewUpdateRequest, Revision, RevisionEntry, RevisionStats,
    StorageState,
};
use crate::storage::blob_cache_key;

pub struct Database {
    conn: Connection,
}

impl Database {
    pub fn open(db_path: &Path) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        let db = Self { conn };
        db.migrate()?;
        Ok(db)
    }

    /// Open an already-migrated SQLite vault database without re-running DDL migrations.
    pub fn open_fast(db_path: &Path) -> Result<Self> {
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        Ok(Self { conn })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    pub fn update_blob_meta(&self, sha256: &str, meta: &AssetMeta) -> Result<()> {
        let meta_json = serde_json::to_string(meta)?;
        self.conn.execute(
            "UPDATE blobs SET meta_json = ?1 WHERE sha256 = ?2",
            params![meta_json, sha256],
        )?;
        Ok(())
    }

    fn migrate(&self) -> Result<()> {
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                source_path TEXT NOT NULL,
                baseline_revision_id TEXT,
                config_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS revisions (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                seq_no INTEGER NOT NULL,
                trigger_mode TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                stats_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(project_id, seq_no)
            );
            CREATE INDEX IF NOT EXISTS idx_revisions_project_seq ON revisions(project_id, seq_no DESC);

            CREATE TABLE IF NOT EXISTS blobs (
                sha256 TEXT PRIMARY KEY,
                size INTEGER NOT NULL,
                storage_state TEXT NOT NULL,
                asset_kind TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                meta_json TEXT NOT NULL DEFAULT '{}',
                lint_json TEXT NOT NULL DEFAULT '[]',
                has_thumb INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS revision_entries (
                revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                sha256 TEXT NOT NULL REFERENCES blobs(sha256),
                size INTEGER NOT NULL,
                source_mtime_ms INTEGER NOT NULL,
                storage_state TEXT NOT NULL,
                PRIMARY KEY (revision_id, rel_path)
            );
            CREATE INDEX IF NOT EXISTS idx_entries_rev ON revision_entries(revision_id);
            CREATE INDEX IF NOT EXISTS idx_entries_sha ON revision_entries(sha256);

            CREATE TABLE IF NOT EXISTS review_states (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                content_fingerprint TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                human_note TEXT NOT NULL DEFAULT '',
                consumer_note TEXT NOT NULL DEFAULT '',
                updated_by TEXT NOT NULL DEFAULT 'human',
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (project_id, rel_path, content_fingerprint)
            );
            CREATE INDEX IF NOT EXISTS idx_review_project_path ON review_states(project_id, rel_path);

            CREATE TABLE IF NOT EXISTS review_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                content_fingerprint TEXT NOT NULL,
                from_status TEXT,
                to_status TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                actor TEXT NOT NULL DEFAULT 'human',
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_history_project ON review_history(project_id, id DESC);
            CREATE INDEX IF NOT EXISTS idx_history_path ON review_history(project_id, rel_path, to_status, id DESC);

            CREATE TABLE IF NOT EXISTS agent_reviews (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                content_fingerprint TEXT NOT NULL,
                tool TEXT NOT NULL,
                model TEXT NOT NULL,
                verdict TEXT NOT NULL,
                risk TEXT NOT NULL,
                summary TEXT NOT NULL,
                findings_json TEXT NOT NULL DEFAULT '[]',
                suggested_note TEXT NOT NULL DEFAULT '',
                raw_output TEXT NOT NULL DEFAULT '',
                applied_status TEXT,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_agent_reviews_lookup ON agent_reviews(project_id, rel_path, content_fingerprint, id DESC);

            CREATE TABLE IF NOT EXISTS directory_agent_reviews (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                revision_id TEXT NOT NULL,
                dir_path TEXT NOT NULL,
                include_subdirs INTEGER NOT NULL DEFAULT 1,
                tool TEXT NOT NULL,
                model TEXT NOT NULL,
                overall_verdict TEXT NOT NULL,
                overall_risk TEXT NOT NULL,
                summary TEXT NOT NULL,
                missing_assets_json TEXT NOT NULL DEFAULT '[]',
                consistency_issues_json TEXT NOT NULL DEFAULT '[]',
                recommendations_json TEXT NOT NULL DEFAULT '[]',
                art_feedback TEXT NOT NULL DEFAULT '',
                extra_instruction TEXT NOT NULL DEFAULT '',
                item_count INTEGER NOT NULL DEFAULT 0,
                reviewed_count INTEGER NOT NULL DEFAULT 0,
                skipped_count INTEGER NOT NULL DEFAULT 0,
                failed_count INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_dir_agent_reviews_lookup ON directory_agent_reviews(project_id, dir_path, id DESC);

            CREATE TABLE IF NOT EXISTS revision_deltas (
                revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                old_path TEXT,
                change_type TEXT NOT NULL,
                content_fingerprint TEXT NOT NULL,
                dimension_changed INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (revision_id, rel_path)
            );
            CREATE INDEX IF NOT EXISTS idx_rev_deltas_rev ON revision_deltas(revision_id);

            CREATE TABLE IF NOT EXISTS asset_annotations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                content_fingerprint TEXT NOT NULL,
                seq_no INTEGER NOT NULL,
                kind TEXT NOT NULL DEFAULT 'pin',
                x REAL NOT NULL,
                y REAL NOT NULL,
                w REAL NOT NULL DEFAULT 0,
                h REAL NOT NULL DEFAULT 0,
                comment TEXT NOT NULL DEFAULT '',
                resolved INTEGER NOT NULL DEFAULT 0,
                author TEXT NOT NULL DEFAULT 'human',
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_annotations_project_path ON asset_annotations(project_id, rel_path, id ASC);

            CREATE TABLE IF NOT EXISTS asset_tags (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                tag TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'human',
                created_at INTEGER NOT NULL,
                PRIMARY KEY (project_id, rel_path, tag)
            );
            CREATE INDEX IF NOT EXISTS idx_asset_tags_project_tag ON asset_tags(project_id, tag);

            CREATE TABLE IF NOT EXISTS ocr_cache (
                sha256 TEXT NOT NULL,
                engine_key TEXT NOT NULL,
                image_width INTEGER NOT NULL,
                image_height INTEGER NOT NULL,
                tiled INTEGER NOT NULL DEFAULT 0,
                lines_json TEXT NOT NULL DEFAULT '[]',
                duration_ms INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (sha256, engine_key)
            );",
        )?;

        // Backwards-compatible additive column migration for incremental delta cache
        let mut has_deltas_col = false;
        {
            let mut stmt = self.conn.prepare("PRAGMA table_info(revisions)")?;
            let cols = stmt.query_map([], |r| r.get::<_, String>(1))?;
            for c in cols.flatten() {
                if c == "deltas_populated" {
                    has_deltas_col = true;
                    break;
                }
            }
        }
        if !has_deltas_col {
            self.conn.execute(
                "ALTER TABLE revisions ADD COLUMN deltas_populated INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }

        // Backwards-compatible additive column migrations for directory review raw output, stream log, structured issues & export dir
        let mut has_dir_raw_col = false;
        let mut has_dir_log_col = false;
        let mut has_dir_issues_col = false;
        let mut has_dir_export_col = false;
        {
            let mut stmt = self
                .conn
                .prepare("PRAGMA table_info(directory_agent_reviews)")?;
            let cols = stmt.query_map([], |r| r.get::<_, String>(1))?;
            for c in cols.flatten() {
                if c == "raw_output" {
                    has_dir_raw_col = true;
                } else if c == "execution_log" {
                    has_dir_log_col = true;
                } else if c == "issues_json" {
                    has_dir_issues_col = true;
                } else if c == "export_dir" {
                    has_dir_export_col = true;
                }
            }
        }
        if !has_dir_raw_col {
            self.conn.execute(
                "ALTER TABLE directory_agent_reviews ADD COLUMN raw_output TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        if !has_dir_log_col {
            self.conn.execute(
                "ALTER TABLE directory_agent_reviews ADD COLUMN execution_log TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        if !has_dir_issues_col {
            self.conn.execute(
                "ALTER TABLE directory_agent_reviews ADD COLUMN issues_json TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        if !has_dir_export_col {
            self.conn.execute(
                "ALTER TABLE directory_agent_reviews ADD COLUMN export_dir TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        Ok(())
    }

    pub fn db_change_marker(&self) -> Result<String> {
        let rev_max: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(created_at), 0) FROM revisions", [], |r| r.get(0))?;
        let rev_cnt: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM revisions", [], |r| r.get(0))?;
        let hist_max: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(id), 0) FROM review_history", [], |r| r.get(0))?;
        let proj_max: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(updated_at), 0) FROM projects", [], |r| r.get(0))?;
        let ar_max: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(id), 0) FROM agent_reviews", [], |r| r.get(0))?;
        let dar_max: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(id), 0) FROM directory_agent_reviews", [], |r| r.get(0))?;
        let ann_cnt: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM asset_annotations", [], |r| r.get(0))?;
        let ann_res: i64 = self
            .conn
            .query_row("SELECT COALESCE(SUM(resolved), 0) FROM asset_annotations", [], |r| r.get(0))?;
        let tag_cnt: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM asset_tags", [], |r| r.get(0))?;
        Ok(format!(
            "{}:{}:{}:{}:{}:{}:{}:{}:{}",
            rev_cnt, rev_max, hist_max, proj_max, ar_max, dar_max, ann_cnt, ann_res, tag_cnt
        ))
    }

    pub fn create_project(
        &self,
        name: &str,
        source_path: &str,
        config: &ProjectConfig,
    ) -> Result<Project> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let config_json = serde_json::to_string(config)?;
        self.conn.execute(
            "INSERT INTO projects (id, name, source_path, baseline_revision_id, config_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6)",
            params![id, name.trim(), source_path.trim(), config_json, now, now],
        )?;
        self.get_project(&id)
    }

    pub fn update_project(
        &self,
        project_id: &str,
        name: &str,
        source_path: &str,
        config: &ProjectConfig,
    ) -> Result<Project> {
        let now = Utc::now().timestamp_millis();
        let config_json = serde_json::to_string(config)?;
        let affected = self.conn.execute(
            "UPDATE projects SET name = ?1, source_path = ?2, config_json = ?3, updated_at = ?4 WHERE id = ?5",
            params![name.trim(), source_path.trim(), config_json, now, project_id],
        )?;
        if affected == 0 {
            return Err(VaultError::NotFound(format!("Project not found: {}", project_id)));
        }
        self.get_project(project_id)
    }

    pub fn delete_project(&self, project_id: &str) -> Result<()> {
        let affected = self
            .conn
            .execute("DELETE FROM projects WHERE id = ?1", params![project_id])?;
        if affected == 0 {
            return Err(VaultError::NotFound(format!("Project not found: {}", project_id)));
        }
        Ok(())
    }

    pub fn list_projects(&self) -> Result<Vec<Project>> {
        let mut stmt = self.conn.prepare(
            "SELECT p.id, p.name, p.source_path, p.baseline_revision_id, p.config_json, p.created_at, p.updated_at,
                    (SELECT seq_no FROM revisions r WHERE r.id = p.baseline_revision_id) AS baseline_seq,
                    (SELECT id FROM revisions r WHERE r.project_id = p.id ORDER BY seq_no DESC LIMIT 1) AS latest_id,
                    (SELECT seq_no FROM revisions r WHERE r.project_id = p.id ORDER BY seq_no DESC LIMIT 1) AS latest_seq,
                    (SELECT COUNT(*) FROM revisions r WHERE r.project_id = p.id) AS rev_count
             FROM projects p
             ORDER BY p.created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let cfg_str: String = row.get(4)?;
            let config: ProjectConfig = serde_json::from_str(&cfg_str).unwrap_or_default();
            Ok(Project {
                id: row.get(0)?,
                name: row.get(1)?,
                source_path: row.get(2)?,
                baseline_revision_id: row.get(3)?,
                baseline_seq: row.get(7)?,
                latest_revision_id: row.get(8)?,
                latest_seq: row.get(9)?,
                revision_count: row.get::<_, i64>(10)? as usize,
                config,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_project(&self, project_id_or_name: &str) -> Result<Project> {
        let row = self
            .conn
            .query_row(
                "SELECT p.id, p.name, p.source_path, p.baseline_revision_id, p.config_json, p.created_at, p.updated_at,
                        (SELECT seq_no FROM revisions r WHERE r.id = p.baseline_revision_id) AS baseline_seq,
                        (SELECT id FROM revisions r WHERE r.project_id = p.id ORDER BY seq_no DESC LIMIT 1) AS latest_id,
                        (SELECT seq_no FROM revisions r WHERE r.project_id = p.id ORDER BY seq_no DESC LIMIT 1) AS latest_seq,
                        (SELECT COUNT(*) FROM revisions r WHERE r.project_id = p.id) AS rev_count
                 FROM projects p
                 WHERE p.id = ?1 OR p.name = ?1
                 LIMIT 1",
                params![project_id_or_name],
                |row| {
                    let cfg_str: String = row.get(4)?;
                    let config: ProjectConfig = serde_json::from_str(&cfg_str).unwrap_or_default();
                    Ok(Project {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        source_path: row.get(2)?,
                        baseline_revision_id: row.get(3)?,
                        baseline_seq: row.get(7)?,
                        latest_revision_id: row.get(8)?,
                        latest_seq: row.get(9)?,
                        revision_count: row.get::<_, i64>(10)? as usize,
                        config,
                        created_at: row.get(5)?,
                        updated_at: row.get(6)?,
                    })
                },
            )
            .optional()?;
        row.ok_or_else(|| VaultError::NotFound(format!("Project not found: {}", project_id_or_name)))
    }

    pub fn set_baseline(&self, project_id: &str, revision_id: Option<&str>) -> Result<Project> {
        if let Some(rid) = revision_id {
            let exists: bool = self
                .conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM revisions WHERE id = ?1 AND project_id = ?2",
                    params![rid, project_id],
                    |r| r.get(0),
                )?;
            if !exists {
                return Err(VaultError::NotFound(format!("Revision not found: {}", rid)));
            }
        }
        let now = Utc::now().timestamp_millis();
        self.conn.execute(
            "UPDATE projects SET baseline_revision_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![revision_id, now, project_id],
        )?;
        self.get_project(project_id)
    }

    pub fn update_revision_meta(
        &self,
        revision_id: &str,
        note: &str,
        tags: &[String],
    ) -> Result<()> {
        let tags_json = serde_json::to_string(tags)?;
        let affected = self.conn.execute(
            "UPDATE revisions SET note = ?1, tags_json = ?2 WHERE id = ?3",
            params![note, tags_json, revision_id],
        )?;
        if affected == 0 {
            return Err(VaultError::NotFound(format!("Revision not found: {}", revision_id)));
        }
        Ok(())
    }

    pub fn list_revisions(&self, project_id: &str) -> Result<Vec<Revision>> {
        let project = self.get_project(project_id)?;
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, seq_no, trigger_mode, note, tags_json, stats_json, created_at
             FROM revisions
             WHERE project_id = ?1
             ORDER BY seq_no DESC",
        )?;
        let rows = stmt.query_map(params![project.id], |row| {
            let id: String = row.get(0)?;
            let tags_str: String = row.get(5)?;
            let stats_str: String = row.get(6)?;
            let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();
            let stats: RevisionStats = serde_json::from_str(&stats_str).unwrap_or_default();
            let is_baseline = project
                .baseline_revision_id
                .as_deref()
                .map(|b| b == id)
                .unwrap_or(false);
            Ok(Revision {
                id,
                project_id: row.get(1)?,
                seq_no: row.get(2)?,
                trigger_mode: row.get(3)?,
                note: row.get(4)?,
                tags,
                stats,
                created_at: row.get(7)?,
                is_baseline,
                review_progress: ReviewProgress::default(),
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Resolve a revision selector: `"latest"`, `"baseline"`, `"r5"` / `"r005"`, `"5"`, or exact revision UUID.
    pub fn resolve_revision(&self, project_id: &str, selector: &str) -> Result<Revision> {
        let project = self.get_project(project_id)?;
        let revs = self.list_revisions(&project.id)?;
        let s = selector.trim();
        if s.eq_ignore_ascii_case("latest") {
            return revs
                .into_iter()
                .next()
                .ok_or_else(|| VaultError::NotFound("该项目还没有任何快照版本".into()));
        }
        if s.eq_ignore_ascii_case("baseline") {
            let bid = project.baseline_revision_id.ok_or_else(|| {
                VaultError::NotFound("该项目尚未设置当前 UI 基线版本".into())
            })?;
            return revs
                .into_iter()
                .find(|r| r.id == bid)
                .ok_or_else(|| VaultError::NotFound(format!("Baseline revision missing: {}", bid)));
        }
        let seq_candidate = s
            .strip_prefix('r')
            .or_else(|| s.strip_prefix('R'))
            .unwrap_or(s);
        if let Ok(seq) = seq_candidate.parse::<i64>() {
            if let Some(found) = revs.iter().find(|r| r.seq_no == seq) {
                return Ok(found.clone());
            }
        }
        revs.into_iter()
            .find(|r| r.id == s)
            .ok_or_else(|| VaultError::NotFound(format!("Revision not found: {}", selector)))
    }

    pub fn get_revision_entries(&self, revision_id: &str) -> Result<Vec<RevisionEntry>> {
        let mut stmt = self.conn.prepare(
            "SELECT e.revision_id, e.rel_path, e.sha256, e.size, e.source_mtime_ms, e.storage_state,
                    b.asset_kind, b.mime_type, b.meta_json, b.lint_json, b.has_thumb
             FROM revision_entries e
             JOIN blobs b ON b.sha256 = e.sha256
             WHERE e.revision_id = ?1
             ORDER BY e.rel_path ASC",
        )?;
        let rows = stmt.query_map(params![revision_id], |row| {
            let sha256: String = row.get(2)?;
            let storage_str: String = row.get(5)?;
            let kind_str: String = row.get(6)?;
            let meta_str: String = row.get(8)?;
            let lint_str: String = row.get(9)?;
            let has_thumb: i64 = row.get(10)?;
            let meta: AssetMeta = serde_json::from_str(&meta_str).unwrap_or_default();
            let lint_warnings: Vec<LintWarning> =
                serde_json::from_str(&lint_str).unwrap_or_default();
            let cache_key = blob_cache_key(&sha256);
            let has_preview = meta.has_rendered_preview();
            Ok(RevisionEntry {
                revision_id: row.get(0)?,
                rel_path: row.get(1)?,
                thumb_key: if has_thumb != 0 { Some(cache_key.clone()) } else { None },
                preview_key: if has_preview { Some(cache_key) } else { None },
                sha256,
                size: row.get::<_, i64>(3)? as u64,
                source_mtime_ms: row.get(4)?,
                storage_state: StorageState::from_str(&storage_str),
                asset_kind: AssetKind::from_str(&kind_str),
                mime_type: row.get(7)?,
                meta,
                lint_warnings,
                review_status: None,
                human_note: String::new(),
                consumer_note: String::new(),
                last_consumer_note: None,
                agent_review: None,
                tags: Vec::new(),
                ignored_by_rule: false,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Return chronological change points (newest first) for a single `rel_path` across all revisions of a project.
    pub fn get_asset_history(
        &self,
        project_id: &str,
        rel_path: &str,
    ) -> Result<Vec<crate::models::AssetHistoryPoint>> {
        let mut rev_stmt = self.conn.prepare(
            "SELECT id, seq_no, note, created_at
             FROM revisions
             WHERE project_id = ?1
             ORDER BY seq_no ASC",
        )?;
        let revs: Vec<(String, i64, String, i64)> = rev_stmt
            .query_map(params![project_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        let mut entry_stmt = self.conn.prepare(
            "SELECT e.revision_id, e.sha256, e.size, e.storage_state, b.meta_json, b.has_thumb
             FROM revision_entries e
             JOIN revisions r ON r.id = e.revision_id
             LEFT JOIN blobs b ON b.sha256 = e.sha256
             WHERE r.project_id = ?1 AND e.rel_path = ?2",
        )?;
        let mut by_rev: HashMap<String, (String, u64, StorageState, AssetMeta, bool)> =
            HashMap::new();
        let entry_rows = entry_stmt.query_map(params![project_id, rel_path], |row| {
            let rev_id: String = row.get(0)?;
            let sha: String = row.get(1)?;
            let size: i64 = row.get(2)?;
            let st_str: String = row.get(3)?;
            let meta_str: Option<String> = row.get(4)?;
            let has_thumb: Option<i64> = row.get(5)?;
            let meta: AssetMeta = meta_str
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_default();
            Ok((
                rev_id,
                sha,
                size as u64,
                StorageState::from_str(&st_str),
                meta,
                has_thumb.unwrap_or(0) != 0,
            ))
        })?;
        for r in entry_rows {
            let (rev_id, sha, size, st, meta, has_thumb) = r?;
            by_rev.insert(rev_id, (sha, size, st, meta, has_thumb));
        }

        let mut points = Vec::new();
        let mut prev_sha: Option<String> = None;
        let mut prev_rev_id: Option<String> = None;
        let mut prev_seq_no: Option<i64> = None;

        for (rev_id, seq_no, note, created_at) in &revs {
            match (prev_sha.as_deref(), by_rev.get(rev_id)) {
                (None, Some((sha, size, st, meta, has_thumb))) => {
                    let cache_key = blob_cache_key(sha);
                    let has_preview = meta.has_rendered_preview();
                    points.push(crate::models::AssetHistoryPoint {
                        revision_id: rev_id.clone(),
                        seq_no: *seq_no,
                        revision_note: note.clone(),
                        revision_created_at: *created_at,
                        prev_revision_id: prev_rev_id.clone(),
                        prev_seq_no,
                        change_type: crate::models::ChangeType::Added,
                        sha256: Some(sha.clone()),
                        size: Some(*size),
                        storage_state: Some(*st),
                        width: meta.image.as_ref().map(|i| i.width),
                        height: meta.image.as_ref().map(|i| i.height),
                        thumb_key: if *has_thumb { Some(cache_key.clone()) } else { None },
                        preview_key: if has_preview { Some(cache_key) } else { None },
                    });
                    prev_sha = Some(sha.clone());
                }
                (Some(old_sha), Some((sha, size, st, meta, has_thumb))) => {
                    if old_sha != sha {
                        let cache_key = blob_cache_key(sha);
                        let has_preview = meta.has_rendered_preview();
                        points.push(crate::models::AssetHistoryPoint {
                            revision_id: rev_id.clone(),
                            seq_no: *seq_no,
                            revision_note: note.clone(),
                            revision_created_at: *created_at,
                            prev_revision_id: prev_rev_id.clone(),
                            prev_seq_no,
                            change_type: crate::models::ChangeType::Modified,
                            sha256: Some(sha.clone()),
                            size: Some(*size),
                            storage_state: Some(*st),
                            width: meta.image.as_ref().map(|i| i.width),
                            height: meta.image.as_ref().map(|i| i.height),
                            thumb_key: if *has_thumb { Some(cache_key.clone()) } else { None },
                            preview_key: if has_preview { Some(cache_key) } else { None },
                        });
                        prev_sha = Some(sha.clone());
                    }
                }
                (Some(_), None) => {
                    points.push(crate::models::AssetHistoryPoint {
                        revision_id: rev_id.clone(),
                        seq_no: *seq_no,
                        revision_note: note.clone(),
                        revision_created_at: *created_at,
                        prev_revision_id: prev_rev_id.clone(),
                        prev_seq_no,
                        change_type: crate::models::ChangeType::Deleted,
                        sha256: None,
                        size: None,
                        storage_state: None,
                        width: None,
                        height: None,
                        thumb_key: None,
                        preview_key: None,
                    });
                    prev_sha = None;
                }
                (None, None) => {}
            }
            prev_rev_id = Some(rev_id.clone());
            prev_seq_no = Some(*seq_no);
        }

        points.reverse();
        Ok(points)
    }

    pub fn blob_exists(&self, sha256: &str) -> Result<bool> {
        let exists: bool = self.conn.query_row(
            "SELECT COUNT(*) > 0 FROM blobs WHERE sha256 = ?1",
            params![sha256],
            |r| r.get(0),
        )?;
        Ok(exists)
    }

    pub fn get_blob_meta(&self, sha256: &str) -> Result<Option<(AssetKind, String, AssetMeta, bool, StorageState)>> {
        let row = self
            .conn
            .query_row(
                "SELECT asset_kind, mime_type, meta_json, has_thumb, storage_state FROM blobs WHERE sha256 = ?1",
                params![sha256],
                |r| {
                    let kind_str: String = r.get(0)?;
                    let mime: String = r.get(1)?;
                    let meta_str: String = r.get(2)?;
                    let has_thumb: i64 = r.get(3)?;
                    let storage_str: String = r.get(4)?;
                    let meta: AssetMeta = serde_json::from_str(&meta_str).unwrap_or_default();
                    Ok((
                        AssetKind::from_str(&kind_str),
                        mime,
                        meta,
                        has_thumb != 0,
                        StorageState::from_str(&storage_str),
                    ))
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn upsert_blob(
        &self,
        sha256: &str,
        size: u64,
        storage_state: StorageState,
        asset_kind: AssetKind,
        mime_type: &str,
        meta: &AssetMeta,
        lint: &[LintWarning],
        has_thumb: bool,
    ) -> Result<()> {
        let meta_json = serde_json::to_string(meta)?;
        let lint_json = serde_json::to_string(lint)?;
        let now = Utc::now().timestamp_millis();
        self.conn.execute(
            "INSERT INTO blobs (sha256, size, storage_state, asset_kind, mime_type, meta_json, lint_json, has_thumb, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(sha256) DO UPDATE SET
                storage_state = CASE WHEN excluded.storage_state = 'stored' THEN 'stored' ELSE blobs.storage_state END,
                asset_kind = excluded.asset_kind,
                mime_type = excluded.mime_type,
                meta_json = excluded.meta_json,
                lint_json = excluded.lint_json,
                has_thumb = CASE WHEN excluded.has_thumb = 1 THEN 1 ELSE blobs.has_thumb END",
            params![
                sha256,
                size as i64,
                storage_state.as_str(),
                asset_kind.as_str(),
                mime_type,
                meta_json,
                lint_json,
                if has_thumb { 1 } else { 0 },
                now
            ],
        )?;
        Ok(())
    }

    pub fn get_review_states_map(
        &self,
        project_id: &str,
    ) -> Result<HashMap<(String, String), ReviewStateRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT project_id, rel_path, content_fingerprint, status, human_note, consumer_note, updated_by, updated_at
             FROM review_states
             WHERE project_id = ?1",
        )?;
        let rows = stmt.query_map(params![project_id], |row| {
            let status_str: String = row.get(3)?;
            Ok(ReviewStateRecord {
                project_id: row.get(0)?,
                rel_path: row.get(1)?,
                content_fingerprint: row.get(2)?,
                status: ReviewStatus::from_str(&status_str).unwrap_or(ReviewStatus::Pending),
                human_note: row.get(4)?,
                consumer_note: row.get(5)?,
                updated_by: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        let mut map = HashMap::new();
        for r in rows {
            let rec = r?;
            map.insert((rec.rel_path.clone(), rec.content_fingerprint.clone()), rec);
        }
        Ok(map)
    }

    /// Return the latest non-empty consumer note per rel_path for synced records,
    /// so when an asset is modified in a later revision we still show where it was previously placed in Unity.
    pub fn get_last_synced_notes_map(&self, project_id: &str) -> Result<HashMap<String, String>> {
        let mut stmt = self.conn.prepare(
            "SELECT rel_path, consumer_note
             FROM review_states
             WHERE project_id = ?1 AND status = 'synced' AND consumer_note != ''
             ORDER BY updated_at ASC",
        )?;
        let mut map = HashMap::new();
        let rows = stmt.query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for r in rows {
            let (p, note) = r?;
            map.insert(p, note);
        }
        Ok(map)
    }

    pub fn update_review_state(&self, req: &ReviewUpdateRequest) -> Result<ReviewStateRecord> {
        let existing: Option<ReviewStateRecord> = self
            .conn
            .query_row(
                "SELECT project_id, rel_path, content_fingerprint, status, human_note, consumer_note, updated_by, updated_at
                 FROM review_states
                 WHERE project_id = ?1 AND rel_path = ?2 AND content_fingerprint = ?3",
                params![req.project_id, req.rel_path, req.content_fingerprint],
                |row| {
                    let s: String = row.get(3)?;
                    Ok(ReviewStateRecord {
                        project_id: row.get(0)?,
                        rel_path: row.get(1)?,
                        content_fingerprint: row.get(2)?,
                        status: ReviewStatus::from_str(&s).unwrap_or(ReviewStatus::Pending),
                        human_note: row.get(4)?,
                        consumer_note: row.get(5)?,
                        updated_by: row.get(6)?,
                        updated_at: row.get(7)?,
                    })
                },
            )
            .optional()?;

        let prev_status = existing.as_ref().map(|e| e.status);
        let new_status = req
            .status
            .or(prev_status)
            .unwrap_or(ReviewStatus::Pending);
        let new_human_note = req
            .human_note
            .clone()
            .or_else(|| existing.as_ref().map(|e| e.human_note.clone()))
            .unwrap_or_default();
        let new_consumer_note = req
            .consumer_note
            .clone()
            .or_else(|| existing.as_ref().map(|e| e.consumer_note.clone()))
            .unwrap_or_default();
        let now = Utc::now().timestamp_millis();

        self.conn.execute(
            "INSERT INTO review_states (project_id, rel_path, content_fingerprint, status, human_note, consumer_note, updated_by, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(project_id, rel_path, content_fingerprint) DO UPDATE SET
                status = excluded.status,
                human_note = excluded.human_note,
                consumer_note = excluded.consumer_note,
                updated_by = excluded.updated_by,
                updated_at = excluded.updated_at",
            params![
                req.project_id,
                req.rel_path,
                req.content_fingerprint,
                new_status.as_str(),
                new_human_note,
                new_consumer_note,
                req.actor,
                now
            ],
        )?;

        let audit_note = if !new_consumer_note.is_empty() && req.consumer_note.is_some() {
            new_consumer_note.clone()
        } else if !new_human_note.is_empty() && req.human_note.is_some() {
            new_human_note.clone()
        } else {
            String::new()
        };

        self.conn.execute(
            "INSERT INTO review_history (project_id, rel_path, content_fingerprint, from_status, to_status, note, actor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                req.project_id,
                req.rel_path,
                req.content_fingerprint,
                prev_status.map(|s| s.as_str().to_string()),
                new_status.as_str(),
                audit_note,
                req.actor,
                now
            ],
        )?;

        Ok(ReviewStateRecord {
            project_id: req.project_id.clone(),
            rel_path: req.rel_path.clone(),
            content_fingerprint: req.content_fingerprint.clone(),
            status: new_status,
            human_note: new_human_note,
            consumer_note: new_consumer_note,
            updated_by: req.actor.clone(),
            updated_at: now,
        })
    }

    /// Update many review states atomically inside a single SQLite write transaction.
    pub fn batch_update_review_states(
        &mut self,
        reqs: &[ReviewUpdateRequest],
    ) -> Result<Vec<ReviewStateRecord>> {
        if reqs.is_empty() {
            return Ok(Vec::new());
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut results = Vec::with_capacity(reqs.len());
        let now = Utc::now().timestamp_millis();

        for req in reqs {
            let existing: Option<(ReviewStatus, String, String)> = tx
                .query_row(
                    "SELECT status, human_note, consumer_note
                     FROM review_states
                     WHERE project_id = ?1 AND rel_path = ?2 AND content_fingerprint = ?3",
                    params![req.project_id, req.rel_path, req.content_fingerprint],
                    |row| {
                        let s: String = row.get(0)?;
                        Ok((
                            ReviewStatus::from_str(&s).unwrap_or(ReviewStatus::Pending),
                            row.get(1)?,
                            row.get(2)?,
                        ))
                    },
                )
                .optional()?;

            let prev_status = existing.as_ref().map(|e| e.0);
            let new_status = req.status.or(prev_status).unwrap_or(ReviewStatus::Pending);
            let new_human_note = req
                .human_note
                .clone()
                .or_else(|| existing.as_ref().map(|e| e.1.clone()))
                .unwrap_or_default();
            let new_consumer_note = req
                .consumer_note
                .clone()
                .or_else(|| existing.as_ref().map(|e| e.2.clone()))
                .unwrap_or_default();

            tx.execute(
                "INSERT INTO review_states (project_id, rel_path, content_fingerprint, status, human_note, consumer_note, updated_by, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(project_id, rel_path, content_fingerprint) DO UPDATE SET
                    status = excluded.status,
                    human_note = excluded.human_note,
                    consumer_note = excluded.consumer_note,
                    updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at",
                params![
                    req.project_id,
                    req.rel_path,
                    req.content_fingerprint,
                    new_status.as_str(),
                    new_human_note,
                    new_consumer_note,
                    req.actor,
                    now
                ],
            )?;

            let audit_note = if !new_consumer_note.is_empty() && req.consumer_note.is_some() {
                new_consumer_note.clone()
            } else if !new_human_note.is_empty() && req.human_note.is_some() {
                new_human_note.clone()
            } else {
                String::new()
            };

            tx.execute(
                "INSERT INTO review_history (project_id, rel_path, content_fingerprint, from_status, to_status, note, actor, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    req.project_id,
                    req.rel_path,
                    req.content_fingerprint,
                    prev_status.map(|s| s.as_str().to_string()),
                    new_status.as_str(),
                    audit_note,
                    req.actor,
                    now
                ],
            )?;

            results.push(ReviewStateRecord {
                project_id: req.project_id.clone(),
                rel_path: req.rel_path.clone(),
                content_fingerprint: req.content_fingerprint.clone(),
                status: new_status,
                human_note: new_human_note,
                consumer_note: new_consumer_note,
                updated_by: req.actor.clone(),
                updated_at: now,
            });
        }

        tx.commit()?;
        Ok(results)
    }

    pub fn list_audit_logs(&self, project_id: &str, limit: usize) -> Result<Vec<AuditLogEntry>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, rel_path, content_fingerprint, from_status, to_status, note, actor, created_at
             FROM review_history
             WHERE project_id = ?1
             ORDER BY id DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![project_id, limit as i64], |row| {
            Ok(AuditLogEntry {
                id: row.get(0)?,
                project_id: row.get(1)?,
                rel_path: row.get(2)?,
                content_fingerprint: row.get(3)?,
                from_status: row.get(4)?,
                to_status: row.get(5)?,
                note: row.get(6)?,
                actor: row.get(7)?,
                created_at: row.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn insert_agent_review(
        &self,
        project_id: &str,
        rel_path: &str,
        content_fingerprint: &str,
        tool: &str,
        model: &str,
        verdict: AgentVerdict,
        risk: AgentRiskLevel,
        summary: &str,
        findings: &[String],
        suggested_note: &str,
        raw_output: &str,
        applied_status: Option<ReviewStatus>,
        duration_ms: u64,
    ) -> Result<AgentReviewRecord> {
        let findings_json = serde_json::to_string(findings)?;
        let now = Utc::now().timestamp_millis();
        self.conn.execute(
            "INSERT INTO agent_reviews (project_id, rel_path, content_fingerprint, tool, model, verdict, risk, summary, findings_json, suggested_note, raw_output, applied_status, duration_ms, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                project_id,
                rel_path,
                content_fingerprint,
                tool,
                model,
                verdict.as_str(),
                risk.as_str(),
                summary,
                findings_json,
                suggested_note,
                raw_output,
                applied_status.map(|s| s.as_str().to_string()),
                duration_ms as i64,
                now
            ],
        )?;
        let id = self.conn.last_insert_rowid();
        Ok(AgentReviewRecord {
            id,
            project_id: project_id.to_string(),
            rel_path: rel_path.to_string(),
            content_fingerprint: content_fingerprint.to_string(),
            tool: tool.to_string(),
            model: model.to_string(),
            verdict,
            risk,
            summary: summary.to_string(),
            findings: findings.to_vec(),
            suggested_note: suggested_note.to_string(),
            raw_output: raw_output.to_string(),
            has_raw_output: !raw_output.trim().is_empty(),
            applied_status,
            duration_ms,
            created_at: now,
        })
    }

    pub fn get_agent_review_raw_output(&self, review_id: i64) -> Result<String> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT raw_output FROM agent_reviews WHERE id = ?1",
                params![review_id],
                |r| r.get(0),
            )
            .optional()?;
        raw.ok_or_else(|| VaultError::NotFound(format!("Agent review not found: {}", review_id)))
    }

    pub fn get_latest_agent_reviews_map(
        &self,
        project_id: &str,
    ) -> Result<HashMap<(String, String), AgentReviewRecord>> {
        // Avoid reading megabytes of duplicated `raw_output` text on every diff/browser load;
        // expose `has_raw_output` and fetch full raw text lazily via `get_agent_review_raw_output`.
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, rel_path, content_fingerprint, tool, model, verdict, risk,
                    summary, findings_json, suggested_note, CASE WHEN raw_output != '' THEN 1 ELSE 0 END,
                    applied_status, duration_ms, created_at
             FROM agent_reviews
             WHERE project_id = ?1
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |row| {
            let verdict_str: String = row.get(6)?;
            let risk_str: String = row.get(7)?;
            let findings_str: String = row.get(9)?;
            let has_raw: i64 = row.get(11)?;
            let applied_opt: Option<String> = row.get(12)?;
            let findings: Vec<String> = serde_json::from_str(&findings_str).unwrap_or_default();
            Ok(AgentReviewRecord {
                id: row.get(0)?,
                project_id: row.get(1)?,
                rel_path: row.get(2)?,
                content_fingerprint: row.get(3)?,
                tool: row.get(4)?,
                model: row.get(5)?,
                verdict: AgentVerdict::from_str(&verdict_str),
                risk: AgentRiskLevel::from_str(&risk_str),
                summary: row.get(8)?,
                findings,
                suggested_note: row.get(10)?,
                raw_output: String::new(),
                has_raw_output: has_raw != 0,
                applied_status: applied_opt.and_then(|s| ReviewStatus::from_str(&s)),
                duration_ms: row.get::<_, i64>(13)? as u64,
                created_at: row.get(14)?,
            })
        })?;
        let mut map = HashMap::new();
        for r in rows {
            let rec = r?;
            map.insert((rec.rel_path.clone(), rec.content_fingerprint.clone()), rec);
        }
        Ok(map)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_directory_agent_review(
        &self,
        project_id: &str,
        revision_id: &str,
        dir_path: &str,
        include_subdirs: bool,
        tool: &str,
        model: &str,
        overall_verdict: AgentVerdict,
        overall_risk: AgentRiskLevel,
        summary: &str,
        missing_assets: &[String],
        consistency_issues: &[String],
        recommendations: &[String],
        art_feedback: &str,
        extra_instruction: &str,
        item_count: usize,
        reviewed_count: usize,
        skipped_count: usize,
        failed_count: usize,
        duration_ms: u64,
        raw_output: &str,
        execution_log: &str,
        issues: &[crate::models::DirectoryReviewIssue],
        export_dir: &str,
    ) -> Result<DirectoryAgentReviewRecord> {
        let now = Utc::now().timestamp_millis();
        let missing_json = serde_json::to_string(missing_assets)?;
        let consistency_json = serde_json::to_string(consistency_issues)?;
        let rec_json = serde_json::to_string(recommendations)?;
        let issues_json = serde_json::to_string(issues)?;
        self.conn.execute(
            "INSERT INTO directory_agent_reviews (
                project_id, revision_id, dir_path, include_subdirs, tool, model,
                overall_verdict, overall_risk, summary,
                missing_assets_json, consistency_issues_json, recommendations_json,
                art_feedback, extra_instruction,
                item_count, reviewed_count, skipped_count, failed_count, duration_ms, created_at,
                raw_output, execution_log, issues_json, export_dir
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
            params![
                project_id,
                revision_id,
                dir_path,
                if include_subdirs { 1 } else { 0 },
                tool,
                model,
                overall_verdict.as_str(),
                overall_risk.as_str(),
                summary,
                missing_json,
                consistency_json,
                rec_json,
                art_feedback,
                extra_instruction,
                item_count as i64,
                reviewed_count as i64,
                skipped_count as i64,
                failed_count as i64,
                duration_ms as i64,
                now,
                raw_output,
                execution_log,
                issues_json,
                export_dir
            ],
        )?;
        let id = self.conn.last_insert_rowid();
        Ok(DirectoryAgentReviewRecord {
            id,
            project_id: project_id.to_string(),
            revision_id: revision_id.to_string(),
            dir_path: dir_path.to_string(),
            include_subdirs,
            tool: tool.to_string(),
            model: model.to_string(),
            overall_verdict,
            overall_risk,
            summary: summary.to_string(),
            missing_assets: missing_assets.to_vec(),
            consistency_issues: consistency_issues.to_vec(),
            recommendations: recommendations.to_vec(),
            art_feedback: art_feedback.to_string(),
            extra_instruction: extra_instruction.to_string(),
            item_count,
            reviewed_count,
            skipped_count,
            failed_count,
            duration_ms,
            created_at: now,
            has_raw_output: !raw_output.trim().is_empty() || !execution_log.trim().is_empty(),
            issues: issues.to_vec(),
            export_dir: export_dir.to_string(),
        })
    }

    pub fn update_directory_agent_review_export(
        &self,
        review_id: i64,
        issues: &[crate::models::DirectoryReviewIssue],
        export_dir: &str,
        art_feedback: &str,
    ) -> Result<DirectoryAgentReviewRecord> {
        let issues_json = serde_json::to_string(issues)?;
        self.conn.execute(
            "UPDATE directory_agent_reviews
             SET issues_json = ?1, export_dir = ?2, art_feedback = ?3
             WHERE id = ?4",
            params![issues_json, export_dir, art_feedback, review_id],
        )?;
        self.get_directory_agent_review(review_id)
    }

    pub fn get_directory_agent_review(&self, review_id: i64) -> Result<DirectoryAgentReviewRecord> {
        self.conn
            .query_row(
                "SELECT id, project_id, revision_id, dir_path, include_subdirs, tool,
                        overall_verdict, overall_risk, summary,
                        missing_assets_json, consistency_issues_json, recommendations_json,
                        art_feedback, extra_instruction,
                        item_count, reviewed_count, skipped_count, failed_count, duration_ms,
                        model, created_at,
                        CASE WHEN length(raw_output) > 0 OR length(execution_log) > 0 OR reviewed_count > 0 THEN 1 ELSE 0 END,
                        issues_json, export_dir
                 FROM directory_agent_reviews
                 WHERE id = ?1",
                params![review_id],
                Self::map_directory_review_row,
            )
            .optional()?
            .ok_or_else(|| VaultError::NotFound(format!("未找到目录 AI 审核记录: {}", review_id)))
    }

    fn map_directory_review_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DirectoryAgentReviewRecord> {
        let verdict_str: String = row.get(6)?;
        let risk_str: String = row.get(7)?;
        let missing_str: String = row.get(9)?;
        let consistency_str: String = row.get(10)?;
        let rec_str: String = row.get(11)?;
        let has_log: i64 = row.get(21).unwrap_or(0);
        let issues_str: String = row.get(22).unwrap_or_else(|_| "[]".to_string());
        let export_dir: String = row.get(23).unwrap_or_default();
        Ok(DirectoryAgentReviewRecord {
            id: row.get(0)?,
            project_id: row.get(1)?,
            revision_id: row.get(2)?,
            dir_path: row.get(3)?,
            include_subdirs: row.get::<_, i64>(4)? != 0,
            tool: row.get(5)?,
            model: row.get(19)?,
            overall_verdict: AgentVerdict::from_str(&verdict_str),
            overall_risk: AgentRiskLevel::from_str(&risk_str),
            summary: row.get(8)?,
            missing_assets: serde_json::from_str(&missing_str).unwrap_or_default(),
            consistency_issues: serde_json::from_str(&consistency_str).unwrap_or_default(),
            recommendations: serde_json::from_str(&rec_str).unwrap_or_default(),
            art_feedback: row.get(12)?,
            extra_instruction: row.get(13)?,
            item_count: row.get::<_, i64>(14)? as usize,
            reviewed_count: row.get::<_, i64>(15)? as usize,
            skipped_count: row.get::<_, i64>(16)? as usize,
            failed_count: row.get::<_, i64>(17)? as usize,
            duration_ms: row.get::<_, i64>(18)? as u64,
            created_at: row.get(20)?,
            has_raw_output: has_log != 0,
            issues: serde_json::from_str(&issues_str).unwrap_or_default(),
            export_dir,
        })
    }

    /// Return the latest directory-level Agent review record for each reviewed directory in a project.
    pub fn list_latest_directory_agent_reviews(
        &self,
        project_id: &str,
    ) -> Result<Vec<DirectoryAgentReviewRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, revision_id, dir_path, include_subdirs, tool,
                    overall_verdict, overall_risk, summary,
                    missing_assets_json, consistency_issues_json, recommendations_json,
                    art_feedback, extra_instruction,
                    item_count, reviewed_count, skipped_count, failed_count, duration_ms,
                    model, created_at,
                    CASE WHEN length(raw_output) > 0 OR length(execution_log) > 0 OR reviewed_count > 0 THEN 1 ELSE 0 END,
                    issues_json, export_dir
             FROM directory_agent_reviews
             WHERE project_id = ?1
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![project_id], Self::map_directory_review_row)?;
        let mut latest_by_dir: std::collections::BTreeMap<String, DirectoryAgentReviewRecord> =
            std::collections::BTreeMap::new();
        for r in rows {
            let rec = r?;
            latest_by_dir.insert(rec.dir_path.clone(), rec);
        }
        let mut out: Vec<DirectoryAgentReviewRecord> = latest_by_dir.into_values().collect();
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(out)
    }

    pub fn list_directory_agent_review_history(
        &self,
        project_id: &str,
        dir_path: &str,
        limit: usize,
    ) -> Result<Vec<DirectoryAgentReviewRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, revision_id, dir_path, include_subdirs, tool,
                    overall_verdict, overall_risk, summary,
                    missing_assets_json, consistency_issues_json, recommendations_json,
                    art_feedback, extra_instruction,
                    item_count, reviewed_count, skipped_count, failed_count, duration_ms,
                    model, created_at,
                    CASE WHEN length(raw_output) > 0 OR length(execution_log) > 0 OR reviewed_count > 0 THEN 1 ELSE 0 END,
                    issues_json, export_dir
             FROM directory_agent_reviews
             WHERE project_id = ?1 AND dir_path = ?2
             ORDER BY id DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(
            params![project_id, dir_path, limit as i64],
            Self::map_directory_review_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Lazy-load full `raw_output` and `execution_log` for a directory review record.
    /// For legacy records created before `raw_output` was added to `directory_agent_reviews`,
    /// seamlessly falls back to the matching `agent_reviews.raw_output` persisted during the same run.
    pub fn get_directory_agent_review_log(
        &self,
        review_id: i64,
    ) -> Result<crate::models::DirectoryReviewLog> {
        let (project_id, dir_path, tool, model, created_at, mut raw_output, execution_log): (
            String,
            String,
            String,
            String,
            i64,
            String,
            String,
        ) = self
            .conn
            .query_row(
                "SELECT project_id, dir_path, tool, model, created_at, raw_output, execution_log
                 FROM directory_agent_reviews
                 WHERE id = ?1",
                params![review_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| VaultError::NotFound(format!("未找到目录 AI 审核记录: {}", review_id)))?;

        if raw_output.trim().is_empty() {
            let prefix = if dir_path.is_empty() {
                "%".to_string()
            } else {
                format!("{}/%", dir_path.trim_matches('/'))
            };
            let fallback: Option<String> = self
                .conn
                .query_row(
                    "SELECT raw_output FROM agent_reviews
                     WHERE project_id = ?1
                       AND tool = ?2
                       AND model = ?3
                       AND rel_path LIKE ?4
                       AND length(raw_output) > 0
                       AND abs(created_at - ?5) <= 600000
                     ORDER BY abs(created_at - ?5) ASC, id DESC
                     LIMIT 1",
                    params![project_id, tool, model, prefix, created_at],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(txt) = fallback {
                raw_output = txt;
            }
        }

        Ok(crate::models::DirectoryReviewLog {
            raw_output,
            execution_log,
        })
    }

    pub fn storage_counts(&self) -> Result<(usize, usize, usize, usize, u64)> {
        let projects: i64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))?;
        let revisions: i64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM revisions", [], |r| r.get(0))?;
        let blobs: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM blobs WHERE storage_state = 'stored'",
            [],
            |r| r.get(0),
        )?;
        let entries: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM revision_entries WHERE storage_state = 'stored'",
            [],
            |r| r.get(0),
        )?;
        let logical_bytes: i64 = self.conn.query_row(
            "SELECT COALESCE(SUM(size), 0) FROM revision_entries WHERE storage_state = 'stored'",
            [],
            |r| r.get(0),
        )?;
        Ok((
            projects as usize,
            revisions as usize,
            blobs as usize,
            entries as usize,
            logical_bytes as u64,
        ))
    }

    /// Return IDs of revisions in a project whose incremental `revision_deltas` cache has not been populated yet.
    pub fn list_unpopulated_delta_revisions(&self, project_id: &str) -> Result<HashSet<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT id FROM revisions WHERE project_id = ?1 AND deltas_populated = 0",
        )?;
        let rows = stmt.query_map(params![project_id], |r| r.get::<_, String>(0))?;
        let mut set = HashSet::new();
        for r in rows {
            set.insert(r?);
        }
        Ok(set)
    }

    /// Persist precomputed incremental deltas for a revision and mark `deltas_populated = 1`.
    pub fn save_revision_deltas(
        &self,
        revision_id: &str,
        deltas: &[(String, Option<String>, &'static str, String, bool)],
    ) -> Result<()> {
        self.conn.execute("SAVEPOINT sp_save_deltas", [])?;
        let res = (|| -> Result<()> {
            self.conn.execute(
                "DELETE FROM revision_deltas WHERE revision_id = ?1",
                params![revision_id],
            )?;
            {
                let mut stmt = self.conn.prepare(
                    "INSERT INTO revision_deltas (revision_id, rel_path, old_path, change_type, content_fingerprint, dimension_changed)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )?;
                for (rel_path, old_path, ct, fp, dim_chg) in deltas {
                    stmt.execute(params![
                        revision_id,
                        rel_path,
                        old_path.as_deref(),
                        ct,
                        fp,
                        if *dim_chg { 1 } else { 0 }
                    ])?;
                }
            }
            self.conn.execute(
                "UPDATE revisions SET deltas_populated = 1 WHERE id = ?1",
                params![revision_id],
            )?;
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute("RELEASE SAVEPOINT sp_save_deltas", [])?;
                Ok(())
            }
            Err(e) => {
                let _ = self
                    .conn
                    .execute("ROLLBACK TO SAVEPOINT sp_save_deltas", []);
                let _ = self.conn.execute("RELEASE SAVEPOINT sp_save_deltas", []);
                Err(e)
            }
        }
    }

    /// Read compact precomputed delta tuples `(rel_path, change_type, content_fingerprint, dimension_changed)` grouped by `revision_id`.
    pub fn get_project_revision_deltas(
        &self,
        project_id: &str,
    ) -> Result<HashMap<String, Vec<(String, String, String, bool)>>> {
        let mut stmt = self.conn.prepare(
            "SELECT d.revision_id, d.rel_path, d.change_type, d.content_fingerprint, d.dimension_changed
             FROM revision_deltas d
             JOIN revisions r ON r.id = d.revision_id
             WHERE r.project_id = ?1",
        )?;
        let rows = stmt.query_map(params![project_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)? != 0,
            ))
        })?;
        let mut map: HashMap<String, Vec<(String, String, String, bool)>> = HashMap::new();
        for row in rows {
            let (rev_id, rel_path, change_type, fp, dim_chg) = row?;
            map.entry(rev_id)
                .or_default()
                .push((rel_path, change_type, fp, dim_chg));
        }
        Ok(map)
    }

    /// Lightweight query of `(rel_path, size)` for all entries in a single revision.
    pub fn get_revision_entry_sizes(&self, revision_id: &str) -> Result<Vec<(String, u64)>> {
        let mut stmt = self.conn.prepare(
            "SELECT rel_path, size FROM revision_entries WHERE revision_id = ?1",
        )?;
        let rows = stmt.query_map(params![revision_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Delete a non-baseline revision and invalidate its successor's cached delta so timeline stats stay exact.
    pub fn delete_revision(&mut self, project_id: &str, revision_id: &str) -> Result<()> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let baseline: Option<String> = tx
            .query_row(
                "SELECT baseline_revision_id FROM projects WHERE id = ?1",
                params![project_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        if baseline.as_deref() == Some(revision_id) {
            return Err(VaultError::InvalidArgument(
                "当前版本是项目的 UI 基线，请先将其他版本设为基线后再删除。".into(),
            ));
        }

        let seq_no: Option<i64> = tx
            .query_row(
                "SELECT seq_no FROM revisions WHERE id = ?1 AND project_id = ?2",
                params![revision_id, project_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(seq) = seq_no else {
            return Err(VaultError::NotFound(format!("Revision not found: {}", revision_id)));
        };

        tx.execute(
            "DELETE FROM revisions WHERE id = ?1 AND project_id = ?2",
            params![revision_id, project_id],
        )?;

        // Invalidate the immediate successor revision's delta cache so it recomputes against the new predecessor
        tx.execute(
            "UPDATE revisions SET deltas_populated = 0
             WHERE id = (
                 SELECT id FROM revisions
                 WHERE project_id = ?1 AND seq_no > ?2
                 ORDER BY seq_no ASC
                 LIMIT 1
             )",
            params![project_id, seq],
        )?;

        let now = Utc::now().timestamp_millis();
        tx.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, project_id],
        )?;

        tx.commit()?;
        Ok(())
    }

    /// Count or remove `blobs` rows that are no longer referenced by any `revision_entries` row.
    pub fn prune_unreferenced_db_blobs(&mut self, dry_run: bool) -> Result<usize> {
        if dry_run {
            let cnt: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM blobs b
                 WHERE NOT EXISTS (SELECT 1 FROM revision_entries e WHERE e.sha256 = b.sha256)",
                [],
                |r| r.get(0),
            )?;
            return Ok(cnt as usize);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let removed = tx.execute(
            "DELETE FROM blobs
             WHERE NOT EXISTS (SELECT 1 FROM revision_entries e WHERE e.sha256 = blobs.sha256)",
            [],
        )?;
        tx.commit()?;
        Ok(removed)
    }

    /// Return `(stored_object_shas, all_live_cache_keys)` referenced by at least one `revision_entries` row.
    pub fn list_live_blob_keys(&self) -> Result<(HashSet<String>, HashSet<String>)> {
        let mut stmt = self.conn.prepare(
            "SELECT DISTINCT b.sha256, b.storage_state
             FROM blobs b
             WHERE EXISTS (SELECT 1 FROM revision_entries e WHERE e.sha256 = b.sha256)",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut stored_shas = HashSet::new();
        let mut cache_keys = HashSet::new();
        for row in rows {
            let (sha, st) = row?;
            cache_keys.insert(blob_cache_key(&sha));
            if st == "stored" {
                stored_shas.insert(sha);
            }
        }
        Ok((stored_shas, cache_keys))
    }

    pub fn list_stored_blobs_for_verify(&self) -> Result<Vec<(String, u64)>> {
        let mut stmt = self.conn.prepare(
            "SELECT DISTINCT b.sha256, b.size
             FROM blobs b
             WHERE b.storage_state = 'stored'
               AND EXISTS (SELECT 1 FROM revision_entries e WHERE e.sha256 = b.sha256)",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn checkpoint_wal(&self) -> Result<()> {
        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }

    pub fn list_annotations(
        &self,
        project_id: &str,
        rel_path: &str,
    ) -> Result<Vec<AssetAnnotation>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, rel_path, content_fingerprint, seq_no, kind, x, y, w, h, comment, resolved, author, created_at
             FROM asset_annotations
             WHERE project_id = ?1 AND rel_path = ?2
             ORDER BY created_at ASC, seq_no ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![project_id, rel_path], |r| {
            Ok(AssetAnnotation {
                id: r.get(0)?,
                project_id: r.get(1)?,
                rel_path: r.get(2)?,
                content_fingerprint: r.get(3)?,
                seq_no: r.get(4)?,
                kind: r.get(5)?,
                x: r.get(6)?,
                y: r.get(7)?,
                w: r.get(8)?,
                h: r.get(9)?,
                comment: r.get(10)?,
                resolved: r.get::<_, i64>(11)? != 0,
                author: r.get(12)?,
                created_at: r.get(13)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_project_annotations_map(
        &self,
        project_id: &str,
    ) -> Result<HashMap<(String, String), Vec<AssetAnnotation>>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, rel_path, content_fingerprint, seq_no, kind, x, y, w, h, comment, resolved, author, created_at
             FROM asset_annotations
             WHERE project_id = ?1
             ORDER BY seq_no ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |r| {
            Ok(AssetAnnotation {
                id: r.get(0)?,
                project_id: r.get(1)?,
                rel_path: r.get(2)?,
                content_fingerprint: r.get(3)?,
                seq_no: r.get(4)?,
                kind: r.get(5)?,
                x: r.get(6)?,
                y: r.get(7)?,
                w: r.get(8)?,
                h: r.get(9)?,
                comment: r.get(10)?,
                resolved: r.get::<_, i64>(11)? != 0,
                author: r.get(12)?,
                created_at: r.get(13)?,
            })
        })?;
        let mut map: HashMap<(String, String), Vec<AssetAnnotation>> = HashMap::new();
        for r in rows {
            let ann = r?;
            map.entry((ann.rel_path.clone(), ann.content_fingerprint.clone()))
                .or_default()
                .push(ann);
        }
        Ok(map)
    }

    pub fn insert_annotation(&self, req: &CreateAnnotationRequest) -> Result<AssetAnnotation> {
        let now = Utc::now().timestamp_millis();
        let next_seq: i64 = self.conn.query_row(
            "SELECT COALESCE(MAX(seq_no), 0) + 1 FROM asset_annotations
             WHERE project_id = ?1 AND rel_path = ?2 AND content_fingerprint = ?3",
            params![req.project_id, req.rel_path, req.content_fingerprint],
            |r| r.get(0),
        )?;
        let kind = if req.kind == "rect" { "rect" } else { "pin" };
        let author = if req.author.trim().is_empty() {
            "human"
        } else {
            req.author.trim()
        };
        self.conn.execute(
            "INSERT INTO asset_annotations
             (project_id, rel_path, content_fingerprint, seq_no, kind, x, y, w, h, comment, resolved, author, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12)",
            params![
                req.project_id,
                req.rel_path,
                req.content_fingerprint,
                next_seq,
                kind,
                req.x.clamp(0.0, 1.0),
                req.y.clamp(0.0, 1.0),
                req.w.clamp(0.0, 1.0),
                req.h.clamp(0.0, 1.0),
                req.comment.trim(),
                author,
                now
            ],
        )?;
        let id = self.conn.last_insert_rowid();
        Ok(AssetAnnotation {
            id,
            project_id: req.project_id.clone(),
            rel_path: req.rel_path.clone(),
            content_fingerprint: req.content_fingerprint.clone(),
            seq_no: next_seq,
            kind: kind.to_string(),
            x: req.x.clamp(0.0, 1.0),
            y: req.y.clamp(0.0, 1.0),
            w: req.w.clamp(0.0, 1.0),
            h: req.h.clamp(0.0, 1.0),
            comment: req.comment.trim().to_string(),
            resolved: false,
            author: author.to_string(),
            created_at: now,
        })
    }

    pub fn update_annotation(
        &self,
        id: i64,
        comment: Option<&str>,
        resolved: Option<bool>,
    ) -> Result<()> {
        if let Some(c) = comment {
            self.conn.execute(
                "UPDATE asset_annotations SET comment = ?1 WHERE id = ?2",
                params![c.trim(), id],
            )?;
        }
        if let Some(r) = resolved {
            self.conn.execute(
                "UPDATE asset_annotations SET resolved = ?1 WHERE id = ?2",
                params![if r { 1 } else { 0 }, id],
            )?;
        }
        Ok(())
    }

    pub fn delete_annotation(&self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM asset_annotations WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn get_project_asset_tags_map(
        &self,
        project_id: &str,
    ) -> Result<HashMap<String, Vec<String>>> {
        let mut stmt = self.conn.prepare(
            "SELECT rel_path, tag FROM asset_tags WHERE project_id = ?1 ORDER BY tag ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        for r in rows {
            let (rel, tag) = r?;
            map.entry(rel).or_default().push(tag);
        }
        Ok(map)
    }

    pub fn set_asset_tags(
        &self,
        project_id: &str,
        rel_path: &str,
        tags: &[String],
        source: &str,
    ) -> Result<Vec<String>> {
        let norm_rel = rel_path.replace('\\', "/");
        let now = Utc::now().timestamp_millis();
        let src = if source.trim().is_empty() {
            "human"
        } else {
            source.trim()
        };
        let mut clean: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for t in tags {
            let s = t.trim().trim_start_matches('#').trim().to_string();
            if s.is_empty() {
                continue;
            }
            if seen.insert(s.to_lowercase()) {
                clean.push(s);
            }
        }
        self.conn.execute(
            "DELETE FROM asset_tags WHERE project_id = ?1 AND rel_path = ?2",
            params![project_id, norm_rel],
        )?;
        for tag in &clean {
            self.conn.execute(
                "INSERT OR IGNORE INTO asset_tags (project_id, rel_path, tag, source, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![project_id, norm_rel, tag, src, now],
            )?;
        }
        clean.sort();
        Ok(clean)
    }

    pub fn batch_add_asset_tag(
        &self,
        project_id: &str,
        rel_paths: &[String],
        tag: &str,
        source: &str,
    ) -> Result<usize> {
        let clean_tag = tag.trim().trim_start_matches('#').trim();
        if clean_tag.is_empty() || rel_paths.is_empty() {
            return Ok(0);
        }
        let now = Utc::now().timestamp_millis();
        let src = if source.trim().is_empty() {
            "human"
        } else {
            source.trim()
        };
        let mut added = 0usize;
        for rel in rel_paths {
            let norm = rel.replace('\\', "/");
            let changed = self.conn.execute(
                "INSERT OR IGNORE INTO asset_tags (project_id, rel_path, tag, source, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![project_id, norm, clean_tag, src, now],
            )?;
            added += changed;
        }
        Ok(added)
    }

    pub fn list_project_tags(&self, project_id: &str) -> Result<Vec<ProjectTagCount>> {
        let mut stmt = self.conn.prepare(
            "SELECT tag, COUNT(*) AS cnt FROM asset_tags
             WHERE project_id = ?1
             GROUP BY tag
             ORDER BY cnt DESC, tag ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |r| {
            Ok(ProjectTagCount {
                tag: r.get(0)?,
                count: r.get::<_, i64>(1)? as usize,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_ocr_cache(&self, sha256: &str, engine_key: &str) -> Result<Option<OcrImageResult>> {
        let row = self
            .conn
            .query_row(
                "SELECT sha256, engine_key, image_width, image_height, tiled, lines_json, duration_ms, created_at
                 FROM ocr_cache WHERE sha256 = ?1 AND engine_key = ?2",
                params![sha256, engine_key],
                |r| {
                    let lines_json: String = r.get(5)?;
                    let lines: Vec<OcrTextLine> =
                        serde_json::from_str(&lines_json).unwrap_or_default();
                    Ok(OcrImageResult {
                        sha256: r.get(0)?,
                        engine_key: r.get(1)?,
                        image_width: r.get::<_, i64>(2)? as u32,
                        image_height: r.get::<_, i64>(3)? as u32,
                        tiled: r.get::<_, i64>(4)? != 0,
                        lines,
                        duration_ms: r.get::<_, i64>(6)? as u64,
                        from_cache: true,
                        created_at: r.get(7)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn save_ocr_cache(&self, result: &OcrImageResult) -> Result<()> {
        let lines_json = serde_json::to_string(&result.lines)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO ocr_cache
             (sha256, engine_key, image_width, image_height, tiled, lines_json, duration_ms, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                result.sha256,
                result.engine_key,
                result.image_width as i64,
                result.image_height as i64,
                if result.tiled { 1i64 } else { 0i64 },
                lines_json,
                result.duration_ms as i64,
                result.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn count_ocr_cache(&self) -> Result<u64> {
        let cnt: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM ocr_cache", [], |r| r.get(0))?;
        Ok(cnt.max(0) as u64)
    }

    pub fn clear_ocr_cache(&self) -> Result<usize> {
        let deleted = self.conn.execute("DELETE FROM ocr_cache", [])?;
        Ok(deleted)
    }
}
