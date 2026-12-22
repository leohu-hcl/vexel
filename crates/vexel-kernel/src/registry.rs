use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zip::ZipArchive;

use crate::error::{KernelError, KernelResult};
use crate::gatekeeper::CapabilityGatekeeper;
use crate::plugin::{
    Capability, ManifestL10nMap, PluginLocalesSpec, PluginManifest, PluginTier,
    CURRENT_PLUGIN_API_VERSION,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub manifest: PluginManifest,
    pub enabled: bool,
    pub approved_capabilities: Vec<Capability>,
    pub install_dir: Option<String>,
    pub installed_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPluginState {
    enabled: bool,
    approved_capabilities: Vec<Capability>,
    installed_ms: i64,
    #[serde(default)]
    dev_dir: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedRegistryFile {
    plugins: HashMap<String, PersistedPluginState>,
}

pub fn validate_plugin_id(id: &str) -> KernelResult<()> {
    let valid = !id.is_empty()
        && id.len() <= 96
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_'))
        && !id.starts_with('.')
        && !id.ends_with('.')
        && !id.contains("..");
    if !valid {
        return Err(KernelError::InvalidArgument(format!(
            "invalid plugin id '{id}'"
        )));
    }
    Ok(())
}

pub fn sanitize_rel_subpath(rel: &str) -> KernelResult<PathBuf> {
    let normalized = rel.replace('\\', "/");
    let p = Path::new(&normalized);
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(KernelError::InvalidArgument(format!(
                    "unsafe relative path '{rel}'"
                )));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(KernelError::InvalidArgument("empty relative path".into()));
    }
    Ok(out)
}

fn flatten_manifest_l10n_value(
    prefix: &str,
    val: &Value,
    out: &mut BTreeMap<String, String>,
) {
    match val {
        Value::String(s) if !prefix.is_empty() => {
            out.insert(prefix.to_string(), s.clone());
        }
        Value::Object(map) => {
            for (k, v) in map {
                let next = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                flatten_manifest_l10n_value(&next, v, out);
            }
        }
        _ => {}
    }
}

/// Extracts localized manifest metadata from a plugin locale JSON file's `"$manifest"` object.
pub fn extract_manifest_l10n_from_json(raw: &str) -> Option<BTreeMap<String, String>> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let manifest_obj = val.get("$manifest")?;
    let mut out = BTreeMap::new();
    flatten_manifest_l10n_value("", manifest_obj, &mut out);
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn merge_manifest_l10n(target: &mut ManifestL10nMap, extracted: ManifestL10nMap) {
    for (locale, entries) in extracted {
        let bucket = target.entry(locale).or_default();
        for (k, v) in entries {
            bucket.entry(k).or_insert(v);
        }
    }
}

fn extract_manifest_l10n_from_dir(root: &Path, spec: &PluginLocalesSpec) -> ManifestL10nMap {
    let mut map = ManifestL10nMap::new();
    let Ok(safe_dir) = sanitize_rel_subpath(&spec.dir) else {
        return map;
    };
    let locales_dir = root.join(safe_dir);
    let mut candidates: Vec<String> = spec.supported.clone();
    if !spec.default.is_empty() && !candidates.iter().any(|l| l == &spec.default) {
        candidates.push(spec.default.clone());
    }
    for locale in candidates {
        let Ok(safe_file) = sanitize_rel_subpath(&format!("{locale}.json")) else {
            continue;
        };
        let path = locales_dir.join(safe_file);
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Some(entries) = extract_manifest_l10n_from_json(&raw) {
                map.insert(locale, entries);
            }
        }
    }
    map
}

fn extract_manifest_l10n_from_vpkg(
    archive: &mut ZipArchive<fs::File>,
    spec: &PluginLocalesSpec,
) -> ManifestL10nMap {
    let mut map = ManifestL10nMap::new();
    let Ok(safe_dir) = sanitize_rel_subpath(&spec.dir) else {
        return map;
    };
    let dir_norm = safe_dir.to_string_lossy().replace('\\', "/");
    let mut candidates: Vec<String> = spec.supported.clone();
    if !spec.default.is_empty() && !candidates.iter().any(|l| l == &spec.default) {
        candidates.push(spec.default.clone());
    }
    for locale in candidates {
        if sanitize_rel_subpath(&format!("{locale}.json")).is_err() {
            continue;
        }
        let entry_name = format!("{dir_norm}/{locale}.json");
        if let Ok(mut entry) = archive.by_name(&entry_name) {
            let mut raw = String::new();
            if entry.read_to_string(&mut raw).is_ok() {
                if let Some(entries) = extract_manifest_l10n_from_json(&raw) {
                    map.insert(locale, entries);
                }
            }
        }
    }
    map
}

