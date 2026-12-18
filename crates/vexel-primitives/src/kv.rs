use std::path::Path;
use std::sync::Mutex;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use vexel_kernel::{KernelError, KernelResult};

/// Isolated per-plugin SQLite WAL KV store.
/// Every query strictly binds `plugin_id`, preventing any cross-plugin access.
pub struct PluginKvStore {
    conn: Mutex<Connection>,
}

impl PluginKvStore {
    pub fn open(db_path: impl AsRef<Path>) -> KernelResult<Self> {
        if let Some(parent) = db_path.as_ref().parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path.as_ref())
            .map_err(|e| KernelError::Internal(format!("sqlite open failed: {e}")))?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS plugin_kv (
                plugin_id TEXT NOT NULL,
                key TEXT NOT NULL,
                value_json TEXT NOT NULL,
                updated_ms INTEGER NOT NULL,
                PRIMARY KEY (plugin_id, key)
            );
            ",
        )
        .map_err(|e| KernelError::Internal(format!("sqlite init failed: {e}")))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn get(&self, plugin_id: &str, key: &str) -> KernelResult<Option<Value>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("kv lock poisoned".into()))?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM plugin_kv WHERE plugin_id = ?1 AND key = ?2",
                params![plugin_id, key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| KernelError::Internal(format!("kv get failed: {e}")))?;
        match raw {
            Some(s) => serde_json::from_str(&s)
                .map(Some)
                .map_err(|e| KernelError::Internal(format!("kv parse failed: {e}"))),
            None => Ok(None),
        }
    }

    pub fn set(&self, plugin_id: &str, key: &str, value: &Value) -> KernelResult<()> {
        if key.is_empty() || key.len() > 256 {
            return Err(KernelError::InvalidArgument(
                "kv key must be 1..=256 characters".into(),
            ));
        }
        let serialized = serde_json::to_string(value)
            .map_err(|e| KernelError::InvalidArgument(format!("kv serialize failed: {e}")))?;
        let now = Utc::now().timestamp_millis();
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("kv lock poisoned".into()))?;
        conn.execute(
            "INSERT INTO plugin_kv (plugin_id, key, value_json, updated_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(plugin_id, key) DO UPDATE SET value_json = excluded.value_json, updated_ms = excluded.updated_ms",
            params![plugin_id, key, serialized, now],
        )
        .map_err(|e| KernelError::Internal(format!("kv set failed: {e}")))?;
        Ok(())
    }

    pub fn delete(&self, plugin_id: &str, key: &str) -> KernelResult<bool> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("kv lock poisoned".into()))?;
        let changed = conn
            .execute(
                "DELETE FROM plugin_kv WHERE plugin_id = ?1 AND key = ?2",
                params![plugin_id, key],
            )
            .map_err(|e| KernelError::Internal(format!("kv delete failed: {e}")))?;
        Ok(changed > 0)
    }

    pub fn list_keys(&self, plugin_id: &str) -> KernelResult<Vec<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("kv lock poisoned".into()))?;
        let mut stmt = conn
            .prepare("SELECT key FROM plugin_kv WHERE plugin_id = ?1 ORDER BY key ASC")
            .map_err(|e| KernelError::Internal(format!("kv list failed: {e}")))?;
        let rows = stmt
            .query_map(params![plugin_id], |row| row.get::<_, String>(0))
            .map_err(|e| KernelError::Internal(format!("kv list query failed: {e}")))?;
        let mut keys = Vec::new();
        for r in rows {
            keys.push(r.map_err(|e| KernelError::Internal(e.to_string()))?);
        }
        Ok(keys)
    }

    pub fn checkpoint_wal(&self) -> KernelResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| KernelError::Internal("kv lock poisoned".into()))?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }
}
