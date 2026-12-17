use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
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
    AgentStreamEvent, AgentTestResult, AgentToolKind, AgentToolStatus, AgentVerdict,
    AssetAnnotation, AssetHistoryPoint, AuditLogEntry, CreateAnnotationRequest, DiffResult,
    DirectoryAgentReviewRecord, DirectoryReviewIssue, DirectoryReviewLog, DirectoryReviewMode,
    DirectoryReviewRequest, ExportProcessOptions, ExportResult, GcReport, GlobalConfig,
    GovernanceReport, OcrConfig, OcrImageResult, OcrModelVariant, OcrStatus, PixelDiffSummary,
    Project, ProjectConfig, ProjectOverviewItem,
    ProjectProfileBundle, ProjectTagCount, ReexportDirectoryReviewRequest, ReviewIssueCategory,
    ReviewIssueSeverity, ReviewStateRecord, ReviewStatus, ReviewUpdateRequest, Revision,
    RevisionEntry, ScanPreviewResult, SourceCheckResult, StorageStats, SyncResult,
    VaultVerifyReport, VisualFeatureBackfillResult, WebhookConfig,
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
    include_ignored: Option<bool>,
) -> Result<Vec<RevisionEntry>, String> {
    let root = state.current_root()?;
    let cache = state.engine_cache.clone();
    let migrated = state.migrated_roots.clone();
    let include_ignored = include_ignored.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        AppState::with_cached_engine(&cache, &migrated, &root, |engine| {
            engine
                .get_revision_entries_with_options(&project_id, &revision_selector, include_ignored)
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
    app: AppHandle,
    state: State<'_, AppState>,
    project_id: String,
    from_selector: Option<String>,
    to_selector: String,
    rel_path: String,
    override_tool: Option<AgentToolKind>,
    override_model: Option<String>,
) -> Result<AgentReviewRecord, String> {
    let root = state.current_root()?;
    let cancel_flag = state.agent_batch_cancel.clone();
    cancel_flag.store(false, Ordering::SeqCst);
    tokio::task::spawn_blocking(move || {
        let cfg = load_global_config().unwrap_or_default();
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let emit_stream = |mut ev: AgentStreamEvent| {
            ev.chunk_index = Some(1);
            ev.chunk_total = Some(1);
            let _ = app.emit("vault:agent-stream", ev);
        };
        engine
            .run_agent_review_single_with_stream(
                &project_id,
                from_selector.as_deref(),
                &to_selector,
                &rel_path,
                &cfg.agent_review,
                override_tool,
                override_model.as_deref(),
                Some(&cancel_flag),
                Some(&emit_stream),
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

            let emit_stream = |mut ev: AgentStreamEvent| {
                ev.chunk_index = Some(c_idx + 1);
                ev.chunk_total = Some(chunk_total);
                let _ = app.emit("vault:agent-stream", ev);
            };
            match artvault_core::agent_review::run_agent_review_for_chunk_with_stream(
                &engine,
                &diff.project_id,
                &diff.project_name,
                &chunk_items,
                &to_entries,
                &cfg,
                override_tool,
                override_model.as_deref(),
                Some(&cancel_flag),
                Some(&emit_stream),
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
                    if cancel_flag.load(Ordering::SeqCst) {
                        cancelled = true;
                        break;
                    }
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
pub async fn get_directory_agent_review_log(
    state: State<'_, AppState>,
    review_id: i64,
) -> Result<DirectoryReviewLog, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        engine
            .get_directory_agent_review_log(review_id)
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

        let active_tool = req.override_tool.unwrap_or(cfg.active_tool);
        let collected_refs = artvault_core::agent_review::collect_directory_references(
            &norm_dir,
            &dir_entries,
            &all_entries,
            req.reference_paths.as_deref(),
        );
        let ref_entries = collected_refs.refs;
        let inherited_parent_paths = collected_refs.inherited_parent_paths;
        let ref_path_set: HashSet<&str> =
            ref_entries.iter().map(|e| e.rel_path.as_str()).collect();

        // Separate slice review queue from reference/spec/annotation anchors.
        // If a directory contains ONLY reference sheets (no slices), fall back to reviewing them directly.
        let (slice_candidates, effective_exclude_refs): (Vec<&RevisionEntry>, bool) =
            if req.exclude_references_from_items {
                let non_refs: Vec<&RevisionEntry> = dir_entries
                    .iter()
                    .copied()
                    .filter(|e| !ref_path_set.contains(e.rel_path.as_str()))
                    .collect();
                if non_refs.is_empty() {
                    (dir_entries.clone(), false)
                } else {
                    (non_refs, true)
                }
            } else {
                (dir_entries.clone(), false)
            };

        let target_entries: Vec<&RevisionEntry> = slice_candidates
            .iter()
            .copied()
            .filter(|e| !(req.skip_already_reviewed && e.agent_review.is_some()))
            .collect();

        let total_in_dir = slice_candidates.len();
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

        let total_to_review = target_entries.len();
        let supports_workspace =
            artvault_core::agent_review::tool_supports_workspace_mode(active_tool);
        let use_workspace_mode = match req.review_mode {
            DirectoryReviewMode::Workspace => supports_workspace,
            DirectoryReviewMode::Chunked => false,
            DirectoryReviewMode::Auto => supports_workspace,
        };

        let active_linked_projects: Vec<artvault_core::models::LinkedProjectConfig> =
            if !req.include_linked_projects {
                Vec::new()
            } else if let Some(explicit_paths) = &req.linked_project_paths {
                let wanted: HashSet<String> = explicit_paths
                    .iter()
                    .map(|p| p.trim().replace('/', "\\").to_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect();
                project
                    .config
                    .linked_projects
                    .iter()
                    .filter(|lp| {
                        let norm = lp.path.trim().replace('/', "\\").to_lowercase();
                        !norm.is_empty() && wanted.contains(&norm)
                    })
                    .cloned()
                    .map(|mut lp| {
                        lp.ai_readonly = true;
                        lp
                    })
                    .collect()
            } else {
                project
                    .config
                    .linked_projects
                    .iter()
                    .filter(|lp| lp.ai_readonly && !lp.path.trim().is_empty())
                    .cloned()
                    .collect()
            };

        let effective_standard = req
            .review_standard
            .clone()
            .unwrap_or_else(|| project.config.review_standard.clone());

        let run_wall_start = std::time::Instant::now();
        let _ = app.emit(
            "vault:agent-stream",
            AgentStreamEvent {
                ts_ms: chrono::Utc::now().timestamp_millis(),
                kind: "status".into(),
                text: format!(
                    "正在执行确定性像素体检与宿主/关联工程预扫描（{} 张待审切图）...",
                    target_entries.len()
                ),
                tool_name: None,
                total_tokens: None,
                chunk_index: None,
                chunk_total: None,
            },
        );
        let precheck = artvault_core::review_precheck::run_directory_precheck(
            engine.vault_root(),
            &norm_dir,
            &target_entries,
            &all_entries,
            &effective_standard,
            &project.config.target_project_root,
            &active_linked_projects,
        );
        let pre_p0 = precheck
            .issues
            .iter()
            .filter(|i| i.severity == ReviewIssueSeverity::P0)
            .count();
        let pre_p1 = precheck
            .issues
            .iter()
            .filter(|i| i.severity == ReviewIssueSeverity::P1)
            .count();
        let _ = app.emit(
            "vault:agent-stream",
            AgentStreamEvent {
                ts_ms: chrono::Utc::now().timestamp_millis(),
                kind: "status".into(),
                text: format!(
                    "前置体检完成：程序实测命中 P0 {} 项 · P1 {} 项 · 宿主资产索引 {} 项 · 关联代码线索 {} 条",
                    pre_p0,
                    pre_p1,
                    precheck.external_context.host_summary_lines.len(),
                    precheck.external_context.linked_code_lines.len(),
                ),
                tool_name: None,
                total_tokens: None,
                chunk_index: None,
                chunk_total: None,
            },
        );

        let mut completed = 0usize;
        let mut succeeded = 0usize;
        let mut failed = 0usize;
        let mut cancelled = false;
        let mut tool_used = active_tool.as_str().to_string();
        let mut model_used = req.override_model.clone().unwrap_or_else(|| {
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
        let mut collected_ai_issues: Vec<DirectoryReviewIssue> = Vec::new();
        let mut raw_output_parts: Vec<String> = Vec::new();
        let mut execution_log_parts: Vec<String> = Vec::new();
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

        let dir_label = if norm_dir.is_empty() {
            "根目录"
        } else {
            norm_dir.as_str()
        };

        // Shared outcome collector used by Workspace (single/parallel) and Module-chunked modes
        macro_rules! record_chunk_outcome {
            ($outcome:expr, $c_idx:expr, $chunk_total:expr, $label:expr, $emit_items:expr) => {{
                let outcome = $outcome;
                tool_used = outcome.tool_used;
                model_used = outcome.model_used;
                if !outcome.raw_output.trim().is_empty() {
                    if $chunk_total > 1 {
                        raw_output_parts.push(format!(
                            "===== [{}] 第 {}/{} 模块原始输出 =====\n{}",
                            $label,
                            $c_idx + 1,
                            $chunk_total,
                            outcome.raw_output.trim()
                        ));
                    } else {
                        raw_output_parts.push(outcome.raw_output.trim().to_string());
                    }
                }
                if !outcome.execution_log.trim().is_empty() {
                    if $chunk_total > 1 {
                        execution_log_parts.push(format!(
                            "===== [{}] 第 {}/{} 模块执行日志 =====\n{}",
                            $label,
                            $c_idx + 1,
                            $chunk_total,
                            outcome.execution_log.trim()
                        ));
                    } else {
                        execution_log_parts.push(outcome.execution_log.trim().to_string());
                    }
                }
                if !outcome.summary.trim().is_empty() {
                    if $chunk_total > 1 && !$label.is_empty() {
                        summaries.push(format!("[{}] {}", $label, outcome.summary.trim()));
                    } else {
                        summaries.push(outcome.summary);
                    }
                }
                push_unique(&mut missing_assets, outcome.missing_assets);
                push_unique(&mut consistency_issues, outcome.consistency_issues);
                push_unique(&mut recommendations, outcome.recommendations);
                if !outcome.art_feedback.trim().is_empty() {
                    art_feedback_parts.push(outcome.art_feedback.trim().to_string());
                }
                collected_ai_issues.extend(outcome.issues);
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
                    } else if orisk == AgentRiskLevel::Medium && max_risk == AgentRiskLevel::Low {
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
                            if $emit_items {
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total: total_to_review,
                                        chunk_index: $c_idx + 1,
                                        chunk_total: $chunk_total,
                                        rel_path,
                                        ok: true,
                                        record: Some(rec),
                                        error: None,
                                    },
                                );
                            }
                        }
                        Err(err_msg) => {
                            failed += 1;
                            if errors.len() < 10 {
                                errors.push(format!("{}: {}", rel_path, err_msg));
                            }
                            if $emit_items {
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total: total_to_review,
                                        chunk_index: $c_idx + 1,
                                        chunk_total: $chunk_total,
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
            }};
        }

        if use_workspace_mode {
            let plans = artvault_core::agent_review::plan_workspace_submodules(
                &norm_dir,
                &target_entries,
                &ref_entries,
                &inherited_parent_paths,
                &dir_entries,
            );

            if plans.len() <= 1 {
                let _ = app.emit(
                    "vault:agent-batch-progress",
                    AgentBatchProgressEvent {
                        current: 0,
                        total: total_to_review,
                        chunk_index: 1,
                        chunk_total: 1,
                        rel_path: format!(
                            "工作区自主探索 [{}]（{} 张基准图 · {} 项切图）",
                            dir_label,
                            ref_entries.len(),
                            total_to_review
                        ),
                        ok: true,
                        record: None,
                        error: None,
                    },
                );

                let emit_stream = |mut ev: AgentStreamEvent| {
                    ev.chunk_index = Some(1);
                    ev.chunk_total = Some(1);
                    let _ = app.emit("vault:agent-stream", ev);
                };

                match artvault_core::agent_review::run_agent_review_directory_workspace_with_stream(
                    &engine,
                    &project.id,
                    &project.name,
                    &norm_dir,
                    &target_entries,
                    &ref_entries,
                    &inherited_parent_paths,
                    &dir_entries,
                    &all_entries,
                    &active_linked_projects,
                    &effective_standard,
                    Some(&precheck),
                    effective_exclude_refs,
                    &req.extra_instruction,
                    &cfg,
                    req.override_tool,
                    req.override_model.as_deref(),
                    Some(&cancel_flag),
                    Some(&emit_stream),
                ) {
                    Ok(outcome) => {
                        record_chunk_outcome!(outcome, 0usize, 1usize, dir_label, true);
                    }
                    Err(ws_err) => {
                        if cancel_flag.load(Ordering::SeqCst) {
                            cancelled = true;
                        } else {
                            let err_str = ws_err.to_string();
                            if errors.len() < 10 {
                                errors.push(err_str.clone());
                            }
                            for entry in &target_entries {
                                completed += 1;
                                failed += 1;
                                let _ = app.emit(
                                    "vault:agent-batch-progress",
                                    AgentBatchProgressEvent {
                                        current: completed,
                                        total: total_to_review,
                                        chunk_index: 1,
                                        chunk_total: 1,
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
            } else {
                // Parallel submodule workspace mode: split multi-module directories into isolated
                // concurrent read-only workspaces with incremental per-module DB persistence.
                let plan_total = plans.len();
                let worker_count = effective_standard
                    .parallel_submodule_workers
                    .clamp(1, 4)
                    .min(plan_total);
                let mod_names: Vec<&str> = plans.iter().map(|p| p.label.as_str()).collect();
                let _ = app.emit(
                    "vault:agent-stream",
                    AgentStreamEvent {
                        ts_ms: chrono::Utc::now().timestamp_millis(),
                        kind: "status".into(),
                        text: format!(
                            "已拆分为 {} 个独立子模块工作区（{} 并发，增量落库）：{}",
                            plan_total,
                            worker_count,
                            mod_names.join(" · ")
                        ),
                        tool_name: None,
                        total_tokens: None,
                        chunk_index: Some(1),
                        chunk_total: Some(plan_total),
                    },
                );
                let _ = app.emit(
                    "vault:agent-batch-progress",
                    AgentBatchProgressEvent {
                        current: 0,
                        total: total_to_review,
                        chunk_index: 1,
                        chunk_total: plan_total,
                        rel_path: format!(
                            "并发工作区验收 [{}]（{} 个子模块 · {} 并发 · {} 项切图）",
                            dir_label, plan_total, worker_count, total_to_review
                        ),
                        ok: true,
                        record: None,
                        error: None,
                    },
                );

                let queue: Mutex<VecDeque<usize>> = Mutex::new((0..plan_total).collect());
                let results: Mutex<
                    Vec<(
                        usize,
                        Result<artvault_core::agent_review::DirectoryChunkOutcome, String>,
                    )>,
                > = Mutex::new(Vec::with_capacity(plan_total));
                let live_completed = Mutex::new(0usize);

                std::thread::scope(|scope| {
                    for _ in 0..worker_count {
                        let queue_ref = &queue;
                        let results_ref = &results;
                        let live_completed_ref = &live_completed;
                        let plans_ref = &plans;
                        let root_ref = &root;
                        let project_ref = &project;
                        let all_entries_ref = &all_entries;
                        let linked_ref = &active_linked_projects;
                        let std_ref = &effective_standard;
                        let precheck_ref = &precheck;
                        let req_ref = &req;
                        let cfg_ref = &cfg;
                        let cancel_ref = &cancel_flag;
                        let app_ref = &app;

                        scope.spawn(move || loop {
                            if cancel_ref.load(Ordering::SeqCst) {
                                break;
                            }
                            let next_idx = {
                                let mut q = queue_ref.lock().unwrap_or_else(|e| e.into_inner());
                                q.pop_front()
                            };
                            let Some(p_idx) = next_idx else {
                                break;
                            };
                            let plan = &plans_ref[p_idx];
                            let mod_engine = match VaultEngine::open_fast(root_ref) {
                                Ok(e) => e,
                                Err(e) => {
                                    results_ref
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .push((p_idx, Err(e.to_string())));
                                    continue;
                                }
                            };
                            let mod_precheck = precheck_ref.scoped_to_targets(&plan.target_entries);
                            let mod_label = plan.label.clone();

                            let emit_stream = |mut ev: AgentStreamEvent| {
                                ev.chunk_index = Some(p_idx + 1);
                                ev.chunk_total = Some(plan_total);
                                if ev.kind != "text_delta" {
                                    ev.text = format!("[{}] {}", mod_label, ev.text);
                                }
                                let _ = app_ref.emit("vault:agent-stream", ev);
                            };

                            let run_res = artvault_core::agent_review::run_agent_review_directory_workspace_with_stream(
                                &mod_engine,
                                &project_ref.id,
                                &project_ref.name,
                                &plan.module_dir,
                                &plan.target_entries,
                                &plan.ref_entries,
                                &plan.inherited_parent_paths,
                                &plan.all_module_entries,
                                all_entries_ref,
                                linked_ref,
                                std_ref,
                                Some(&mod_precheck),
                                effective_exclude_refs,
                                &req_ref.extra_instruction,
                                cfg_ref,
                                req_ref.override_tool,
                                req_ref.override_model.as_deref(),
                                Some(cancel_ref),
                                Some(&emit_stream),
                            )
                            .map_err(|e| e.to_string());

                            // Emit incremental per-item progress immediately as each submodule lands in SQLite
                            match &run_res {
                                Ok(outcome) => {
                                    for (rel_path, item_res) in &outcome.item_results {
                                        let cur = {
                                            let mut c = live_completed_ref
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            *c += 1;
                                            *c
                                        };
                                        match item_res {
                                            Ok(rec) => {
                                                let _ = app_ref.emit(
                                                    "vault:agent-batch-progress",
                                                    AgentBatchProgressEvent {
                                                        current: cur,
                                                        total: total_to_review,
                                                        chunk_index: p_idx + 1,
                                                        chunk_total: plan_total,
                                                        rel_path: rel_path.clone(),
                                                        ok: true,
                                                        record: Some(rec.clone()),
                                                        error: None,
                                                    },
                                                );
                                            }
                                            Err(err_msg) => {
                                                let _ = app_ref.emit(
                                                    "vault:agent-batch-progress",
                                                    AgentBatchProgressEvent {
                                                        current: cur,
                                                        total: total_to_review,
                                                        chunk_index: p_idx + 1,
                                                        chunk_total: plan_total,
                                                        rel_path: rel_path.clone(),
                                                        ok: false,
                                                        record: None,
                                                        error: Some(err_msg.clone()),
                                                    },
                                                );
                                            }
                                        }
                                    }
                                    let _ = app_ref.emit(
                                        "vault:agent-stream",
                                        AgentStreamEvent {
                                            ts_ms: chrono::Utc::now().timestamp_millis(),
                                            kind: "status".into(),
                                            text: format!(
                                                "[{}] 模块验收完成并已落库（{} 项切图 · {} 条结构化问题）",
                                                plan.label,
                                                outcome.item_results.len(),
                                                outcome.issues.len()
                                            ),
                                            tool_name: None,
                                            total_tokens: None,
                                            chunk_index: Some(p_idx + 1),
                                            chunk_total: Some(plan_total),
                                        },
                                    );
                                }
                                Err(err_str) => {
                                    if !cancel_ref.load(Ordering::SeqCst) {
                                        for entry in &plan.target_entries {
                                            let cur = {
                                                let mut c = live_completed_ref
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                *c += 1;
                                                *c
                                            };
                                            let _ = app_ref.emit(
                                                "vault:agent-batch-progress",
                                                AgentBatchProgressEvent {
                                                    current: cur,
                                                    total: total_to_review,
                                                    chunk_index: p_idx + 1,
                                                    chunk_total: plan_total,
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

                            results_ref
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .push((p_idx, run_res));
                        });
                    }
                });

                if cancel_flag.load(Ordering::SeqCst) {
                    cancelled = true;
                }
                let mut gathered = results.into_inner().unwrap_or_default();
                gathered.sort_by_key(|(idx, _)| *idx);
                for (p_idx, mod_res) in gathered {
                    let plan = &plans[p_idx];
                    match mod_res {
                        Ok(outcome) => {
                            record_chunk_outcome!(outcome, p_idx, plan_total, plan.label.as_str(), false);
                        }
                        Err(err_str) => {
                            if !cancel_flag.load(Ordering::SeqCst) {
                                if errors.len() < 10 {
                                    errors.push(format!("[{}] {}", plan.label, err_str));
                                }
                                completed += plan.target_entries.len();
                                failed += plan.target_entries.len();
                            }
                        }
                    }
                }
            }
        } else {
            if req.review_mode == DirectoryReviewMode::Workspace && !supports_workspace {
                let _ = app.emit(
                    "vault:agent-stream",
                    AgentStreamEvent {
                        ts_ms: chrono::Utc::now().timestamp_millis(),
                        kind: "warning".into(),
                        text: format!(
                            "{} 不支持工作区自主探索模式，已自动切换为「按模块分批（每批带齐基准图）」",
                            active_tool.display_name()
                        ),
                        tool_name: None,
                        total_tokens: None,
                        chunk_index: None,
                        chunk_total: None,
                    },
                );
            }

            let target_paths: Vec<String> =
                target_entries.iter().map(|e| e.rel_path.clone()).collect();
            let chunks = artvault_core::agent_review::group_paths_by_module_chunks(
                &target_paths,
                cfg.batch_chunk_size,
            );
            let chunk_total = chunks.len();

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

                // Match ONLY this module's own + matched ancestor reference sheets
                let sub_dir = chunk_entries[0]
                    .rel_path
                    .rsplit_once('/')
                    .map(|(d, _)| d)
                    .unwrap_or("");
                let mut module_refs = artvault_core::agent_review::match_references_for_subfolder(
                    sub_dir,
                    &ref_entries,
                );
                if module_refs.is_empty() && ref_entries.len() <= 8 {
                    module_refs = ref_entries.clone();
                }

                let mut prev_ctx = String::new();
                if !summaries.is_empty() {
                    prev_ctx.push_str(&format!(
                        "- 前序批次总评：{}\n",
                        summaries
                            .iter()
                            .rev()
                            .take(3)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("；")
                    ));
                }
                if !missing_assets.is_empty() {
                    prev_ctx.push_str(&format!(
                        "- 已记录漏切：{} 项（{}）\n",
                        missing_assets.len(),
                        missing_assets
                            .iter()
                            .take(6)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("、")
                    ));
                }

                let chunk_label = if sub_dir.is_empty() { dir_label } else { sub_dir };
                let _ = app.emit(
                    "vault:agent-batch-progress",
                    AgentBatchProgressEvent {
                        current: completed,
                        total: total_to_review,
                        chunk_index: c_idx + 1,
                        chunk_total,
                        rel_path: format!(
                            "模块 [{}] 第 {}/{} 批（{} 张基准图 · {} 项切图）",
                            chunk_label,
                            c_idx + 1,
                            chunk_total,
                            module_refs.len(),
                            chunk_entries.len()
                        ),
                        ok: true,
                        record: None,
                        error: None,
                    },
                );

                let emit_stream = |mut ev: AgentStreamEvent| {
                    ev.chunk_index = Some(c_idx + 1);
                    ev.chunk_total = Some(chunk_total);
                    let _ = app.emit("vault:agent-stream", ev);
                };
                let chunk_precheck = precheck.scoped_to_targets(&chunk_entries);
                match artvault_core::agent_review::run_agent_review_for_directory_chunk_with_refs_and_stream(
                    &engine,
                    &project.id,
                    &project.name,
                    &norm_dir,
                    &chunk_entries,
                    &module_refs,
                    &dir_entries,
                    &all_entries,
                    &active_linked_projects,
                    &effective_standard,
                    Some(&chunk_precheck),
                    &prev_ctx,
                    &req.extra_instruction,
                    &cfg,
                    req.override_tool,
                    req.override_model.as_deref(),
                    Some(&cancel_flag),
                    Some(&emit_stream),
                ) {
                    Ok(outcome) => {
                        record_chunk_outcome!(outcome, c_idx, chunk_total, chunk_label, true);
                    }
                    Err(chunk_err) => {
                        if cancel_flag.load(Ordering::SeqCst) {
                            cancelled = true;
                            break;
                        }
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
        }

        // Synthesize fallback structured issues if AI returned legacy lists without `issues`
        if collected_ai_issues.is_empty() {
            for m in &missing_assets {
                collected_ai_issues.push(DirectoryReviewIssue {
                    severity: ReviewIssueSeverity::P0,
                    category: ReviewIssueCategory::MissingSlice,
                    module_path: norm_dir.clone(),
                    title: m.chars().take(48).collect(),
                    detail: m.clone(),
                    fix_action: "请对照效果图/标注图补齐该切图。".into(),
                    source: "ai".into(),
                    included: true,
                    ..Default::default()
                });
            }
            for c in &consistency_issues {
                collected_ai_issues.push(DirectoryReviewIssue {
                    severity: ReviewIssueSeverity::P1,
                    category: ReviewIssueCategory::Other,
                    module_path: norm_dir.clone(),
                    title: c.chars().take(48).collect(),
                    detail: c.clone(),
                    fix_action: "请确认并按规范调整。".into(),
                    source: "ai".into(),
                    included: true,
                    ..Default::default()
                });
            }
        }

        let mut final_issues = artvault_core::review_precheck::merge_and_normalize_issues(
            precheck.issues,
            collected_ai_issues,
            &effective_standard,
        );

        let p0_count = final_issues
            .iter()
            .filter(|i| i.included && i.severity == ReviewIssueSeverity::P0)
            .count();
        let p1_count = final_issues
            .iter()
            .filter(|i| i.included && i.severity == ReviewIssueSeverity::P1)
            .count();

        let overall_verdict = if p0_count > 0
            || p1_count > 0
            || saw_needs_review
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
        if p0_count > 0 {
            max_risk = AgentRiskLevel::High;
        } else if (p1_count > 0 || !missing_assets.is_empty() || !consistency_issues.is_empty())
            && max_risk == AgentRiskLevel::Low
        {
            max_risk = AgentRiskLevel::Medium;
        }

        let combined_summary = if !summaries.is_empty() {
            summaries.join(" | ")
        } else if succeeded > 0 {
            format!(
                "已完成目录 {} 审核（通过/处理 {} 项，跳过 {} 项，P0 {} / P1 {}）",
                if norm_dir.is_empty() { "/" } else { &norm_dir },
                succeeded,
                skipped,
                p0_count,
                p1_count
            )
        } else {
            "目录审核未能成功获取有效结果".to_string()
        };

        let art_feedback = if !final_issues.is_empty() {
            artvault_core::review_export::build_artist_feedback_from_issues(&norm_dir, &final_issues)
        } else {
            art_feedback_parts.join("\n")
        };

        let total_duration_ms = run_wall_start.elapsed().as_millis() as u64;
        let combined_raw_output = raw_output_parts.join("\n\n");
        let combined_exec_log = execution_log_parts.join("\n\n");

        // Auto-export standardized review directory (`report.html`, `report.md`, `report.json`, `annotated/`)
        let mut export_dir = String::new();
        let has_valid_result = succeeded > 0 || !summaries.is_empty() || !final_issues.is_empty();
        if has_valid_result && effective_standard.auto_export_bundle {
            match artvault_core::review_export::export_directory_review_bundle(
                engine.vault_root(),
                &project.id,
                &project.name,
                &rev_id,
                &norm_dir,
                &tool_used,
                &model_used,
                &combined_summary,
                &all_entries,
                &final_issues,
                Some(&precheck.metrics),
                &effective_standard,
                None,
            ) {
                Ok((bundle_res, updated_issues)) => {
                    final_issues = updated_issues;
                    export_dir = bundle_res.export_dir.clone();
                    let _ = app.emit(
                        "vault:agent-stream",
                        AgentStreamEvent {
                            ts_ms: chrono::Utc::now().timestamp_millis(),
                            kind: "status".into(),
                            text: format!(
                                "已自动生成标准化审核目录：{}（P0 {} / P1 {} · {} 张标注切图 · {} 张基准标注图）",
                                bundle_res.export_dir,
                                bundle_res.p0_count,
                                bundle_res.p1_count,
                                bundle_res.annotated_slice_count,
                                bundle_res.annotated_ref_count,
                            ),
                            tool_name: None,
                            total_tokens: None,
                            chunk_index: None,
                            chunk_total: None,
                        },
                    );
                }
                Err(exp_err) => {
                    let _ = app.emit(
                        "vault:agent-stream",
                        AgentStreamEvent {
                            ts_ms: chrono::Utc::now().timestamp_millis(),
                            kind: "warning".into(),
                            text: format!("自动导出审核目录失败（审核记录仍已保存）：{}", exp_err),
                            tool_name: None,
                            total_tokens: None,
                            chunk_index: None,
                            chunk_total: None,
                        },
                    );
                }
            }
        }

        let saved_record = if has_valid_result {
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
                        &combined_raw_output,
                        &combined_exec_log,
                        &final_issues,
                        &export_dir,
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
pub async fn reexport_directory_review(
    state: State<'_, AppState>,
    req: ReexportDirectoryReviewRequest,
) -> Result<DirectoryAgentReviewRecord, String> {
    let root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open(&root).map_err(|e| e.to_string())?;
        let rec = engine
            .get_directory_agent_review(req.review_id)
            .map_err(|e| e.to_string())?;
        let project = engine
            .get_project(&rec.project_id)
            .map_err(|e| e.to_string())?;
        let all_entries = engine
            .get_revision_entries(&project.id, &rec.revision_id)
            .or_else(|_| engine.get_revision_entries(&project.id, "latest"))
            .map_err(|e| e.to_string())?;

        let override_buf = req
            .output_dir_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                let prev = rec.export_dir.trim();
                if prev.is_empty() {
                    None
                } else {
                    Some(PathBuf::from(prev))
                }
            });

        let (bundle_res, updated_issues) = artvault_core::review_export::export_directory_review_bundle(
            engine.vault_root(),
            &project.id,
            &project.name,
            &rec.revision_id,
            &rec.dir_path,
            &rec.tool,
            &rec.model,
            &rec.summary,
            &all_entries,
            &req.issues,
            None,
            &project.config.review_standard,
            override_buf.as_deref(),
        )
        .map_err(|e| e.to_string())?;

        let art_feedback = artvault_core::review_export::build_artist_feedback_from_issues(
            &rec.dir_path,
            &updated_issues,
        );

        engine
            .update_directory_agent_review_export(
                rec.id,
                &updated_issues,
                &bundle_res.export_dir,
                &art_feedback,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_path_default(target_path: String) -> Result<(), String> {
    let trimmed = target_path.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".to_string());
    }
    if !Path::new(trimmed).exists() {
        return Err(format!("目标文件或目录不存在: {}", trimmed));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let clean = trimmed.replace('/', "\\");
        let norm = normalize_source_path(&clean);
        let display = artvault_core::storage::display_clean_path(&norm);
        let mut cmd = std::process::Command::new("cmd.exe");
        cmd.args(["/C", "start", "", &display]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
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

#[tauri::command]
pub async fn get_ocr_status(
    state: State<'_, AppState>,
    variant: Option<OcrModelVariant>,
    models_dir: Option<String>,
) -> Result<OcrStatus, String> {
    let vault_root = state.current_root().ok();
    tokio::task::spawn_blocking(move || {
        let mut cfg = load_global_config()
            .map(|g| g.agent_review.ocr)
            .unwrap_or_default();
        if let Some(v) = variant {
            cfg.variant = v;
        }
        if let Some(d) = models_dir {
            cfg.models_dir = d;
        }
        let cached = vault_root
            .as_deref()
            .and_then(|r| VaultEngine::open_fast(r).ok())
            .and_then(|e| e.count_ocr_cache().ok())
            .unwrap_or(0);
        artvault_core::ocr::inspect_ocr_status(&cfg, cached).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn download_ocr_models(
    state: State<'_, AppState>,
    variant: Option<OcrModelVariant>,
    models_dir: Option<String>,
    force: Option<bool>,
) -> Result<OcrStatus, String> {
    let vault_root = state.current_root().ok();
    tokio::task::spawn_blocking(move || {
        let mut cfg = load_global_config()
            .map(|g| g.agent_review.ocr)
            .unwrap_or_default();
        if let Some(v) = variant {
            cfg.variant = v;
        }
        if let Some(d) = models_dir {
            cfg.models_dir = d;
        }
        let cached = vault_root
            .as_deref()
            .and_then(|r| VaultEngine::open_fast(r).ok())
            .and_then(|e| e.count_ocr_cache().ok())
            .unwrap_or(0);
        artvault_core::ocr::download_ocr_models(&cfg, force.unwrap_or(false), cached)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_ocr_on_file(
    file_path: String,
    override_config: Option<OcrConfig>,
) -> Result<OcrImageResult, String> {
    tokio::task::spawn_blocking(move || {
        let cfg = override_config.unwrap_or_else(|| {
            load_global_config()
                .map(|g| g.agent_review.ocr)
                .unwrap_or_default()
        });
        artvault_core::ocr::run_ocr_on_file(Path::new(&file_path), &cfg).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_ocr_on_asset(
    state: State<'_, AppState>,
    project_id: String,
    revision_selector: String,
    rel_path: String,
    force: Option<bool>,
) -> Result<OcrImageResult, String> {
    let vault_root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open_fast(&vault_root).map_err(|e| e.to_string())?;
        let cfg = load_global_config()
            .map(|g| g.agent_review.ocr)
            .unwrap_or_default();
        engine
            .ocr_asset(
                &project_id,
                &revision_selector,
                &rel_path,
                &cfg,
                force.unwrap_or(false),
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clear_ocr_cache(state: State<'_, AppState>) -> Result<usize, String> {
    let vault_root = state.current_root()?;
    tokio::task::spawn_blocking(move || {
        let engine = VaultEngine::open_fast(&vault_root).map_err(|e| e.to_string())?;
        engine.clear_ocr_cache().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
