use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use artvault_core::agent_review::{
    detect_agent_tools as core_detect_agents, fetch_agent_models as core_fetch_models,
    test_agent_connection as core_test_agent,
};
use artvault_core::config::{
    default_suggested_vault_root, load_global_config, save_global_config,
};
use artvault_core::models::{
    AgentModelOption, AgentProfileConfig, AgentReviewConfig, AgentReviewRecord, AgentRiskLevel,
    AgentTestResult, AgentToolKind, AgentToolStatus, AgentVerdict, AssetAnnotation,
    AssetHistoryPoint, AuditLogEntry, CreateAnnotationRequest, DiffResult,
    DirectoryAgentReviewRecord, DirectoryReviewRequest, ExportProcessOptions, ExportResult,
    GcReport, GlobalConfig, GovernanceReport, PixelDiffSummary, Project, ProjectConfig,
    ProjectOverviewItem, ProjectProfileBundle, ProjectTagCount, ReviewStateRecord, ReviewStatus,
    ReviewUpdateRequest, Revision, RevisionEntry, ScanPreviewResult, SourceCheckResult,
    StorageStats, SyncResult, VaultVerifyReport, VisualFeatureBackfillResult, WebhookConfig,
};
use artvault_core::storage::{check_source_accessible, normalize_source_path};
use artvault_core::VaultEngine;

pub struct AppState {
    pub vault_root: RwLock<Option<PathBuf>>,
    pub agent_batch_cancel: Arc<AtomicBool>,
    pub scan_cancel: Arc<AtomicBool>,
    pub project_ingest_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Persistent reusable VaultEngine for fast DB IPC calls & 3-second WAL marker checks.
    pub engine_cache: Arc<Mutex<Option<(PathBuf, VaultEngine)>>>,
    /// Vault roots already initialized & migrated in this process (allows `VaultEngine::open_fast`).
    pub migrated_roots: Arc<Mutex<HashSet<PathBuf>>>,
    /// Last DB change marker written by this desktop process (suppresses redundant self-reload loops).
    pub last_self_marker: Arc<Mutex<Option<String>>>,
}

impl AppState {
    pub fn new() -> Self {
        let initial = load_global_config()
            .ok()
            .and_then(|c| c.vault_root)
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        Self {
            vault_root: RwLock::new(initial),
            agent_batch_cancel: Arc::new(AtomicBool::new(false)),
            scan_cancel: Arc::new(AtomicBool::new(false)),
            project_ingest_locks: Mutex::new(HashMap::new()),
            engine_cache: Arc::new(Mutex::new(None)),
            migrated_roots: Arc::new(Mutex::new(HashSet::new())),
            last_self_marker: Arc::new(Mutex::new(None)),
        }
    }