pub struct PluginRegistry {
    data_dir: PathBuf,
    plugins_dir: PathBuf,
    state_file: PathBuf,
    gatekeeper: Arc<CapabilityGatekeeper>,
    records: RwLock<HashMap<String, InstalledPluginRecord>>,
    persisted: RwLock<PersistedRegistryFile>,
}

impl PluginRegistry {
    pub fn open(
        data_dir: impl AsRef<Path>,
        gatekeeper: Arc<CapabilityGatekeeper>,
    ) -> KernelResult<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let plugins_dir = data_dir.join("plugins");
        let state_file = data_dir.join("plugins-state.json");
        fs::create_dir_all(&plugins_dir)?;

        let persisted: PersistedRegistryFile = if state_file.exists() {
            let raw = fs::read_to_string(&state_file)?;
            serde_json::from_str(&raw).unwrap_or_default()
        } else {
            PersistedRegistryFile::default()
        };

        let reg = Self {
            data_dir,
            plugins_dir,
            state_file,
            gatekeeper,
            records: RwLock::new(HashMap::new()),
            persisted: RwLock::new(persisted),
        };
        reg.scan_external_plugins()?;
        Ok(reg)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn plugins_dir(&self) -> &Path {
        &self.plugins_dir
    }

    pub fn gatekeeper(&self) -> &Arc<CapabilityGatekeeper> {
        &self.gatekeeper
    }

    pub fn register_builtin(&self, mut manifest: PluginManifest) -> KernelResult<InstalledPluginRecord> {
        validate_plugin_id(&manifest.id)?;
        manifest.tier = PluginTier::BuiltIn;

        let saved = self
            .persisted
            .read()
            .map_err(|_| KernelError::Internal("persisted lock poisoned".into()))?
            .plugins
            .get(&manifest.id)
            .cloned();

        let enabled = saved.as_ref().map(|s| s.enabled).unwrap_or(true);
        let approved = manifest.capabilities.clone();
        let installed_ms = saved
            .as_ref()
            .map(|s| s.installed_ms)
            .unwrap_or_else(|| Utc::now().timestamp_millis());

        self.gatekeeper
            .register_plugin(&manifest, enabled, &approved)?;

        let record = InstalledPluginRecord {
            manifest: manifest.clone(),
            enabled,
            approved_capabilities: approved,
            install_dir: None,
            installed_ms,
        };

        self.records
            .write()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?
            .insert(manifest.id, record.clone());
        Ok(record)
    }

    fn scan_external_plugins(&self) -> KernelResult<()> {
        if !self.plugins_dir.exists() {
            return Ok(());
        }
        for entry in fs::read_dir(&self.plugins_dir)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let manifest_path = path.join("manifest.json");
            if !manifest_path.exists() {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&manifest_path) else {
                continue;
            };
            let Ok(mut manifest) = serde_json::from_str::<PluginManifest>(&raw) else {
                continue;
            };
            if validate_plugin_id(&manifest.id).is_err()
                || manifest.api_version != CURRENT_PLUGIN_API_VERSION
            {
                continue;
            }
            if let Some(spec) = &manifest.locales {
                let extracted = extract_manifest_l10n_from_dir(&path, spec);
                merge_manifest_l10n(&mut manifest.manifest_l10n, extracted);
            }

            let saved = self
                .persisted
                .read()
                .map_err(|_| KernelError::Internal("persisted lock poisoned".into()))?
                .plugins
                .get(&manifest.id)
                .cloned();

            let enabled = saved.as_ref().map(|s| s.enabled).unwrap_or(false);
            let approved = saved
                .as_ref()
                .map(|s| s.approved_capabilities.clone())
                .unwrap_or_default();
            let installed_ms = saved
                .as_ref()
                .map(|s| s.installed_ms)
                .unwrap_or_else(|| Utc::now().timestamp_millis());

            let _ = self
                .gatekeeper
                .register_plugin(&manifest, enabled, &approved);

            let record = InstalledPluginRecord {
                manifest: manifest.clone(),
                enabled,
                approved_capabilities: approved,
                install_dir: Some(path.to_string_lossy().to_string()),
                installed_ms,
            };
            self.records
                .write()
                .map_err(|_| KernelError::Internal("records lock poisoned".into()))?
                .insert(manifest.id, record);
        }

