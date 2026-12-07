//! Local-disk JSON configuration store and JSON-RPC command pack for `flint-daemon`.
//!
//! Matches `src/web-ui/src/infrastructure/api/service-api/ConfigAPI.ts` and
//! `src/web-ui/src/infrastructure/api/adapters/tauri-adapter.ts` (`isExpectedTauriRequestError`).

use crate::{DaemonEventBus, DaemonRouter};
use serde_json::{Map, Value};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Unwraps the standard `{ "request": { ... } }` envelope used by `web-ui` APIs,
/// falling back to the top-level params object if no `request` object is present.
pub(crate) fn unwrap_request(params: &Value) -> &Value {
    params
        .get("request")
        .filter(|value| value.is_object())
        .unwrap_or(params)
}

/// Resolves Flint's base data directory:
/// 1. `FLINT_DATA_DIR` environment variable (if set and non-empty)
/// 2. OS default:
///    - Windows: `%APPDATA%/flint`
///    - macOS:   `~/Library/Application Support/flint`
///    - Linux:   `$XDG_CONFIG_HOME/flint` or `~/.config/flint`
pub fn resolve_flint_data_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("FLINT_DATA_DIR") {
        if !custom.is_empty() {
            return PathBuf::from(custom);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            if !appdata.is_empty() {
                return PathBuf::from(appdata).join("flint");
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile)
                    .join("AppData")
                    .join("Roaming")
                    .join("flint");
            }
        }
        std::env::temp_dir().join("flint")
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("flint");
            }
        }
        std::env::temp_dir().join("flint")
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join("flint");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home).join(".config").join("flint");
            }
        }
        std::env::temp_dir().join("flint")
    }
}

/// Resolves Flint's primary `app.json` config path:
/// 1. `FLINT_CONFIG_PATH` environment variable (if set and non-empty)
/// 2. `<FLINT_DATA_DIR>/config/app.json` (or OS default `<data_dir>/config/app.json`)
pub fn resolve_config_path() -> PathBuf {
    if let Some(custom) = std::env::var_os("FLINT_CONFIG_PATH") {
        if !custom.is_empty() {
            return PathBuf::from(custom);
        }
    }
    resolve_flint_data_dir().join("config").join("app.json")
}

/// Atomically writes a JSON value to `path` via a unique sibling temp file + rename.
pub(crate) fn atomic_write_json(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create directory '{}': {err}", parent.display()))?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.json");
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{file_name}.tmp.{}.{seq}", std::process::id());
    let tmp_path = parent.join(tmp_name);

    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|err| format!("Failed to serialize JSON for '{}': {err}", path.display()))?;

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to write temporary file '{}': {err}",
            tmp_path.display()
        ));
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to atomically replace '{}': {err}",
            path.display()
        ));
    }

    Ok(())
}

fn parse_dot_path(path: &str) -> Result<Vec<&str>, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Config path must not be empty".to_string());
    }
    let segments: Vec<&str> = trimmed.split('.').collect();
    if segments.iter().any(|segment| segment.is_empty()) {
        return Err(format!("Invalid config path: '{path}'"));
    }
    Ok(segments)
}

fn get_by_dot_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let segments = parse_dot_path(path).ok()?;
    let mut cursor = root;
    for segment in segments {
        cursor = cursor.as_object()?.get(segment)?;
    }
    Some(cursor)
}