    pub fn project_ingest_lock(&self, project_id: &str) -> Arc<Mutex<()>> {
        let mut map = self
            .project_ingest_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.entry(project_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn current_root(&self) -> Result<PathBuf, String> {
        self.vault_root
            .read()
            .map_err(|e| e.to_string())?
            .clone()
            .ok_or_else(|| "本地仓库尚未配置，请先选择存储目录".to_string())
    }

    /// Borrow the cached persistent `VaultEngine` for fast DB queries/writes without reopening SQLite.
    pub fn with_cached_engine<T, F>(
        cache: &Mutex<Option<(PathBuf, VaultEngine)>>,
        migrated: &Mutex<HashSet<PathBuf>>,
        root: &PathBuf,
        f: F,
    ) -> Result<T, String>
    where
        F: FnOnce(&mut VaultEngine) -> Result<T, String>,
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        let needs_open = match guard.as_ref() {
            Some((cached_root, _)) => cached_root != root,
            None => true,
        };
        if needs_open {
            let engine = VaultEngine::open(root).map_err(|e| e.to_string())?;
            migrated
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(root.clone());
            *guard = Some((root.clone(), engine));
        }
        let (_, engine) = guard.as_mut().unwrap();
        f(engine)
    }

    /// Open a dedicated `VaultEngine` for long-running NAS / AI tasks so the fast UI connection is never blocked.
    pub fn open_dedicated(
        migrated: &Mutex<HashSet<PathBuf>>,
        root: &PathBuf,
    ) -> Result<VaultEngine, String> {
        let already = migrated
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(root);
        if already {
            VaultEngine::open_fast(root).map_err(|e| e.to_string())
        } else {
            let engine = VaultEngine::open(root).map_err(|e| e.to_string())?;
            migrated
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(root.clone());
            Ok(engine)
        }
    }

    pub fn note_self_marker(self_marker: &Mutex<Option<String>>, engine: &VaultEngine) {
        if let Ok(m) = engine.db_change_marker() {
            *self_marker.lock().unwrap_or_else(|e| e.into_inner()) = Some(m);
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CliInfo {
    pub cli_path: String,
    pub cli_exists: bool,
    pub vault_root: Option<String>,
}

#[tauri::command]
pub async fn get_global_config() -> Result<GlobalConfig, String> {
    tokio::task::spawn_blocking(|| load_global_config().map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_suggested_vault_root() -> Result<String, String> {
    Ok(default_suggested_vault_root().to_string_lossy().to_string())
}

#[tauri::command]
pub async fn save_global_settings(
    state: State<'_, AppState>,
    config: GlobalConfig,
) -> Result<GlobalConfig, String> {
    if let Some(root) = &config.vault_root {
        if !root.trim().is_empty() {
            let p = PathBuf::from(root);
            tokio::task::spawn_blocking(move || VaultEngine::open(&p).map(|_| ()).map_err(|e| e.to_string()))
                .await
                .map_err(|e| e.to_string())??;
            let mut guard = state.vault_root.write().map_err(|e| e.to_string())?;
            *guard = Some(PathBuf::from(root));
        }
    }
    let cfg_clone = config.clone();
    tokio::task::spawn_blocking(move || save_global_config(&cfg_clone).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())??;
    Ok(config)
}

#[tauri::command]
pub async fn get_cli_info(state: State<'_, AppState>) -> Result<CliInfo, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let mut candidate = exe_dir
        .as_ref()
        .map(|d| d.join("artvault-cli.exe"))
        .unwrap_or_else(|| PathBuf::from("artvault-cli.exe"));
    if !candidate.exists() {
        // Fallback during dev mode: workspace target/debug or target/release
        if let Some(d) = &exe_dir {
            let alt = d.join("artvault-cli.exe");
            if alt.exists() {
                candidate = alt;
            }
        }
    }
    let vault_root = state
        .vault_root
        .read()
        .ok()
        .and_then(|g| g.clone())
        .map(|p| p.to_string_lossy().to_string());
    Ok(CliInfo {
        cli_exists: candidate.exists(),
        cli_path: candidate.to_string_lossy().to_string(),
        vault_root,
    })
}

#[tauri::command]
pub async fn check_source_path(source_path: String) -> Result<SourceCheckResult, String> {
    tokio::task::spawn_blocking(move || check_source_accessible(&source_path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_projects(state: State<'_, AppState>) -> Result<Vec<Project>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine.list_projects().map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_project(
    state: State<'_, AppState>,
    name: String,
    source_path: String,
    config: Option<ProjectConfig>,
) -> Result<Project, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .create_project(&name, &source_path, config)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn update_project(
    state: State<'_, AppState>,
    project_id: String,
    name: String,
    source_path: String,
    config: ProjectConfig,
) -> Result<Project, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .update_project(&project_id, &name, &source_path, config)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_project(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<(), String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine.delete_project(&project_id).map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_baseline(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
) -> Result<Project, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .set_baseline(&project_id, &revision_selector)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_revisions(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Vec<Revision>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine.list_revisions(&project_id).map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_revision(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
) -> Result<(), String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .delete_revision(&project_id, &revision_selector)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn update_revision_meta(
    state: State<'_, AppState>,
    revision_id: String,
    note: String,
    tags: Vec<String>,
) -> Result<(), String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .update_revision_meta(&revision_id, &note, &tags)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_revision_entries(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
) -> Result<Vec<RevisionEntry>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .get_revision_entries(&project_id, &revision_selector)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_asset_history(
    state: State<'_, AppState>,
    project_id: String,
    rel_path: String,
) -> Result<Vec<AssetHistoryPoint>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .get_asset_history(&project_id, &rel_path)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cancel_scan_operation(state: State<'_, AppState>) -> Result<(), String> {
    state.scan_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub async fn scan_preview(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    force_strict: bool,
) -> Result<ScanPreviewResult, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    let cancel = state.scan_cancel.clone();
    cancel.store(false, Ordering::SeqCst);
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        let on_progress = |ev: artvault_core::models::ScanProgressEvent| {
            let _ = app.emit("vault:scan-progress", ev);
        };
        engine
            .scan_preview_with_hooks(&project_id, force_strict, Some(&cancel), Some(&on_progress))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ingest_snapshot(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    note: String,
    tags: Vec<String>,
    force_strict: bool,
    allow_empty: bool,
) -> Result<Option<Revision>, String> {
    let root = state.current_root()?;
    let lock = state.project_ingest_lock(&project_id);
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    let cancel = state.scan_cancel.clone();
    cancel.store(false, Ordering::SeqCst);
    let app_for_cb = app.clone();
    let rev = tokio::task::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut engine = AppState::open_dedicated(&migrated, &root)?;
        let on_progress = |ev: artvault_core::models::ScanProgressEvent| {
            let _ = app_for_cb.emit("vault:scan-progress", ev);
        };
        let res = engine
            .ingest_with_hooks(
                &project_id,
                "manual",
                &note,
                &tags,
                force_strict,
                allow_empty,
                Some(&cancel),
                Some(&on_progress),
            )
            .map_err(|e| e.to_string())?;
        AppState::note_self_marker(&self_marker, &engine);
        Ok::<_, String>(res)
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit("vault:data-updated", ());
    Ok(rev)
}

#[tauri::command]
pub async fn pull_metadata_blob(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
    rel_path: String,
    force: Option<bool>,
) -> Result<String, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let mut engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        engine
            .pull_metadata_blob_with_options(
                &project_id,
                &revision_selector,
                &rel_path,
                force.unwrap_or(false),
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Serialize)]
pub struct PsdRefreshResult {
    pub total: usize,
    pub upgraded: usize,
    pub failed: usize,
}

#[tauri::command]
pub async fn refresh_psd_previews(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
    force_regenerate: bool,
) -> Result<PsdRefreshResult, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let (total, upgraded, failed) = engine
            .refresh_psd_previews(&project_id, &revision_selector, force_regenerate)
            .map_err(|e| e.to_string())?;
        Ok::<_, String>(PsdRefreshResult {
            total,
            upgraded,
            failed,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn compute_diff(
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    to_selector: String,
    status_filter: Option<ReviewStatus>,
) -> Result<DiffResult, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .diff(&project_id, from_selector.as_deref(), &to_selector, status_filter)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn compute_pixel_diff(
    state: State<'_, AppState>,
    old_rel_path: String,
    old_sha256: String,
    new_rel_path: String,
    new_sha256: String,
    threshold: u8,
) -> Result<PixelDiffSummary, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        engine
            .compute_pixel_diff_by_sha(&old_rel_path, &old_sha256, &new_rel_path, &new_sha256, threshold)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn update_review(
    state: State<'_, AppState>,
    req: ReviewUpdateRequest,
) -> Result<ReviewStateRecord, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine.update_review(&req).map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_update_review(
    state: State<'_, AppState>,
    requests: Vec<ReviewUpdateRequest>,
) -> Result<Vec<ReviewStateRecord>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .batch_update_reviews(&requests)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_audit_logs(
    state: State<'_, AppState>,
    project_id: String,
    limit: Option<usize>,
) -> Result<Vec<AuditLogEntry>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .list_audit_logs(&project_id, limit.unwrap_or(200))
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_agent_review_raw_output(
    state: State<'_, AppState>,
    review_id: i64,
) -> Result<String, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .get_agent_review_raw_output(review_id)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_gc(
    state: State<'_, AppState>,
    dry_run: bool,
) -> Result<GcReport, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        let mut engine = AppState::open_dedicated(&migrated, &root)?;
        let report = engine.run_gc(dry_run).map_err(|e| e.to_string())?;
        if !dry_run {
            AppState::note_self_marker(&self_marker, &engine);
        }
        Ok::<_, String>(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn verify_vault(
    state: State<'_, AppState>,
    full_hash: bool,
) -> Result<VaultVerifyReport, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        engine.verify_vault(full_hash).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_governance_report(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
    similarity_max_distance: Option<u32>,
    min_similarity_pct: Option<u8>,
    cross_dir_only: Option<bool>,
    exclude_skip_lint: Option<bool>,
) -> Result<GovernanceReport, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    let opts = if let Some(min_pct) = min_similarity_pct {
        artvault_core::analytics::SimilarityOptions {
            min_similarity_pct: min_pct.clamp(70, 99),
            cross_dir_only: cross_dir_only.unwrap_or(false),
            exclude_skip_lint: exclude_skip_lint.unwrap_or(true),
        }
    } else if let Some(max_dist) = similarity_max_distance {
        let mut base = artvault_core::analytics::SimilarityOptions::from_legacy_distance(max_dist);
        if let Some(c) = cross_dir_only {
            base.cross_dir_only = c;
        }
        if let Some(e) = exclude_skip_lint {
            base.exclude_skip_lint = e;
        }
        base
    } else {
        artvault_core::analytics::SimilarityOptions {
            cross_dir_only: cross_dir_only.unwrap_or(false),
            exclude_skip_lint: exclude_skip_lint.unwrap_or(true),
            ..Default::default()
        }
    };
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        engine
            .get_governance_report_with_options(&project_id, &revision_selector, opts)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn backfill_visual_features(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
) -> Result<VisualFeatureBackfillResult, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        let res = engine
            .backfill_visual_features(&project_id, &revision_selector)
            .map_err(|e| e.to_string())?;
        if res.updated > 0 {
            AppState::note_self_marker(&self_marker, &engine);
        }
        Ok::<_, String>(res)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_files(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
    rel_paths: Option<Vec<String>>,
    output_dir: String,
    flat: bool,
    options: Option<ExportProcessOptions>,
) -> Result<ExportResult, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let out = PathBuf::from(&output_dir);
        let opts = options.unwrap_or_default();
        engine
            .export_files_with_options(
                &project_id,
                &revision_selector,
                rel_paths.as_deref(),
                &out,
                flat,
                &opts,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sync_to_target_project(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    revision_selector: String,
    rel_paths: Option<Vec<String>>,
    status_filter: Option<ReviewStatus>,
    target_root_override: Option<String>,
    options: Option<ExportProcessOptions>,
    dry_run: bool,
) -> Result<SyncResult, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    let res = tokio::task::spawn_blocking(move || {
        let mut engine = AppState::open_dedicated(&migrated, &root)?;
        let opts = options.unwrap_or_default();
        let target_override = target_root_override
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        let result = engine
            .sync_to_target_project(
                &project_id,
                from_selector.as_deref(),
                &revision_selector,
                rel_paths.as_deref(),
                status_filter,
                target_override.as_deref(),
                &opts,
                dry_run,
            )
            .map_err(|e| e.to_string())?;
        if !dry_run {
            AppState::note_self_marker(&self_marker, &engine);
        }
        Ok::<_, String>(result)
    })
    .await
    .map_err(|e| e.to_string())??;
    if !dry_run {
        let _ = app.emit("vault:data-updated", ());
    }
    Ok(res)
}

#[tauri::command]
pub async fn list_annotations(
    state: State<'_, AppState>,
    project_id: String,
    rel_path: String,
) -> Result<Vec<AssetAnnotation>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .list_annotations(&project_id, &rel_path)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn add_annotation(
    state: State<'_, AppState>,
    req: CreateAnnotationRequest,
) -> Result<AssetAnnotation, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine.add_annotation(&req).map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn update_annotation(
    state: State<'_, AppState>,
    id: i64,
    comment: Option<String>,
    resolved: Option<bool>,
) -> Result<(), String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .update_annotation(id, comment.as_deref(), resolved)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_annotation(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine.delete_annotation(id).map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_asset_tags(
    state: State<'_, AppState>,
    project_id: String,
    rel_path: String,
    tags: Vec<String>,
) -> Result<Vec<String>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .set_asset_tags(&project_id, &rel_path, &tags, "human")
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_add_asset_tag(
    state: State<'_, AppState>,
    project_id: String,
    rel_paths: Vec<String>,
    tag: String,
) -> Result<usize, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .batch_add_asset_tag(&project_id, &rel_paths, &tag, "human")
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_project_tags(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Vec<ProjectTagCount>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .list_project_tags(&project_id)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_project_profile(
    state: State<'_, AppState>,
    project_id: String,
    output_path: String,
) -> Result<String, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        let bundle = AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .export_project_profile(&project_id)
                .map_err(|e| e.to_string())
        })?;
        let out = PathBuf::from(&output_path);
        if let Some(parent) = out.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        let json = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
        std::fs::write(&out, json).map_err(|e| e.to_string())?;
        Ok(out.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_project_profile(
    state: State<'_, AppState>,
    project_id: String,
    input_path: String,
) -> Result<Project, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let self_marker = state.last_self_marker.clone();
    tokio::task::spawn_blocking(move || {
        let raw = std::fs::read_to_string(&input_path).map_err(|e| e.to_string())?;
        let bundle: ProjectProfileBundle =
            serde_json::from_str(&raw).map_err(|e| format!("规范包 JSON 格式无效: {}", e))?;
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            let res = engine
                .apply_project_profile(&project_id, &bundle)
                .map_err(|e| e.to_string())?;
            AppState::note_self_marker(&self_marker, engine);
            Ok(res)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_workspace_overview(
    state: State<'_, AppState>,
) -> Result<Vec<ProjectOverviewItem>, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        engine.get_workspace_overview().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn poll_all_projects_now(app: AppHandle) -> Result<crate::watcher::PollAllSummary, String> {
    Ok(crate::watcher::trigger_immediate_poll_all(&app).await)
}

#[tauri::command]
pub async fn test_project_webhook(
    project_name: String,
    webhook: WebhookConfig,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let title = format!("ArtVault 连通性测试 · {}", project_name);
        let lines = vec![
            "• 这是一条来自 ArtVault 桌面端的 Webhook 测试消息。".to_string(),
            "• 若你收到本消息，说明群机器人地址与格式配置正确。".to_string(),
        ];
        artvault_core::webhook::send_webhook_message(&webhook, &title, &lines)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn send_diff_summary_webhook(
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    to_selector: String,
) -> Result<String, String> {
    let root = state.current_root()?;
    let migrated = state.migrated_roots.clone();
    tokio::task::spawn_blocking(move || {
        let engine = AppState::open_dedicated(&migrated, &root)?;
        engine
            .send_diff_summary_webhook(&project_id, from_selector.as_deref(), &to_selector)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn generate_report(
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    to_selector: String,
    format: String,
    output_path: Option<String>,
    only_rejected: Option<bool>,
) -> Result<String, String> {
    let root = state.current_root()?;
    let rejected_flag = only_rejected.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let dest = match output_path {
            Some(p) if !p.trim().is_empty() => PathBuf::from(p),
            _ => {
                let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
                let ext = if format.eq_ignore_ascii_case("md") {
                    "md"
                } else {
                    "html"
                };
                let prefix = if rejected_flag { "rework" } else { "report" };
                root.join("reports")
                    .join(format!("{}_{}.{}", prefix, ts, ext))
            }
        };
        engine
            .generate_report_with_options(
                &project_id,
                from_selector.as_deref(),
                &to_selector,
                &format,
                &dest,
                rejected_flag,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_storage_stats(state: State<'_, AppState>) -> Result<StorageStats, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        engine.storage_stats().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentBatchProgressEvent {
    pub current: usize,
    pub total: usize,
    pub chunk_index: usize,
    pub chunk_total: usize,
    pub rel_path: String,
    pub ok: bool,
    pub record: Option<AgentReviewRecord>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AgentBatchSummary {
    pub total: usize,
    pub completed: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub cancelled: bool,
    pub batch_summaries: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct DirectoryReviewRunResult {
    pub record: Option<DirectoryAgentReviewRecord>,
    pub dir_path: String,
    pub total_in_dir: usize,
    pub reviewed: usize,
    pub skipped: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub cancelled: bool,
    pub errors: Vec<String>,
}

#[tauri::command]
pub async fn get_default_agent_base_prompt() -> Result<String, String> {
    Ok(artvault_core::models::DEFAULT_BASE_REVIEW_PROMPT.to_string())
}

#[tauri::command]
pub async fn detect_agent_tools() -> Result<Vec<AgentToolStatus>, String> {
    tokio::task::spawn_blocking(|| {
        let cfg = load_global_config().unwrap_or_default();
        Ok::<_, String>(core_detect_agents(&cfg.agent_review))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fetch_agent_models(
    tool: AgentToolKind,
    custom_path: Option<String>,
) -> Result<Vec<AgentModelOption>, String> {
    tokio::task::spawn_blocking(move || {
        core_fetch_models(tool, custom_path.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn test_agent_connection(
    tool: AgentToolKind,
    profile: AgentProfileConfig,
    timeout_secs: Option<u64>,
) -> Result<AgentTestResult, String> {
    tokio::task::spawn_blocking(move || {
        Ok::<_, String>(core_test_agent(tool, &profile, timeout_secs.unwrap_or(45)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_agent_review_item(
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    to_selector: String,
    rel_path: String,
    override_tool: Option<AgentToolKind>,
    override_model: Option<String>,
) -> Result<AgentReviewRecord, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let cfg = load_global_config().unwrap_or_default();
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        engine
            .run_agent_review_single(
                &project_id,
                from_selector.as_deref(),
                &to_selector,
                &rel_path,
                &cfg.agent_review,
                override_tool,
                override_model.as_deref(),
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_agent_review_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    to_selector: String,
    rel_paths: Vec<String>,
    override_tool: Option<AgentToolKind>,
    override_model: Option<String>,
    override_config: Option<AgentReviewConfig>,
) -> Result<AgentBatchSummary, String> {
    let root = state.current_root()?;
    let cancel_flag = state.agent_batch_cancel.clone();
    cancel_flag.store(false, Ordering::SeqCst);

    tokio::task::spawn_blocking(move || {
        let base_cfg = override_config.unwrap_or_else(|| load_global_config().unwrap_or_default().agent_review);
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let project = engine.get_project(&project_id).map_err(|e| e.to_string())?;
        let cfg = base_cfg.merged_with_project(&project.config);
        let diff = engine
            .diff(&project.id, from_selector.as_deref(), &to_selector, None)
            .map_err(|e| e.to_string())?;
        let to_entries = engine
            .get_revision_entries(&diff.project_id, &diff.to_revision.id)
            .unwrap_or_default();

        let total = rel_paths.len();
        let chunks =
            artvault_core::agent_review::group_paths_into_chunks(&rel_paths, cfg.batch_chunk_size);
        let chunk_total = chunks.len();

        let mut completed = 0usize;
        let mut succeeded = 0usize;
        let mut failed = 0usize;
        let mut cancelled = false;
        let mut batch_summaries: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();

        for (c_idx, chunk_paths) in chunks.into_iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let chunk_items: Vec<&artvault_core::models::DiffItem> = chunk_paths
                .iter()
                .filter_map(|p| diff.items.iter().find(|i| &i.rel_path == p))
                .collect();
            if chunk_items.is_empty() {
                continue;
            }

            let _ = app.emit(
                "vault:agent-batch-progress",
                AgentBatchProgressEvent {
                    current: completed,
                    total,
                    chunk_index: c_idx + 1,
                    chunk_total,
                    rel_path: if chunk_items.len() > 1 {
                        format!(
                            "整包联合审核第 {}/{} 批（共 {} 项）",
                            c_idx + 1,
                            chunk_total,
                            chunk_items.len()
                        )
                    } else {
                        chunk_items[0].rel_path.clone()
                    },
                    ok: true,
                    record: None,
                    error: None,
                },
            );

            match artvault_core::agent_review::run_agent_review_for_chunk(
                &engine,
                &diff.project_id,
                &diff.project_name,
                &chunk_items,
                &to_entries,
                &cfg,
                override_tool,
                override_model.as_deref(),
            ) {
                Ok((bsum, results)) => {
                    if !bsum.is_empty() {
                        batch_summaries.push(bsum);
                    }
                    for (rel_path, item_res) in results {
                        completed += 1;
                        match item_res {
                            Ok(rec) => {
                                succeeded += 1;
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total,
                                        chunk_index: c_idx + 1,
                                        chunk_total,
                                        rel_path,
                                        ok: true,
                                        record: Some(rec),
                                        error: None,
                                    },
                                );
                            }
                            Err(err_msg) => {
                                failed += 1;
                                if errors.len() < 10 {
                                    errors.push(format!("{}: {}", rel_path, err_msg));
                                }
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total,
                                        chunk_index: c_idx + 1,
                                        chunk_total,
                                        rel_path,
                                        ok: false,
                                        record: None,
                                        error: Some(err_msg),
                                    },
                                );
                            }
                        }
                    }
                }
                Err(chunk_err) => {
                    let err_str = chunk_err.to_string();
                    if errors.len() < 10 {
                        errors.push(err_str.clone());
                    }
                    for item in chunk_items {
                        completed += 1;
                        failed += 1;
                        let _ = app.emit(
                            "vault:agent-batch-progress",
                            AgentBatchProgressEvent {
                                current: completed,
                                total,
                                chunk_index: c_idx + 1,
                                chunk_total,
                                rel_path: item.rel_path.clone(),
                                ok: false,
                                record: None,
                                error: Some(err_str.clone()),
                            },
                        );
                    }
                }
            }
        }

        Ok::<_, String>(AgentBatchSummary {
            total,
            completed,
            succeeded,
            failed,
            cancelled,
            batch_summaries,
            errors,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cancel_agent_batch_review(state: State<'_, AppState>) -> Result<(), String> {
    state.agent_batch_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub async fn list_directory_agent_reviews(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Vec<DirectoryAgentReviewRecord>, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        engine
            .list_latest_directory_agent_reviews(&project_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_directory_agent_review_history(
    state: State<'_, AppState>,
    project_id: String,
    dir_path: String,
    limit: Option<usize>,
) -> Result<Vec<DirectoryAgentReviewRecord>, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        engine
            .list_directory_agent_review_history(&project_id, &dir_path, limit.unwrap_or(10))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_agent_review_directory(
    app: AppHandle,
    state: State<'_, AppState>,
    req: DirectoryReviewRequest,
) -> Result<DirectoryReviewRunResult, String> {
    let root = state.current_root()?;
    let cancel_flag = state.agent_batch_cancel.clone();
    cancel_flag.store(false, Ordering::SeqCst);

    tokio::task::spawn_blocking(move || {
        let base_cfg = load_global_config().unwrap_or_default().agent_review;
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let project = engine
            .get_project(&req.project_id)
            .map_err(|e| e.to_string())?;
        let cfg = base_cfg.merged_with_project(&project.config);
        let all_entries = engine
            .get_revision_entries(&project.id, &req.revision_selector)
            .map_err(|e| e.to_string())?;

        let norm_dir = req
            .dir_path
            .replace('\\', "/")
            .trim_matches('/')
            .to_string();

        let dir_entries: Vec<&RevisionEntry> = all_entries
            .iter()
            .filter(|e| {
                let entry_dir = e
                    .rel_path
                    .rsplit_once('/')
                    .map(|(d, _)| d)
                    .unwrap_or("");
                let in_scope = if norm_dir.is_empty() {
                    req.include_subdirs || entry_dir.is_empty()
                } else if req.include_subdirs {
                    entry_dir == norm_dir
                        || entry_dir.starts_with(&format!("{}/", norm_dir))
                } else {
                    entry_dir == norm_dir
                };
                if !in_scope {
                    return false;
                }
                if req.exclude_noise && artvault_core::agent_review::is_noise_asset_path(&e.rel_path) {
                    return false;
                }
                true
            })
            .collect();

        if dir_entries.is_empty() {
            return Err("该目录下没有可审核的美术资源".to_string());
        }

        let target_entries: Vec<&RevisionEntry> = dir_entries
            .iter()
            .copied()
            .filter(|e| !(req.skip_already_reviewed && e.agent_review.is_some()))
            .collect();

        let total_in_dir = dir_entries.len();
        let skipped = total_in_dir.saturating_sub(target_entries.len());

        if target_entries.is_empty() {
            return Ok(DirectoryReviewRunResult {
                record: None,
                dir_path: norm_dir,
                total_in_dir,
                reviewed: 0,
                skipped,
                succeeded: 0,
                failed: 0,
                cancelled: false,
                errors: Vec::new(),
            });
        }

        let rev_id = target_entries
            .first()
            .map(|e| e.revision_id.clone())
            .or_else(|| project.latest_revision_id.clone())
            .unwrap_or_default();

        let target_paths: Vec<String> = target_entries.iter().map(|e| e.rel_path.clone()).collect();
        let chunks =
            artvault_core::agent_review::group_paths_into_chunks(&target_paths, cfg.batch_chunk_size);
        let chunk_total = chunks.len();
        let total_to_review = target_entries.len();

        let mut completed = 0usize;
        let mut succeeded = 0usize;
        let mut failed = 0usize;
        let mut cancelled = false;
        let mut total_duration_ms = 0u64;
        let mut tool_used = req.override_tool.unwrap_or(cfg.active_tool).as_str().to_string();
        let mut model_used = req
            .override_model
            .clone()
            .unwrap_or_else(|| {
                cfg.profiles
                    .get(&tool_used)
                    .map(|p| p.model.clone())
                    .unwrap_or_default()
            });
        if model_used.trim().is_empty() {
            model_used = "default".to_string();
        }

        let mut summaries: Vec<String> = Vec::new();
        let mut missing_assets: Vec<String> = Vec::new();
        let mut consistency_issues: Vec<String> = Vec::new();
        let mut recommendations: Vec<String> = Vec::new();
        let mut art_feedback_parts: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();

        let mut saw_needs_review = false;
        let mut saw_approve = false;
        let mut max_risk = AgentRiskLevel::Low;

        let push_unique = |vec: &mut Vec<String>, vals: Vec<String>| {
            for v in vals {
                let t = v.trim().to_string();
                if !t.is_empty() && !vec.contains(&t) {
                    vec.push(t);
                }
            }
        };

        for (c_idx, chunk_paths) in chunks.into_iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let chunk_entries: Vec<&RevisionEntry> = chunk_paths
                .iter()
                .filter_map(|p| target_entries.iter().copied().find(|e| &e.rel_path == p))
                .collect();
            if chunk_entries.is_empty() {
                continue;
            }

            let dir_label = if norm_dir.is_empty() { "根目录" } else { norm_dir.as_str() };
            let _ = app.emit(
                "vault:agent-batch-progress",
                AgentBatchProgressEvent {
                    current: completed,
                    total: total_to_review,
                    chunk_index: c_idx + 1,
                    chunk_total,
                    rel_path: format!(
                        "目录 [{}] 联合审核第 {}/{} 批（{} 项）",
                        dir_label,
                        c_idx + 1,
                        chunk_total,
                        chunk_entries.len()
                    ),
                    ok: true,
                    record: None,
                    error: None,
                },
            );

            match artvault_core::agent_review::run_agent_review_for_directory_chunk(
                &engine,
                &project.id,
                &project.name,
                &norm_dir,
                &chunk_entries,
                &dir_entries,
                &all_entries,
                &req.extra_instruction,
                &cfg,
                req.override_tool,
                req.override_model.as_deref(),
            ) {
                Ok(outcome) => {
                    tool_used = outcome.tool_used;
                    model_used = outcome.model_used;
                    total_duration_ms = total_duration_ms.saturating_add(outcome.duration_ms);
                    if !outcome.summary.trim().is_empty() {
                        summaries.push(outcome.summary);
                    }
                    push_unique(&mut missing_assets, outcome.missing_assets);
                    push_unique(&mut consistency_issues, outcome.consistency_issues);
                    push_unique(&mut recommendations, outcome.recommendations);
                    if !outcome.art_feedback.trim().is_empty() {
                        art_feedback_parts.push(outcome.art_feedback.trim().to_string());
                    }
                    if let Some(ov) = outcome.overall_verdict {
                        if ov == AgentVerdict::NeedsReview {
                            saw_needs_review = true;
                        } else if ov == AgentVerdict::Approve {
                            saw_approve = true;
                        }
                    }
                    if let Some(orisk) = outcome.overall_risk {
                        if orisk == AgentRiskLevel::High {
                            max_risk = AgentRiskLevel::High;
                        } else if orisk == AgentRiskLevel::Medium && max_risk == AgentRiskLevel::Low
                        {
                            max_risk = AgentRiskLevel::Medium;
                        }
                    }

                    for (rel_path, item_res) in outcome.item_results {
                        completed += 1;
                        match item_res {
                            Ok(rec) => {
                                succeeded += 1;
                                if rec.verdict == AgentVerdict::NeedsReview {
                                    saw_needs_review = true;
                                } else if rec.verdict == AgentVerdict::Approve {
                                    saw_approve = true;
                                }
                                if rec.risk == AgentRiskLevel::High {
                                    max_risk = AgentRiskLevel::High;
                                } else if rec.risk == AgentRiskLevel::Medium
                                    && max_risk == AgentRiskLevel::Low
                                {
                                    max_risk = AgentRiskLevel::Medium;
                                }
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total: total_to_review,
                                        chunk_index: c_idx + 1,
                                        chunk_total,
                                        rel_path,
                                        ok: true,
                                        record: Some(rec),
                                        error: None,
                                    },
                                );
                            }
                            Err(err_msg) => {
                                failed += 1;
                                if errors.len() < 10 {
                                    errors.push(format!("{}: {}", rel_path, err_msg));
                                }
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total: total_to_review,
                                        chunk_index: c_idx + 1,
                                        chunk_total,
                                        rel_path,
                                        ok: false,
                                        record: None,
                                        error: Some(err_msg),
                                    },
                                );
                            }
                        }
                    }
                }
                Err(chunk_err) => {
                    let err_str = chunk_err.to_string();
                    if errors.len() < 10 {
                        errors.push(err_str.clone());
                    }
                    for entry in chunk_entries {
                        completed += 1;
                        failed += 1;
                        let _ = app.emit(
                            "vault:agent-batch-progress",
                            AgentBatchProgressEvent {
                                current: completed,
                                total: total_to_review,
                                chunk_index: c_idx + 1,
                                chunk_total,
                                rel_path: entry.rel_path.clone(),
                                ok: false,
                                record: None,
                                error: Some(err_str.clone()),
                            },
                        );
                    }
                }
            }
        }

        let overall_verdict = if saw_needs_review
            || !missing_assets.is_empty()
            || !consistency_issues.is_empty()
            || failed > 0
        {
            AgentVerdict::NeedsReview
        } else if saw_approve {
            AgentVerdict::Approve
        } else {
            AgentVerdict::Ignore
        };
        if (!missing_assets.is_empty() || !consistency_issues.is_empty())
            && max_risk == AgentRiskLevel::Low
        {
            max_risk = AgentRiskLevel::Medium;
        }

        let combined_summary = if !summaries.is_empty() {
            summaries.join(" | ")
        } else if succeeded > 0 {
            format!(
                "已完成目录 {} 审核（通过/处理 {} 项，跳过 {} 项）",
                if norm_dir.is_empty() { "/" } else { &norm_dir },
                succeeded,
                skipped
            )
        } else {
            "目录审核未能成功获取有效结果".to_string()
        };

        let art_feedback = art_feedback_parts.join("\n");
        let saved_record = if succeeded > 0 || !summaries.is_empty() {
            Some(
                engine
                    .record_directory_agent_review(
                        &project.id,
                        &rev_id,
                        &norm_dir,
                        req.include_subdirs,
                        &tool_used,
                        &model_used,
                        overall_verdict,
                        max_risk,
                        &combined_summary,
                        &missing_assets,
                        &consistency_issues,
                        &recommendations,
                        &art_feedback,
                        req.extra_instruction.trim(),
                        total_in_dir,
                        succeeded,
                        skipped,
                        failed,
                        total_duration_ms,
                    )
                    .map_err(|e| e.to_string())?,
            )
        } else {
            None
        };

        Ok::<_, String>(DirectoryReviewRunResult {
            record: saved_record,
            dir_path: norm_dir,
            total_in_dir,
            reviewed: completed,
            skipped,
            succeeded,
            failed,
            cancelled,
            errors,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reveal_in_explorer(target_path: String, select_file: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let clean = target_path.replace('/', "\\");
        let norm = normalize_source_path(&clean);
        let display = artvault_core::storage::display_clean_path(&norm);
        let mut cmd = std::process::Command::new("explorer.exe");
        if select_file {
            cmd.arg(format!("/select,{}", display));
        } else {
            cmd.arg(display);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (target_path, select_file);
        Ok(())
    }
}
