use std::collections::HashMap;
use std::path::Path;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{Result, VaultError};
use crate::models::{
    AgentReviewRecord, AgentRiskLevel, AgentVerdict, AssetKind, AssetMeta, AuditLogEntry,
    DirectoryAgentReviewRecord, LintWarning, Project, ProjectConfig, ReviewProgress,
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

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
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
            CREATE INDEX IF NOT EXISTS idx_dir_agent_reviews_lookup ON directory_agent_reviews(project_id, dir_path, id DESC);",
        )?;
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
        Ok(format!("{}:{}:{}:{}", rev_cnt, rev_max, hist_max, proj_max))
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
        let all = self.list_projects()?;
        all.into_iter()
            .find(|p| p.id == project_id_or_name || p.name == project_id_or_name)
            .ok_or_else(|| VaultError::NotFound(format!("Project not found: {}", project_id_or_name)))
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
            let has_preview = meta.psd.as_ref().map(|p| p.has_preview).unwrap_or(false);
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
                    let has_preview = meta.psd.as_ref().map(|p| p.has_preview).unwrap_or(false);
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
                        let has_preview = meta.psd.as_ref().map(|p| p.has_preview).unwrap_or(false);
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
            applied_status,
            duration_ms,
            created_at: now,
        })
    }

    pub fn get_latest_agent_reviews_map(
        &self,
        project_id: &str,
    ) -> Result<HashMap<(String, String), AgentReviewRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, project_id, rel_path, content_fingerprint, tool, model, verdict, risk,
                    summary, findings_json, suggested_note, raw_output, applied_status, duration_ms, created_at
             FROM agent_reviews
             WHERE project_id = ?1
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |row| {
            let verdict_str: String = row.get(6)?;
            let risk_str: String = row.get(7)?;
            let findings_str: String = row.get(9)?;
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
                raw_output: row.get(11)?,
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
    ) -> Result<DirectoryAgentReviewRecord> {
        let now = Utc::now().timestamp_millis();
        let missing_json = serde_json::to_string(missing_assets)?;
        let consistency_json = serde_json::to_string(consistency_issues)?;
        let rec_json = serde_json::to_string(recommendations)?;
        self.conn.execute(
            "INSERT INTO directory_agent_reviews (
                project_id, revision_id, dir_path, include_subdirs, tool, model,
                overall_verdict, overall_risk, summary,
                missing_assets_json, consistency_issues_json, recommendations_json,
                art_feedback, extra_instruction,
                item_count, reviewed_count, skipped_count, failed_count, duration_ms, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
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
                now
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
        })
    }

    fn map_directory_review_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DirectoryAgentReviewRecord> {
        let verdict_str: String = row.get(6)?;
        let risk_str: String = row.get(7)?;
        let missing_str: String = row.get(9)?;
        let consistency_str: String = row.get(10)?;
        let rec_str: String = row.get(11)?;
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
                    model, created_at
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
                    model, created_at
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
}