fn set_by_dot_path(root: &mut Value, path: &str, value: Value) -> Result<(), String> {
    let segments = parse_dot_path(path)?;
    if !root.is_object() {
        *root = Value::Object(Map::new());
    }

    let mut cursor = root;
    for segment in &segments[..segments.len() - 1] {
        let map = cursor
            .as_object_mut()
            .ok_or_else(|| format!("Config root is not an object while setting '{path}'"))?;
        let entry = map
            .entry((*segment).to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !entry.is_object() {
            *entry = Value::Object(Map::new());
        }
        cursor = entry;
    }

    let leaf = segments[segments.len() - 1];
    let map = cursor
        .as_object_mut()
        .ok_or_else(|| format!("Config parent is not an object while setting '{path}'"))?;
    map.insert(leaf.to_string(), value);
    Ok(())
}

fn remove_by_dot_path(root: &mut Value, path: &str) -> Result<bool, String> {
    let segments = parse_dot_path(path)?;
    let mut cursor = root;
    for segment in &segments[..segments.len() - 1] {
        let Some(next) = cursor.as_object_mut().and_then(|map| map.get_mut(*segment)) else {
            return Ok(false);
        };
        cursor = next;
    }
    let leaf = segments[segments.len() - 1];
    Ok(cursor
        .as_object_mut()
        .and_then(|map| map.remove(leaf))
        .is_some())
}

fn load_config_file(path: &Path) -> Value {
    match fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<Value>(&content) {
            Ok(Value::Object(map)) => Value::Object(map),
            Ok(_) => {
                eprintln!(
                    "[flint-daemon] config file '{}' does not contain a JSON object; using empty config",
                    path.display()
                );
                Value::Object(Map::new())
            }
            Err(err) => {
                eprintln!(
                    "[flint-daemon] failed to parse config file '{}': {err}; using empty config",
                    path.display()
                );
                Value::Object(Map::new())
            }
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Value::Object(Map::new()),
        Err(err) => {
            eprintln!(
                "[flint-daemon] failed to read config file '{}': {err}; using empty config",
                path.display()
            );
            Value::Object(Map::new())
        }
    }
}

/// Thread-safe, atomically persisted JSON configuration store.
pub struct ConfigStore {
    path: PathBuf,
    state: Mutex<Value>,
}

impl ConfigStore {
    /// Creates a store backed by an explicit config file path (ideal for hermetic tests).
    pub fn new(path: PathBuf) -> Self {
        let initial = load_config_file(&path);
        Self {
            path,
            state: Mutex::new(initial),
        }
    }

    /// Creates a store resolved from `FLINT_CONFIG_PATH` / `FLINT_DATA_DIR` / OS defaults.
    pub fn from_env() -> Self {
        Self::new(resolve_config_path())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub async fn get_all(&self) -> Value {
        self.state.lock().await.clone()
    }

    pub async fn get_path(&self, path: Option<&str>) -> Result<Value, String> {
        let guard = self.state.lock().await;
        match path.map(str::trim).filter(|p| !p.is_empty()) {
            None => Ok(guard.clone()),
            Some(dot_path) => get_by_dot_path(&guard, dot_path)
                .cloned()
                .ok_or_else(|| format!("Config path not found: '{dot_path}'")),
        }
    }

    pub async fn get_paths(&self, paths: &[String]) -> Result<Map<String, Value>, String> {
        let guard = self.state.lock().await;
        let mut out = Map::new();
        for path in paths {
            let trimmed = path.trim();
            if out.contains_key(trimmed) {
                continue;
            }
            let value = get_by_dot_path(&guard, trimmed)
                .cloned()
                .ok_or_else(|| format!("Config path not found: '{trimmed}'"))?;
            out.insert(trimmed.to_string(), value);
        }
        Ok(out)
    }

    pub async fn set_path(
        &self,
        path: &str,
        value: Value,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let trimmed = path.trim();
        let mut guard = self.state.lock().await;
        let mut next = guard.clone();
        set_by_dot_path(&mut next, trimmed, value.clone())?;
        atomic_write_json(&self.path, &next)?;
        *guard = next;
        drop(guard);

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": trimmed,
                "value": value,
            }),
        );
        Ok(())
    }

    pub async fn reset_path(
        &self,
        path: Option<&str>,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let normalized = path.map(str::trim).filter(|p| !p.is_empty());
        let mut guard = self.state.lock().await;
        let mut next = guard.clone();
        match normalized {
            Some(dot_path) => {
                remove_by_dot_path(&mut next, dot_path)?;
            }
            None => {
                next = Value::Object(Map::new());
            }
        }
        atomic_write_json(&self.path, &next)?;
        *guard = next;
        drop(guard);

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": normalized,
                "reset": true,
            }),
        );
        Ok(())
    }

    pub async fn reload(&self) -> Result<Value, String> {
        let reloaded = load_config_file(&self.path);
        let mut guard = self.state.lock().await;
        *guard = reloaded.clone();
        Ok(reloaded)
    }
}

