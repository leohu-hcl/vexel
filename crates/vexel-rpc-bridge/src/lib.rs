use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use vexel_kernel::{sanitize_rel_subpath, BackendRpcSpec, KernelError, KernelResult};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_CRASHES_IN_WINDOW: usize = 3;
const CRASH_WINDOW_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarRuntimeStatus {
    pub plugin_id: String,
    pub protocol: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub idle_secs: u64,
    pub idle_timeout_sec: u64,
    pub total_calls: u64,
    pub recent_crashes: usize,
    pub last_error: Option<String>,
}

struct LiveSidecar {
    plugin_id: String,
    protocol: String,
    idle_timeout_sec: u64,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    last_used: Instant,
    total_calls: u64,
}

#[derive(Default)]
struct CrashTracker {
    timestamps: Vec<Instant>,
    last_error: Option<String>,
}

impl CrashTracker {
    fn prune(&mut self) {
        let cutoff = Duration::from_secs(CRASH_WINDOW_SECS);
        self.timestamps.retain(|t| t.elapsed() < cutoff);
    }

    fn record_crash(&mut self, err: String) {
        self.prune();
        self.timestamps.push(Instant::now());
        self.last_error = Some(err);
    }

    fn is_tripped(&mut self) -> bool {
        self.prune();
        self.timestamps.len() >= MAX_CRASHES_IN_WINDOW
    }
}

pub struct SidecarManager {
    instances: Mutex<HashMap<String, LiveSidecar>>,
    crashes: Mutex<HashMap<String, CrashTracker>>,
    locale: RwLock<String>,
    next_id: AtomicU64,
}

impl Default for SidecarManager {
    fn default() -> Self {
        Self::new()
    }
}

fn strip_windows_verbatim_prefix(p: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    p.to_path_buf()
}

impl SidecarManager {
    pub fn new() -> Self {
        Self {
            instances: Mutex::new(HashMap::new()),
            crashes: Mutex::new(HashMap::new()),
            locale: RwLock::new("zh-CN".to_string()),
            next_id: AtomicU64::new(1),
        }
    }