        // Also restore any persisted local dev-directory plugins
        let dev_entries: Vec<(String, PersistedPluginState)> = self
            .persisted
            .read()
            .map_err(|_| KernelError::Internal("persisted lock poisoned".into()))?
            .plugins
            .iter()
            .filter(|(_, s)| s.dev_dir.is_some())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (_id, saved) in dev_entries {
            let Some(dev_path) = saved.dev_dir.as_deref() else {
                continue;
            };
            let dir = PathBuf::from(dev_path);
            let Ok(manifest) = Self::inspect_dev_dir(&dir) else {
                continue;
            };
            let _ = self.gatekeeper.register_plugin(
                &manifest,
                saved.enabled,
                &saved.approved_capabilities,
            );
            let record = InstalledPluginRecord {
                manifest: manifest.clone(),
                enabled: saved.enabled,
                approved_capabilities: saved.approved_capabilities,
                install_dir: Some(dir.to_string_lossy().to_string()),
                installed_ms: saved.installed_ms,
            };
            self.records
                .write()
                .map_err(|_| KernelError::Internal("records lock poisoned".into()))?
                .insert(manifest.id, record);
        }
        Ok(())
    }

    pub fn get_plugin(&self, plugin_id: &str) -> KernelResult<InstalledPluginRecord> {
        let map = self
            .records
            .read()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?;
        map.get(plugin_id)
            .cloned()
            .ok_or_else(|| KernelError::PluginInactive(plugin_id.to_string()))
    }

    /// Inspects an unpacked local plugin directory containing `manifest.json` for dev hot-reload.
    pub fn inspect_dev_dir(dir_path: impl AsRef<Path>) -> KernelResult<PluginManifest> {
        let dir = dir_path.as_ref();
        let manifest_path = dir.join("manifest.json");
        let raw = fs::read_to_string(&manifest_path).map_err(|_| {
            KernelError::InvalidArgument(format!(
                "目录缺少 manifest.json: {}",
                manifest_path.display()
            ))
        })?;
        let mut manifest: PluginManifest = serde_json::from_str(&raw)
            .map_err(|e| KernelError::InvalidArgument(format!("invalid manifest.json: {e}")))?;
        validate_plugin_id(&manifest.id)?;
        if manifest.tier == PluginTier::BuiltIn {
            return Err(KernelError::InvalidArgument(
                "dev plugin directory cannot declare tier='built_in'".into(),
            ));
        }
        if manifest.api_version != CURRENT_PLUGIN_API_VERSION {
            return Err(KernelError::IncompatibleApiVersion {
                found: manifest.api_version,
                expected: CURRENT_PLUGIN_API_VERSION.to_string(),
            });
        }
        if let Some(fe) = &manifest.frontend {
            sanitize_rel_subpath(&fe.entry)?;
            if let Some(style) = &fe.style {
                sanitize_rel_subpath(style)?;
            }
        }
        if let Some(spec) = &manifest.locales {
            sanitize_rel_subpath(&spec.dir)?;
            let extracted = extract_manifest_l10n_from_dir(dir, spec);
            merge_manifest_l10n(&mut manifest.manifest_l10n, extracted);
        }
        Ok(manifest)
    }

    /// Links a local plugin directory directly into the registry for rapid hot-reload development.
    pub fn install_dev_dir(
        &self,
        dir_path: impl AsRef<Path>,
        approved_capabilities: Vec<Capability>,
    ) -> KernelResult<InstalledPluginRecord> {
        let canon = fs::canonicalize(dir_path.as_ref())?;
        let manifest = Self::inspect_dev_dir(&canon)?;
        self.gatekeeper
            .register_plugin(&manifest, true, &approved_capabilities)?;
        let record = InstalledPluginRecord {
            manifest: manifest.clone(),
            enabled: true,
            approved_capabilities,
            install_dir: Some(canon.to_string_lossy().to_string()),
            installed_ms: Utc::now().timestamp_millis(),
        };
        self.records
            .write()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?
            .insert(manifest.id, record.clone());
        self.save_plugin_state(&record)?;
        Ok(record)
    }

    pub fn list_plugins(&self) -> KernelResult<Vec<InstalledPluginRecord>> {
        let map = self
            .records
            .read()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?;
        let mut list: Vec<InstalledPluginRecord> = map.values().cloned().collect();
        list.sort_by(|a, b| {
            let ta = matches!(a.manifest.tier, PluginTier::BuiltIn);
            let tb = matches!(b.manifest.tier, PluginTier::BuiltIn);
            tb.cmp(&ta).then_with(|| a.manifest.id.cmp(&b.manifest.id))
        });
        Ok(list)
    }

    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> KernelResult<InstalledPluginRecord> {
        self.gatekeeper.set_enabled(plugin_id, enabled)?;

        let updated = {
            let mut records = self
                .records
                .write()
                .map_err(|_| KernelError::Internal("records lock poisoned".into()))?;
            let rec = records
                .get_mut(plugin_id)
                .ok_or_else(|| KernelError::PluginInactive(plugin_id.to_string()))?;
            rec.enabled = enabled;
            rec.clone()
        };

        self.save_plugin_state(&updated)?;
        Ok(updated)
    }

    /// Inspect a `.vpkg` ZIP archive without extracting or executing any code.
    pub fn inspect_vpkg(vpkg_path: impl AsRef<Path>) -> KernelResult<PluginManifest> {
        let file = fs::File::open(vpkg_path.as_ref())?;
        let mut archive = ZipArchive::new(file)
            .map_err(|e| KernelError::InvalidArgument(format!("invalid .vpkg archive: {e}")))?;

        let mut manifest_raw = String::new();
        {
            let mut entry = archive.by_name("manifest.json").map_err(|_| {
                KernelError::InvalidArgument("missing manifest.json at .vpkg root".into())
            })?;
            entry.read_to_string(&mut manifest_raw)?;
        }

        let mut manifest: PluginManifest = serde_json::from_str(&manifest_raw)
            .map_err(|e| KernelError::InvalidArgument(format!("invalid manifest.json: {e}")))?;

        validate_plugin_id(&manifest.id)?;
        if manifest.api_version != CURRENT_PLUGIN_API_VERSION {
            return Err(KernelError::IncompatibleApiVersion {
                found: manifest.api_version,
                expected: CURRENT_PLUGIN_API_VERSION.to_string(),
            });
        }
        if let Some(fe) = &manifest.frontend {
            sanitize_rel_subpath(&fe.entry)?;
            if let Some(style) = &fe.style {
                sanitize_rel_subpath(style)?;
            }
        }
        if let Some(spec) = &manifest.locales {
            sanitize_rel_subpath(&spec.dir)?;
            let extracted = extract_manifest_l10n_from_vpkg(&mut archive, spec);
            merge_manifest_l10n(&mut manifest.manifest_l10n, extracted);
        }
        Ok(manifest)
    }

    /// Safely extract a `.vpkg` archive (with zip-slip rejection) and register approved capabilities.
    pub fn install_vpkg(
        &self,
        vpkg_path: impl AsRef<Path>,
        approved_capabilities: Vec<Capability>,
    ) -> KernelResult<InstalledPluginRecord> {
        let manifest = Self::inspect_vpkg(vpkg_path.as_ref())?;
        if manifest.tier == PluginTier::BuiltIn {
            return Err(KernelError::InvalidArgument(
                "external .vpkg cannot declare tier='built_in'".into(),
            ));
        }

        let file = fs::File::open(vpkg_path.as_ref())?;
        let mut archive = ZipArchive::new(file)
            .map_err(|e| KernelError::InvalidArgument(format!("invalid .vpkg archive: {e}")))?;

        // First pass: validate EVERY entry path before writing anything (anti zip-slip)
        // and reject reserved runtime directories (`.data`, `.cache`).
        for i in 0..archive.len() {
            let entry = archive
                .by_index(i)
                .map_err(|e| KernelError::InvalidArgument(format!("corrupt zip entry: {e}")))?;
            let raw_name = entry.name().trim_end_matches('/');
            if !raw_name.is_empty() {
                let rel = sanitize_rel_subpath(raw_name)?;
                if let Some(first) = rel.components().next() {
                    let top = first.as_os_str().to_string_lossy();
                    if top == ".data" || top == ".cache" {
                        return Err(KernelError::InvalidArgument(format!(
                            ".vpkg cannot contain reserved runtime directory '{top}'"
                        )));
                    }
                }
            }
        }

        // Preserve `.data` and `.cache` across in-place upgrades so user settings,
        // push rules, baselines, and backups survive plugin updates intact.
        let target_dir = self.plugins_dir.join(&manifest.id);
        if target_dir.exists() {
            for existing in fs::read_dir(&target_dir)? {
                let existing = existing?;
                let name = existing.file_name();
                let name_str = name.to_string_lossy();
                if name_str == ".data" || name_str == ".cache" {
                    continue;
                }
                let p = existing.path();
                if p.is_dir() {
                    fs::remove_dir_all(&p)?;
                } else {
                    fs::remove_file(&p)?;
                }
            }
        } else {
            fs::create_dir_all(&target_dir)?;
        }

        for i in 0..archive.len() {
            let mut entry = archive
                .by_index(i)
                .map_err(|e| KernelError::InvalidArgument(format!("corrupt zip entry: {e}")))?;
            let raw_name = entry.name();
            if raw_name.ends_with('/') {
                let rel = sanitize_rel_subpath(raw_name.trim_end_matches('/'))?;
                fs::create_dir_all(target_dir.join(rel))?;
                continue;
            }
            let rel = sanitize_rel_subpath(raw_name)?;
            let out_path = target_dir.join(rel);
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out_file = fs::File::create(&out_path)?;
            io::copy(&mut entry, &mut out_file)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Some(mode) = entry.unix_mode() {
                    let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode));
                }
            }
        }

        #[cfg(unix)]
        if let Some(spec) = &manifest.backend {
            use std::os::unix::fs::PermissionsExt;
            for rel_entry in spec.entry.values() {
                if let Ok(safe_rel) = sanitize_rel_subpath(rel_entry) {
                    let bin_path = target_dir.join(safe_rel);
                    if bin_path.is_file() {
                        if let Ok(meta) = fs::metadata(&bin_path) {
                            let mode = meta.permissions().mode() | 0o755;
                            let _ = fs::set_permissions(&bin_path, fs::Permissions::from_mode(mode));
                        }
                    }
                }
            }
        }

        self.gatekeeper
            .register_plugin(&manifest, true, &approved_capabilities)?;

        let record = InstalledPluginRecord {
            manifest: manifest.clone(),
            enabled: true,
            approved_capabilities,
            install_dir: Some(target_dir.to_string_lossy().to_string()),
            installed_ms: Utc::now().timestamp_millis(),
        };

        self.records
            .write()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?
            .insert(manifest.id, record.clone());
        self.save_plugin_state(&record)?;
        Ok(record)
    }

    pub fn uninstall_plugin(&self, plugin_id: &str) -> KernelResult<()> {
        let rec = {
            let records = self
                .records
                .read()
                .map_err(|_| KernelError::Internal("records lock poisoned".into()))?;
            records
                .get(plugin_id)
                .cloned()
                .ok_or_else(|| KernelError::PluginInactive(plugin_id.to_string()))?
        };

        if rec.manifest.tier == PluginTier::BuiltIn {
            return Err(KernelError::InvalidArgument(
                "built-in plugins can be disabled but not uninstalled".into(),
            ));
        }

        self.gatekeeper.unregister_plugin(plugin_id)?;
        if let Some(dir) = rec.install_dir {
            let p = PathBuf::from(&dir);
            // Safety guardrail: only delete extracted folders inside our managed plugins_dir,
            // never delete a user's external dev-mode source directory!
            if let (Ok(managed_root), Ok(target_canon)) =
                (fs::canonicalize(&self.plugins_dir), fs::canonicalize(&p))
            {
                if target_canon.starts_with(&managed_root) && target_canon != managed_root {
                    let _ = fs::remove_dir_all(&target_canon);
                }
            }
        }

        self.records
            .write()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?
            .remove(plugin_id);

        {
            let mut persisted = self
                .persisted
                .write()
                .map_err(|_| KernelError::Internal("persisted lock poisoned".into()))?;
            persisted.plugins.remove(plugin_id);
            let json = serde_json::to_string_pretty(&*persisted)
                .map_err(|e| KernelError::Internal(e.to_string()))?;
            fs::write(&self.state_file, json)?;
        }
        Ok(())
    }

    /// Resolve a frontend asset file inside an installed external plugin directory safely.
    pub fn resolve_plugin_asset(&self, plugin_id: &str, rel_path: &str) -> KernelResult<PathBuf> {
        validate_plugin_id(plugin_id)?;
        let safe_rel = sanitize_rel_subpath(rel_path)?;
        let records = self
            .records
            .read()
            .map_err(|_| KernelError::Internal("records lock poisoned".into()))?;
        let rec = records
            .get(plugin_id)
            .ok_or_else(|| KernelError::PluginInactive(plugin_id.to_string()))?;
        let Some(root_str) = &rec.install_dir else {
            return Err(KernelError::AssetNotFound(format!(
                "built-in plugin '{plugin_id}' has no external asset directory"
            )));
        };
        let root_canon = fs::canonicalize(root_str)?;
        let full = root_canon.join(safe_rel);
        let full_canon = fs::canonicalize(&full)
            .map_err(|_| KernelError::AssetNotFound(format!("{plugin_id}/{rel_path}")))?;
        if !full_canon.starts_with(&root_canon) {
            return Err(KernelError::InvalidArgument("path escapes plugin root".into()));
        }
        Ok(full_canon)
    }

    fn save_plugin_state(&self, rec: &InstalledPluginRecord) -> KernelResult<()> {
        let mut persisted = self
            .persisted
            .write()
            .map_err(|_| KernelError::Internal("persisted lock poisoned".into()))?;
        let dev_dir = rec.install_dir.as_ref().and_then(|d| {
            let managed = fs::canonicalize(&self.plugins_dir).ok()?;
            let cand = fs::canonicalize(d).ok()?;
            if cand.starts_with(&managed) {
                None
            } else {
                Some(d.clone())
            }
        });
        persisted.plugins.insert(
            rec.manifest.id.clone(),
            PersistedPluginState {
                enabled: rec.enabled,
                approved_capabilities: rec.approved_capabilities.clone(),
                installed_ms: rec.installed_ms,
                dev_dir,
            },
        );
        let json = serde_json::to_string_pretty(&*persisted)
            .map_err(|e| KernelError::Internal(e.to_string()))?;
        fs::write(&self.state_file, json)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn make_vpkg(path: &Path, entries: &[(&str, &str)]) {
        let f = fs::File::create(path).unwrap();
        let mut zip = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        for (name, body) in entries {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn install_and_uninstall_vpkg_with_asset_resolution() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_reg_test_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        fs::create_dir_all(&tmp).unwrap();

        let vpkg = tmp.join("demo.vpkg");
        let manifest = r#"{
            "id": "com.demo.hello",
            "name": "Hello Plugin",
            "version": "1.0.0",
            "apiVersion": "1.0",
            "tier": "external_esm",
            "frontend": { "entry": "frontend/index.mjs" },
            "capabilities": ["assets:read", "storage:plugin-kv"]
        }"#;
        make_vpkg(
            &vpkg,
            &[
                ("manifest.json", manifest),
                ("frontend/index.mjs", "export default { activate() {} };"),
            ],
        );

        let gate = Arc::new(CapabilityGatekeeper::new());
        let reg = PluginRegistry::open(tmp.join("data"), gate.clone()).unwrap();

        let rec = reg
            .install_vpkg(&vpkg, vec![Capability::AssetsRead])
            .unwrap();
        assert_eq!(rec.manifest.id, "com.demo.hello");
        assert!(rec.enabled);
        assert!(gate.require("com.demo.hello", Capability::AssetsRead).is_ok());
        assert!(gate
            .require("com.demo.hello", Capability::StoragePluginKv)
            .is_err());

        let resolved = reg
            .resolve_plugin_asset("com.demo.hello", "frontend/index.mjs")
            .unwrap();
        assert!(resolved.exists());
        assert!(reg
            .resolve_plugin_asset("com.demo.hello", "../escape.txt")
            .is_err());

        reg.uninstall_plugin("com.demo.hello").unwrap();
        assert!(gate.require("com.demo.hello", Capability::AssetsRead).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_zip_slip_vpkg() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_slip_test_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(2)
        ));
        fs::create_dir_all(&tmp).unwrap();

        let vpkg = tmp.join("evil.vpkg");
        let manifest = r#"{
            "id": "com.evil.slip",
            "name": "Evil",
            "version": "1.0.0",
            "apiVersion": "1.0",
            "tier": "external_esm",
            "capabilities": []
        }"#;
        make_vpkg(&vpkg, &[("manifest.json", manifest), ("../pwned.txt", "bad")]);

        let gate = Arc::new(CapabilityGatekeeper::new());
        let reg = PluginRegistry::open(tmp.join("data"), gate).unwrap();
        assert!(reg.install_vpkg(&vpkg, vec![]).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn upgrade_vpkg_preserves_runtime_data_and_cache_dirs() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_reg_upgrade_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(3)
        ));
        fs::create_dir_all(&tmp).unwrap();

        let vpkg_v1 = tmp.join("demo-1.vpkg");
        let manifest_v1 = r#"{
            "id": "com.demo.upgrade",
            "name": "Upgrade Plugin",
            "version": "1.0.0",
            "apiVersion": "1.0",
            "tier": "external_esm",
            "frontend": { "entry": "frontend/index.mjs" },
            "capabilities": ["ui:toast"]
        }"#;
        make_vpkg(
            &vpkg_v1,
            &[
                ("manifest.json", manifest_v1),
                ("frontend/index.mjs", "export default { activate() {} };"),
                ("frontend/obsolete.mjs", "// old chunk"),
            ],
        );

        let gate = Arc::new(CapabilityGatekeeper::new());
        let reg = PluginRegistry::open(tmp.join("data"), gate).unwrap();
        let rec1 = reg
            .install_vpkg(&vpkg_v1, vec![Capability::UiToast])
            .unwrap();
        assert_eq!(rec1.manifest.version, "1.0.0");

        let plugin_root = PathBuf::from(rec1.install_dir.as_ref().unwrap());
        fs::create_dir_all(plugin_root.join(".data")).unwrap();
        fs::create_dir_all(plugin_root.join(".cache")).unwrap();
        fs::write(plugin_root.join(".data/state.json"), r#"{"rules":[1]}"#).unwrap();
        fs::write(plugin_root.join(".cache/thumb.png"), "cached").unwrap();

        let vpkg_v2 = tmp.join("demo-2.vpkg");
        let manifest_v2 = manifest_v1.replace("1.0.0", "2.0.0");
        make_vpkg(
            &vpkg_v2,
            &[
                ("manifest.json", &manifest_v2),
                ("frontend/index.mjs", "export default { activate() { /* v2 */ } };"),
            ],
        );
        let rec2 = reg
            .install_vpkg(&vpkg_v2, vec![Capability::UiToast])
            .unwrap();
        assert_eq!(rec2.manifest.version, "2.0.0");

        assert_eq!(
            fs::read_to_string(plugin_root.join(".data/state.json")).unwrap(),
            r#"{"rules":[1]}"#
        );
        assert!(plugin_root.join(".cache/thumb.png").exists());
        assert!(!plugin_root.join("frontend/obsolete.mjs").exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn inspect_vpkg_extracts_manifest_l10n_from_locales_dir() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_reg_l10n_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(4)
        ));
        fs::create_dir_all(&tmp).unwrap();
        let vpkg = tmp.join("i18n.vpkg");
        let manifest = r#"{
            "id": "com.demo.i18n",
            "name": "示例插件",
            "description": "默认中文简介",
            "version": "1.0.0",
            "apiVersion": "1.0",
            "tier": "external_esm",
            "locales": { "default": "zh-CN", "supported": ["zh-CN", "en"], "dir": "locales" },
            "capabilities": ["ui:toast"]
        }"#;
        let en_json = r#"{
            "$manifest": {
                "name": "Demo Plugin",
                "description": "English description",
                "contributes": { "activityRail": { "demo": { "title": "Demo View" } } }
            },
            "hello": "Hello"
        }"#;
        make_vpkg(
            &vpkg,
            &[("manifest.json", manifest), ("locales/en.json", en_json)],
        );

        let parsed = PluginRegistry::inspect_vpkg(&vpkg).unwrap();
        let en = parsed.manifest_l10n.get("en").expect("en manifest l10n");
        assert_eq!(en.get("name").map(String::as_str), Some("Demo Plugin"));
        assert_eq!(
            en.get("description").map(String::as_str),
            Some("English description")
        );
        assert_eq!(
            en.get("contributes.activityRail.demo.title").map(String::as_str),
            Some("Demo View")
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