/// Registers config JSON-RPC commands (`get_config`, `get_configs`, `set_config`,
/// `get_all_config`, `reset_config`, `reload_config`).
pub fn register_config_commands(router: &mut DaemonRouter, store: Arc<ConfigStore>) {
    {
        let store = Arc::clone(&store);
        router.register("get_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = req.get("path").and_then(Value::as_str);
                // `skipRetryOnNotFound` is accepted as part of the wire contract;
                // missing paths always return `"Config path not found: '<path>'"`
                // so `isExpectedTauriRequestError` and `ConfigAPI.getConfig` match it.
                let _skip_retry = req
                    .get("skipRetryOnNotFound")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                store.get_path(path).await
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_configs", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let paths = req
                    .get("paths")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Missing 'paths' array parameter".to_string())?
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .ok_or_else(|| "All entries in 'paths' must be strings".to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                let map = store.get_paths(&paths).await?;
                Ok(Value::Object(map))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("set_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = req
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let value = req
                    .get("value")
                    .cloned()
                    .ok_or_else(|| "Missing 'value' parameter".to_string())?;
                store.set_path(path, value, &events).await?;
                Ok(Value::String("Configuration updated successfully".to_string()))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_all_config", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(store.get_all().await) }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("reset_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = req.get("path").and_then(Value::as_str);
                store.reset_path(path, &events).await?;
                Ok(Value::String("Configuration reset".to_string()))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("reload_config", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let _ = store.reload().await?;
                Ok(Value::Null)
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_DIR_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_config_path(label: &str) -> PathBuf {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-config-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("config").join("app.json")
    }

    #[tokio::test]
    async fn config_roundtrip_dot_paths_persistence_and_events() {
        let path = fresh_temp_config_path("roundtrip");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));

        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();

        // Missing path returns exact expected error matching ConfigAPI / tauri-adapter.
        let missing = router
            .dispatch(
                "get_config",
                serde_json::json!({
                    "request": { "path": "appearance.selection", "skipRetryOnNotFound": true }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            missing.error.as_ref().map(|e| e.message.as_str()),
            Some("Config path not found: 'appearance.selection'")
        );

        // Set nested dot-path and verify disk persistence + event emission.
        let set_resp = router
            .dispatch(
                "set_config",
                serde_json::json!({
                    "request": {
                        "path": "appearance.selection",
                        "value": { "theme": "flint-dark", "density": "compact" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(set_resp.error.is_none());

        let emitted = rx.recv().await.expect("expected config://changed event");
        assert_eq!(emitted.event, "config://changed");
        assert_eq!(emitted.payload["path"], "appearance.selection");
        assert_eq!(emitted.payload["value"]["theme"], "flint-dark");

        // Read back nested leaf and whole object.
        let leaf = router
            .dispatch(
                "get_config",
                serde_json::json!({ "request": { "path": "appearance.selection.theme" } }),
                events.clone(),
            )
            .await;
        assert_eq!(leaf.result, Some(Value::String("flint-dark".to_string())));

        let all = router
            .dispatch("get_all_config", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(
            all.result.as_ref().unwrap()["appearance"]["selection"]["density"],
            "compact"
        );

        // New ConfigStore instance reloads from disk atomically written file.
        let reloaded = ConfigStore::new(path.clone());
        assert_eq!(
            reloaded
                .get_path(Some("appearance.selection.theme"))
                .await
                .unwrap(),
            Value::String("flint-dark".to_string())
        );

        // Reset specific path removes leaf and emits config://changed.
        let reset_leaf = router
            .dispatch(
                "reset_config",
                serde_json::json!({ "request": { "path": "appearance.selection.density" } }),
                events.clone(),
            )
            .await;
        assert!(reset_leaf.error.is_none());
        let reset_evt = rx.recv().await.expect("expected reset event");
        assert_eq!(reset_evt.event, "config://changed");
        assert_eq!(reset_evt.payload["reset"], true);
        assert_eq!(reset_evt.payload["path"], "appearance.selection.density");

        let missing_density = router
            .dispatch(
                "get_config",
                serde_json::json!({ "request": { "path": "appearance.selection.density" } }),
                events.clone(),
            )
            .await;
        assert!(missing_density.error.is_some());

        // Full reset clears entire config.
        let reset_all = router
            .dispatch(
                "reset_config",
                serde_json::json!({ "request": {} }),
                events.clone(),
            )
            .await;
        assert!(reset_all.error.is_none());
        assert_eq!(store.get_all().await, serde_json::json!({}));

        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn config_batch_get_configs_returns_all_or_expected_missing_error() {
        let path = fresh_temp_config_path("batch");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        store
            .set_path("logging.level", Value::String("debug".to_string()), &events)
            .await
            .unwrap();
        store
            .set_path("app.language", Value::String("en-US".to_string()), &events)
            .await
            .unwrap();

        let batch = router
            .dispatch(
                "get_configs",
                serde_json::json!({
                    "request": { "paths": ["logging.level", "app.language"] }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            batch.result,
            Some(serde_json::json!({
                "logging.level": "debug",
                "app.language": "en-US"
            }))
        );

        let batch_missing = router
            .dispatch(
                "get_configs",
                serde_json::json!({
                    "request": { "paths": ["logging.level", "missing.key"], "skipRetryOnNotFound": true }
                }),
                events,
            )
            .await;
        assert_eq!(
            batch_missing.error.as_ref().map(|e| e.message.as_str()),
            Some("Config path not found: 'missing.key'")
        );

        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }
}