    pub fn current_locale(&self) -> String {
        self.locale
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "zh-CN".to_string())
    }

    /// Updates the locale injected into newly spawned sidecars and broadcasts a
    /// non-blocking JSON-RPC 2.0 `vexel/localeChanged` notification to all live sidecars.
    pub fn set_locale(&self, locale: &str) {
        let trimmed = locale.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.locale.write() {
            *guard = trimmed.to_string();
        }
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "vexel/localeChanged",
            "params": { "locale": trimmed },
        });
        let Ok(mut line) = serde_json::to_string(&notif) else {
            return;
        };
        line.push('\n');
        if let Ok(mut map) = self.instances.lock() {
            for live in map.values_mut() {
                let _ = live
                    .stdin
                    .write_all(line.as_bytes())
                    .and_then(|_| live.stdin.flush());
            }
        }
    }

    /// Resolves the platform-appropriate entry executable/script safely inside `install_dir`.
    pub fn resolve_entry(install_dir: &Path, spec: &BackendRpcSpec) -> KernelResult<PathBuf> {
        let platform_key = current_platform_key();
        let rel = spec
            .entry
            .get(platform_key)
            .or_else(|| spec.entry.get("any"))
            .or_else(|| spec.entry.get("node"))
            .or_else(|| spec.entry.values().next())
            .ok_or_else(|| {
                KernelError::InvalidArgument("backend.entry 未声明当前平台的可执行入口".into())
            })?;

        let safe_rel = sanitize_rel_subpath(rel)?;
        let root_canon = std::fs::canonicalize(install_dir)?;
        let candidate = root_canon.join(safe_rel);
        let cand_canon = std::fs::canonicalize(&candidate).map_err(|_| {
            KernelError::AssetNotFound(format!("sidecar 入口文件不存在: {}", candidate.display()))
        })?;
        if !cand_canon.starts_with(&root_canon) {
            return Err(KernelError::InvalidArgument(
                "sidecar 入口路径越界，已拒绝执行".into(),
            ));
        }
        Ok(strip_windows_verbatim_prefix(&cand_canon))
    }

    fn spawn_sidecar(
        plugin_id: &str,
        install_dir: &Path,
        spec: &BackendRpcSpec,
        locale: &str,
    ) -> KernelResult<LiveSidecar> {
        let entry = Self::resolve_entry(install_dir, spec)?;
        let clean_dir = strip_windows_verbatim_prefix(install_dir);
        let ext = entry
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        let mut cmd = if matches!(ext.as_str(), "mjs" | "js" | "cjs") {
            let mut c = Command::new("node");
            c.arg(&entry);
            c
        } else if ext == "py" {
            let mut c = Command::new(if cfg!(windows) { "python" } else { "python3" });
            c.arg(&entry);
            c
        } else {
            Command::new(&entry)
        };

        cmd.current_dir(&clean_dir)
            .env("VEXEL_PLUGIN_ID", plugin_id)
            .env("VEXEL_PLUGIN_DIR", &clean_dir)
            .env("VEXEL_RPC_PROTOCOL", &spec.protocol)
            .env("VEXEL_LOCALE", locale)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            KernelError::Internal(format!(
                "启动插件 '{plugin_id}' Sidecar ({}) 失败: {e}",
                entry.display()
            ))
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| KernelError::Internal("无法获取 Sidecar stdin 管道".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| KernelError::Internal("无法获取 Sidecar stdout 管道".into()))?;

        Ok(LiveSidecar {
            plugin_id: plugin_id.to_string(),
            protocol: spec.protocol.clone(),
            idle_timeout_sec: spec.idle_timeout_sec.max(15),
            child,
            stdin,
            stdout: BufReader::new(stdout),
            last_used: Instant::now(),
            total_calls: 0,
        })
    }

    /// Invokes a JSON-RPC 2.0 / MCP method on a plugin's Tier 2 sidecar.
    /// Lazily spawns the sidecar on demand, transparently restarts once on crash,
    /// and trips a circuit breaker after repeated failures.
    pub fn call(
        &self,
        plugin_id: &str,
        install_dir: &Path,
        spec: &BackendRpcSpec,
        method: &str,
        params: Value,
    ) -> KernelResult<Value> {
        // Check circuit breaker before spawning
        {
            let mut crashes = self
                .crashes
                .lock()
                .map_err(|_| KernelError::Internal("sidecar crashes lock poisoned".into()))?;
            let tracker = crashes.entry(plugin_id.to_string()).or_default();
            if tracker.is_tripped() {
                return Err(KernelError::Internal(format!(
                    "插件 '{plugin_id}' 后端 Sidecar 短时间内多次崩溃，已触发熔断保护（{} 秒后自动恢复或手动重启）：{}",
                    CRASH_WINDOW_SECS,
                    tracker.last_error.as_deref().unwrap_or("unknown")
                )));
            }
        }

        for attempt in 0..2 {
            let call_res = self.call_once(plugin_id, install_dir, spec, method, &params);
            match call_res {
                Ok(val) => return Ok(val),
                Err(err) => {
                    // Only retry once on transport/crash errors, not application-level RPC errors
                    let msg = err.to_string();
                    let is_transport = msg.contains("管道")
                        || msg.contains("意外退出")
                        || msg.contains("EOF")
                        || msg.contains("broken pipe")
                        || msg.contains("os error");
                    if !is_transport || attempt == 1 {
                        if is_transport {
                            if let Ok(mut crashes) = self.crashes.lock() {
                                crashes
                                    .entry(plugin_id.to_string())
                                    .or_default()
                                    .record_crash(msg.clone());
                            }
                        }
                        return Err(err);
                    }
                    // Transport crash on first attempt -> record crash, drop dead child, retry once
                    if let Ok(mut crashes) = self.crashes.lock() {
                        crashes
                            .entry(plugin_id.to_string())
                            .or_default()
                            .record_crash(msg);
                    }
                    self.stop_plugin(plugin_id);
                }
            }
        }

        Err(KernelError::Internal("sidecar call exhausted retries".into()))
    }

    fn call_once(
        &self,
        plugin_id: &str,
        install_dir: &Path,
        spec: &BackendRpcSpec,
        method: &str,
        params: &Value,
    ) -> KernelResult<Value> {
        let mut map = self
            .instances
            .lock()
            .map_err(|_| KernelError::Internal("sidecar map lock poisoned".into()))?;

        // Check if existing child already exited
        if let Some(live) = map.get_mut(plugin_id) {
            if let Ok(Some(_)) = live.child.try_wait() {
                map.remove(plugin_id);
            }
        }

        if !map.contains_key(plugin_id) {
            let locale = self.current_locale();
            let spawned = Self::spawn_sidecar(plugin_id, install_dir, spec, &locale)?;
            map.insert(plugin_id.to_string(), spawned);
        }

        let live = map
            .get_mut(plugin_id)
            .ok_or_else(|| KernelError::Internal("sidecar missing after spawn".into()))?;

        let req_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req_obj = if spec.protocol == "mcp-stdio" && method != "initialize" && !method.starts_with("tools/") {
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/call",
                "params": {
                    "name": method,
                    "arguments": params,
                }
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": method,
                "params": params,
            })
        };

        let mut line = serde_json::to_string(&req_obj)
            .map_err(|e| KernelError::Internal(format!("JSON-RPC 序列化失败: {e}")))?;
        line.push('\n');

        if let Err(e) = live.stdin.write_all(line.as_bytes()).and_then(|_| live.stdin.flush()) {
            let _ = live.child.kill();
            let _ = live.child.wait();
            map.remove(plugin_id);
            return Err(KernelError::Internal(format!("写入 Sidecar 管道失败: {e}")));
        }

        // Read newline-delimited JSON-RPC responses, ignoring unsolicited notifications (no matching id)
        let mut resp_line = String::new();
        loop {
            resp_line.clear();
            match live.stdout.read_line(&mut resp_line) {
                Ok(0) => {
                    let _ = live.child.kill();
                    let _ = live.child.wait();
                    map.remove(plugin_id);
                    return Err(KernelError::Internal(format!(
                        "插件 '{plugin_id}' Sidecar 进程意外退出 (EOF)"
                    )));
                }
                Ok(_) => {
                    let trimmed = resp_line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    // Skip JSON-RPC notifications without matching request id
                    let id_matches = val.get("id").and_then(|v| v.as_u64()) == Some(req_id);
                    if !id_matches {
                        continue;
                    }
                    live.last_used = Instant::now();
                    live.total_calls = live.total_calls.saturating_add(1);

                    if let Some(err_obj) = val.get("error").filter(|v| !v.is_null()) {
                        let msg = err_obj
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("sidecar RPC error");
                        let code = err_obj.get("code").and_then(|v| v.as_i64()).unwrap_or(-32000);
                        return Err(KernelError::Internal(format!("RPC({code}): {msg}")));
                    }
                    return Ok(val.get("result").cloned().unwrap_or(Value::Null));
                }
                Err(e) => {
                    let _ = live.child.kill();
                    let _ = live.child.wait();
                    map.remove(plugin_id);
                    return Err(KernelError::Internal(format!("读取 Sidecar 管道失败: {e}")));
                }
            }
        }
    }

    /// Gracefully stops any sidecar that has exceeded its `idle_timeout_sec`.
    pub fn reap_idle(&self) -> Vec<String> {
        let mut reaped = Vec::new();
        let Ok(mut map) = self.instances.lock() else {
            return reaped;
        };
        let expired: Vec<String> = map
            .iter()
            .filter(|(_, s)| s.last_used.elapsed() >= Duration::from_secs(s.idle_timeout_sec))
            .map(|(k, _)| k.clone())
            .collect();
        for id in expired {
            if let Some(mut live) = map.remove(&id) {
                let _ = live.child.kill();
                let _ = live.child.wait();
                reaped.push(id);
            }
        }
        reaped
    }

    pub fn stop_plugin(&self, plugin_id: &str) -> bool {
        if let Ok(mut crashes) = self.crashes.lock() {
            crashes.remove(plugin_id);
        }
        if let Ok(mut map) = self.instances.lock() {
            if let Some(mut live) = map.remove(plugin_id) {
                let _ = live.child.kill();
                let _ = live.child.wait();
                return true;
            }
        }
        false
    }

    pub fn stop_all(&self) {
        if let Ok(mut map) = self.instances.lock() {
            for (_, mut live) in map.drain() {
                let _ = live.child.kill();
                let _ = live.child.wait();
            }
        }
    }

    pub fn list_statuses(&self) -> Vec<SidecarRuntimeStatus> {
        let mut out = Vec::new();
        let crashes_snap: HashMap<String, (usize, Option<String>)> = self
            .crashes
            .lock()
            .map(|mut guard| {
                guard
                    .iter_mut()
                    .map(|(k, v)| {
                        v.prune();
                        (k.clone(), (v.timestamps.len(), v.last_error.clone()))
                    })
                    .collect()
            })
            .unwrap_or_default();

        if let Ok(mut map) = self.instances.lock() {
            let mut dead = Vec::new();
            for (id, live) in map.iter_mut() {
                let exited = live.child.try_wait().ok().flatten().is_some();
                if exited {
                    dead.push(id.clone());
                    continue;
                }
                let (recent_crashes, last_error) = crashes_snap
                    .get(id)
                    .cloned()
                    .unwrap_or((0, None));
                out.push(SidecarRuntimeStatus {
                    plugin_id: live.plugin_id.clone(),
                    protocol: live.protocol.clone(),
                    running: true,
                    pid: Some(live.child.id()),
                    idle_secs: live.last_used.elapsed().as_secs(),
                    idle_timeout_sec: live.idle_timeout_sec,
                    total_calls: live.total_calls,
                    recent_crashes,
                    last_error,
                });
            }
            for id in dead {
                map.remove(&id);
            }
        }
        out.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        out
    }

    pub fn timestamp_ms() -> i64 {
        Utc::now().timestamp_millis()
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

pub fn current_platform_key() -> &'static str {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        "windows-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "macos-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "macos-x86_64"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "linux-x86_64"
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
    )))]
    {
        "any"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::fs;

    #[test]
    fn jsonrpc_sidecar_lazy_start_call_and_crash_restart() {
        let tmp = std::env::temp_dir().join(format!(
            "vexel_rpc_test_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        fs::create_dir_all(&tmp).unwrap();
        let script = tmp.join("echo-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
let currentLocale = process.env.VEXEL_LOCALE || "";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) {
    if (req.method === "vexel/localeChanged" && req.params?.locale) {
      currentLocale = req.params.locale;
    }
    return;
  }
  if (req.method === "crash_once") {
    process.exit(1);
  }
  const resp = {
    jsonrpc: "2.0",
    id: req.id,
    result: { method: req.method, echo: req.params, pid: process.pid, locale: currentLocale }
  };
  process.stdout.write(JSON.stringify(resp) + "\n");
});
"#,
        )
        .unwrap();

        let mut entry = BTreeMap::new();
        entry.insert("any".into(), "echo-sidecar.mjs".into());
        let spec = BackendRpcSpec {
            protocol: "jsonrpc-stdio".into(),
            entry,
            idle_timeout_sec: 15,
            provides: vec!["demo".into()],
        };

        let mgr = SidecarManager::new();
        mgr.set_locale("en");
        assert!(mgr.list_statuses().is_empty());

        let r1 = mgr
            .call("com.test.rpc", &tmp, &spec, "ping", json!({ "msg": "hello" }))
            .unwrap();
        assert_eq!(r1["echo"]["msg"], "hello");
        assert_eq!(r1["locale"], "en");
        let pid1 = r1["pid"].as_u64().unwrap();
        assert_eq!(mgr.list_statuses().len(), 1);

        // Hot locale switch notifies live sidecar without restarting it
        mgr.set_locale("zh-CN");
        let r_locale = mgr
            .call("com.test.rpc", &tmp, &spec, "ping", json!({}))
            .unwrap();
        assert_eq!(r_locale["locale"], "zh-CN");
        assert_eq!(r_locale["pid"].as_u64().unwrap(), pid1);

        // Trigger crash -> next call should cleanly spawn fresh sidecar with new PID
        let _ = mgr.call("com.test.rpc", &tmp, &spec, "crash_once", json!({}));
        let r2 = mgr
            .call("com.test.rpc", &tmp, &spec, "ping", json!({ "msg": "after-crash" }))
            .unwrap();
        assert_eq!(r2["echo"]["msg"], "after-crash");
        assert_ne!(r2["pid"].as_u64().unwrap(), pid1);

        assert!(mgr.stop_plugin("com.test.rpc"));
        assert!(mgr.list_statuses().is_empty());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn real_packaged_vpkg_examples_install_and_run_git_bridge_sidecar() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let converter_vpkg = repo_root.join("examples/dist/ext-plugin-hello-converter.vpkg");
        let git_vpkg = repo_root.join("examples/dist/ext-plugin-git-bridge.vpkg");
        assert!(converter_vpkg.is_file(), "missing {}", converter_vpkg.display());
        assert!(git_vpkg.is_file(), "missing {}", git_vpkg.display());

        let tmp = std::env::temp_dir().join(format!(
            "vexel_vpkg_e2e_{}",
            Utc::now().timestamp_nanos_opt().unwrap_or(2)
        ));
        let gate = std::sync::Arc::new(vexel_kernel::CapabilityGatekeeper::new());
        let reg = vexel_kernel::PluginRegistry::open(&tmp, gate.clone()).unwrap();

        // 1. Install Tier 1 converter .vpkg
        let conv_manifest = vexel_kernel::PluginRegistry::inspect_vpkg(&converter_vpkg).unwrap();
        let conv_rec = reg
            .install_vpkg(&converter_vpkg, conv_manifest.capabilities.clone())
            .unwrap();
        assert_eq!(conv_rec.manifest.id, "com.vexel.example.hello-converter");
        assert!(reg
            .resolve_plugin_asset(&conv_rec.manifest.id, "frontend/index.mjs")
            .unwrap()
            .is_file());

        // 2. Install Tier 2 Git bridge .vpkg and execute real JSON-RPC 2.0 calls against this repo
        let git_manifest = vexel_kernel::PluginRegistry::inspect_vpkg(&git_vpkg).unwrap();
        let git_rec = reg
            .install_vpkg(&git_vpkg, git_manifest.capabilities.clone())
            .unwrap();
        assert_eq!(git_rec.manifest.id, "com.vexel.example.git-bridge");
        let spec = git_rec.manifest.backend.as_ref().unwrap();
        let install_dir = PathBuf::from(git_rec.install_dir.as_ref().unwrap());

        let mgr = SidecarManager::new();
        let ping = mgr
            .call(&git_rec.manifest.id, &install_dir, spec, "git.ping", json!({}))
            .unwrap();
        assert_eq!(ping["ok"], json!(true));

        let log_res = mgr
            .call(
                &git_rec.manifest.id,
                &install_dir,
                spec,
                "git.listCommits",
                json!({ "repoPath": repo_root.to_string_lossy(), "limit": 5 }),
            )
            .unwrap();
        let commits = log_res["commits"].as_array().unwrap();
        assert!(commits.len() >= 2, "expected at least 2 commits in repo");

        let diff_res = mgr
            .call(
                &git_rec.manifest.id,
                &install_dir,
                spec,
                "git.diffCommits",
                json!({
                    "repoPath": repo_root.to_string_lossy(),
                    "fromRev": commits[1]["hash"],
                    "toRev": commits[0]["hash"]
                }),
            )
            .unwrap();
        assert!(diff_res["items"].as_array().is_some());

        // Clean stop & hot uninstall
        assert!(mgr.stop_plugin(&git_rec.manifest.id));
        reg.uninstall_plugin(&git_rec.manifest.id).unwrap();
        reg.uninstall_plugin(&conv_rec.manifest.id).unwrap();
        let _ = fs::remove_dir_all(&tmp);
    }
}
