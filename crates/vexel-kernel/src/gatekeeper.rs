use std::collections::{HashMap, HashSet};
use std::sync::RwLock;

use crate::error::{KernelError, KernelResult};
use crate::plugin::{Capability, PluginManifest, PluginTier, CURRENT_PLUGIN_API_VERSION};

#[derive(Debug, Clone)]
struct PluginGrant {
    enabled: bool,
    granted: HashSet<Capability>,
}

/// Rust-side security boundary enforcing declared capabilities on every plugin dispatch call.
#[derive(Debug, Default)]
pub struct CapabilityGatekeeper {
    grants: RwLock<HashMap<String, PluginGrant>>,
}

impl CapabilityGatekeeper {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_plugin(
        &self,
        manifest: &PluginManifest,
        enabled: bool,
        approved_capabilities: &[Capability],
    ) -> KernelResult<()> {
        if manifest.api_version != CURRENT_PLUGIN_API_VERSION {
            return Err(KernelError::IncompatibleApiVersion {
                found: manifest.api_version.clone(),
                expected: CURRENT_PLUGIN_API_VERSION.to_string(),
            });
        }

        let declared: HashSet<Capability> = manifest.capabilities.iter().cloned().collect();
        let granted: HashSet<Capability> = match manifest.tier {
            PluginTier::BuiltIn => declared,
            PluginTier::ExternalEsm | PluginTier::ExternalBridge => approved_capabilities
                .iter()
                .filter(|cap| declared.contains(*cap))
                .cloned()
                .collect(),
        };

        let mut map = self
            .grants
            .write()
            .map_err(|_| KernelError::Internal("gatekeeper lock poisoned".into()))?;
        map.insert(
            manifest.id.clone(),
            PluginGrant {
                enabled,
                granted,
            },
        );
        Ok(())
    }

    pub fn set_enabled(&self, plugin_id: &str, enabled: bool) -> KernelResult<()> {
        let mut map = self
            .grants
            .write()
            .map_err(|_| KernelError::Internal("gatekeeper lock poisoned".into()))?;
        let grant = map
            .get_mut(plugin_id)
            .ok_or_else(|| KernelError::PluginInactive(plugin_id.to_string()))?;
        grant.enabled = enabled;
        Ok(())
    }

    pub fn unregister_plugin(&self, plugin_id: &str) -> KernelResult<()> {
        let mut map = self
            .grants
            .write()
            .map_err(|_| KernelError::Internal("gatekeeper lock poisoned".into()))?;
        map.remove(plugin_id);
        Ok(())
    }

    pub fn is_enabled(&self, plugin_id: &str) -> bool {
        self.grants
            .read()
            .ok()
            .and_then(|map| map.get(plugin_id).map(|g| g.enabled))
            .unwrap_or(false)
    }

    pub fn require_enabled(&self, plugin_id: &str) -> KernelResult<()> {
        if self.is_enabled(plugin_id) {
            Ok(())
        } else {
            Err(KernelError::PluginInactive(plugin_id.to_string()))
        }
    }

    pub fn require(&self, plugin_id: &str, capability: Capability) -> KernelResult<()> {
        let map = self
            .grants
            .read()
            .map_err(|_| KernelError::Internal("gatekeeper lock poisoned".into()))?;
        let Some(grant) = map.get(plugin_id) else {
            return Err(KernelError::PluginInactive(plugin_id.to_string()));
        };
        if !grant.enabled {
            return Err(KernelError::PluginInactive(plugin_id.to_string()));
        }
        if grant.granted.contains(&capability) {
            return Ok(());
        }
        Err(KernelError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            capability,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin::ContributionPoints;

    fn sample_manifest(id: &str, tier: PluginTier, caps: Vec<Capability>) -> PluginManifest {
        PluginManifest {
            id: id.to_string(),
            name: "Sample".to_string(),
            version: "1.0.0".to_string(),
            api_version: CURRENT_PLUGIN_API_VERSION.to_string(),
            tier,
            author: "Test".to_string(),
            description: String::new(),
            frontend: None,
            backend: None,
            locales: None,
            manifest_l10n: Default::default(),
            activation_events: vec![],
            capabilities: caps,
            contributes: ContributionPoints::default(),
        }
    }

    #[test]
    fn external_plugin_only_gets_approved_and_declared_capabilities() {
        let gate = CapabilityGatekeeper::new();
        let manifest = sample_manifest(
            "com.ext.gltf",
            PluginTier::ExternalEsm,
            vec![Capability::AssetsRead, Capability::StoragePluginKv],
        );

        // Even if caller mistakenly passes FsWorkspaceWrite, it wasn't declared in manifest.
        gate.register_plugin(
            &manifest,
            true,
            &[Capability::AssetsRead, Capability::FsWorkspaceWrite],
        )
        .unwrap();

        assert!(gate.require("com.ext.gltf", Capability::AssetsRead).is_ok());
        assert!(matches!(
            gate.require("com.ext.gltf", Capability::StoragePluginKv),
            Err(KernelError::PermissionDenied { .. })
        ));
        assert!(matches!(
            gate.require("com.ext.gltf", Capability::FsWorkspaceWrite),
            Err(KernelError::PermissionDenied { .. })
        ));
    }

    #[test]
    fn disabling_plugin_immediately_revokes_access() {
        let gate = CapabilityGatekeeper::new();
        let manifest = sample_manifest(
            "com.ext.lint",
            PluginTier::ExternalEsm,
            vec![Capability::AssetsRead],
        );
        gate.register_plugin(&manifest, true, &[Capability::AssetsRead])
            .unwrap();
        assert!(gate.require("com.ext.lint", Capability::AssetsRead).is_ok());

        gate.set_enabled("com.ext.lint", false).unwrap();
        assert!(matches!(
            gate.require("com.ext.lint", Capability::AssetsRead),
            Err(KernelError::PluginInactive(_))
        ));
    }

    #[test]
    fn rejects_incompatible_api_version() {
        let gate = CapabilityGatekeeper::new();
        let mut manifest = sample_manifest("com.ext.old", PluginTier::ExternalEsm, vec![]);
        manifest.api_version = "0.5".to_string();
        assert!(matches!(
            gate.register_plugin(&manifest, true, &[]),
            Err(KernelError::IncompatibleApiVersion { .. })
        ));
    }

    #[test]
    fn builtin_plugin_also_enforces_declared_capabilities() {
        let gate = CapabilityGatekeeper::new();
        let manifest = sample_manifest(
            "vexel.tools.diagnostics",
            PluginTier::BuiltIn,
            vec![Capability::StoragePluginKv, Capability::UiToast],
        );
        gate.register_plugin(&manifest, true, &[]).unwrap();

        assert!(gate.is_enabled("vexel.tools.diagnostics"));
        assert!(gate
            .require("vexel.tools.diagnostics", Capability::StoragePluginKv)
            .is_ok());
        assert!(matches!(
            gate.require("vexel.tools.diagnostics", Capability::FsWorkspaceRead),
            Err(KernelError::PermissionDenied { .. })
        ));

        gate.set_enabled("vexel.tools.diagnostics", false).unwrap();
        assert!(!gate.is_enabled("vexel.tools.diagnostics"));
        assert!(matches!(
            gate.require_enabled("vexel.tools.diagnostics"),
            Err(KernelError::PluginInactive(_))
        ));
    }
}
