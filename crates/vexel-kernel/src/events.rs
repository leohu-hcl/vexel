use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use serde_json::Value;

pub const EVENT_WORKSPACE_REMOVED: &str = "vexel:workspace-removed";
pub const EVENT_PLUGIN_TOGGLED: &str = "vexel:plugin-toggled";
pub const EVENT_NAS_POLL: &str = "vexel:nas-poll-event";
pub const EVENT_LARGE_CACHE_PROGRESS: &str = "vexel://large-cache-progress";
pub const EVENT_PLUGIN_INSTALL_PROGRESS: &str = "vexel:plugin-install-progress";
pub const EVENT_APP_UPDATE_PROGRESS: &str = "vexel:app-update-progress";
pub const EVENT_LOCALE_CHANGED: &str = "vexel:locale-changed";

/// Host bridge injected by desktop (Tauri) or CLI/test harnesses so headless runtime
/// and plugins never depend on UI/Tauri crates directly.
pub trait HostEventSink: Send + Sync {
    fn emit_event(&self, event_name: &str, payload: &Value);
    fn notify(&self, _title: &str, _body: &str) {}
}

pub struct NoopEventSink;

impl HostEventSink for NoopEventSink {
    fn emit_event(&self, _event_name: &str, _payload: &Value) {}
}

type EventHandler = Arc<dyn Fn(&Value) + Send + Sync>;

/// In-process pub/sub event bus with optional forwarding to a host UI sink.
pub struct EventBus {
    sink: RwLock<Arc<dyn HostEventSink>>,
    subscribers: RwLock<HashMap<String, Vec<EventHandler>>>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new(Arc::new(NoopEventSink))
    }
}

impl EventBus {
    pub fn new(sink: Arc<dyn HostEventSink>) -> Self {
        Self {
            sink: RwLock::new(sink),
            subscribers: RwLock::new(HashMap::new()),
        }
    }

    pub fn set_sink(&self, sink: Arc<dyn HostEventSink>) {
        if let Ok(mut guard) = self.sink.write() {
            *guard = sink;
        }
    }

    pub fn subscribe<F>(&self, topic: impl Into<String>, handler: F)
    where
        F: Fn(&Value) + Send + Sync + 'static,
    {
        if let Ok(mut guard) = self.subscribers.write() {
            guard
                .entry(topic.into())
                .or_default()
                .push(Arc::new(handler));
        }
    }

    /// Publishes an event to in-process subscribers and forwards it to the host event sink.
    pub fn emit(&self, topic: &str, payload: &Value) {
        let handlers: Vec<EventHandler> = self
            .subscribers
            .read()
            .ok()
            .and_then(|map| map.get(topic).cloned())
            .unwrap_or_default();
        for handler in handlers {
            handler(payload);
        }
        if let Ok(sink) = self.sink.read() {
            sink.emit_event(topic, payload);
        }
    }

    /// Sends a lightweight OS notification through the host sink (no-op in headless/CLI mode).
    pub fn notify(&self, title: &str, body: &str) {
        if let Ok(sink) = self.sink.read() {
            sink.notify(title, body);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn event_bus_delivers_to_subscribers() {
        let bus = EventBus::default();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        bus.subscribe(EVENT_WORKSPACE_REMOVED, move |v| {
            if v.get("workspaceId").and_then(|x| x.as_str()) == Some("ws_1") {
                hits_clone.fetch_add(1, Ordering::SeqCst);
            }
        });
        bus.emit(EVENT_WORKSPACE_REMOVED, &json!({ "workspaceId": "ws_1" }));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
}
