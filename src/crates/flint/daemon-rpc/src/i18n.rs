//! Internationalization (i18n) JSON-RPC command pack backed by `app.language`
//! in [`crate::config::ConfigStore`].
//!
//! Matches `src/web-ui/src/infrastructure/api/service-api/I18nAPI.ts` (`i18n_*`
//! commands) and also exposes convenience aliases (`get_i18n_config`,
//! `set_i18n_language`, `get_available_languages`).

use crate::config::{unwrap_request, ConfigStore};
use crate::{DaemonEventBus, DaemonRouter};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

pub const DEFAULT_LOCALE: &str = "zh-CN";
pub const DEFAULT_FALLBACK_LOCALE: &str = "en-US";
const APP_LANGUAGE_CONFIG_PATH: &str = "app.language";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocaleMetadataDto {
    pub id: &'static str,
    pub name: &'static str,
    pub english_name: &'static str,
    pub native_name: &'static str,
    pub rtl: bool,
}

const SUPPORTED_LOCALES: &[LocaleMetadataDto] = &[
    LocaleMetadataDto {
        id: "zh-CN",
        name: "简体中文",
        english_name: "Simplified Chinese",
        native_name: "简体中文",
        rtl: false,
    },
    LocaleMetadataDto {
        id: "en-US",
        name: "English",
        english_name: "English (US)",
        native_name: "English",
        rtl: false,
    },
    LocaleMetadataDto {
        id: "zh-TW",
        name: "繁體中文",
        english_name: "Traditional Chinese",
        native_name: "繁體中文",
        rtl: false,
    },
];

/// Resolves a locale tag or alias (case-insensitive, `-` or `_`) to a canonical
/// supported locale ID (`zh-CN`, `en-US`, `zh-TW`).
pub fn resolve_supported_locale(input: &str) -> Option<&'static str> {
    let normalized = input.trim().replace('_', "-").to_ascii_lowercase();
    match normalized.as_str() {
        "zh-cn" | "zh" | "zh-hans" => Some("zh-CN"),
        "en-us" | "en" => Some("en-US"),
        "zh-tw" | "zh-hant" | "zh-hk" | "zh-mo" => Some("zh-TW"),
        _ => None,
    }
}

pub fn supported_languages() -> Vec<LocaleMetadataDto> {
    SUPPORTED_LOCALES.to_vec()
}

async fn current_language_from_store(store: &ConfigStore) -> String {
    match store.get_path(Some(APP_LANGUAGE_CONFIG_PATH)).await {
        Ok(Value::String(raw)) => resolve_supported_locale(&raw)
            .unwrap_or(DEFAULT_LOCALE)
            .to_string(),
        _ => DEFAULT_LOCALE.to_string(),
    }
}

async fn build_i18n_config(store: &ConfigStore) -> Value {
    let current_language = current_language_from_store(store).await;
    let fallback_language = match store.get_path(Some("app.i18n.fallbackLanguage")).await {
        Ok(Value::String(raw)) => resolve_supported_locale(&raw)
            .unwrap_or(DEFAULT_FALLBACK_LOCALE)
            .to_string(),
        _ => DEFAULT_FALLBACK_LOCALE.to_string(),
    };
    let auto_detect = match store.get_path(Some("app.i18n.autoDetect")).await {
        Ok(Value::Bool(flag)) => flag,
        _ => false,
    };

    serde_json::json!({
        "currentLanguage": current_language,
        "fallbackLanguage": fallback_language,
        "autoDetect": auto_detect,
    })
}

async fn handle_set_language(
    store: &ConfigStore,
    params: &Value,
    events: &DaemonEventBus,
) -> Result<Value, String> {
    let req = unwrap_request(params);
    let raw_language = req
        .get("language")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing 'language' parameter".to_string())?;
    let canonical = resolve_supported_locale(raw_language)
        .ok_or_else(|| format!("Unsupported language: {raw_language}"))?;
    store
        .set_path(
            APP_LANGUAGE_CONFIG_PATH,
            Value::String(canonical.to_string()),
            events,
        )
        .await?;
    Ok(Value::String(format!("Language switched to: {canonical}")))
}

async fn handle_set_config(
    store: &ConfigStore,
    params: &Value,
    events: &DaemonEventBus,
) -> Result<Value, String> {
    let cfg = params
        .get("config")
        .filter(|v| v.is_object())
        .unwrap_or_else(|| unwrap_request(params));

    let mut changed = false;
    if let Some(raw_language) = cfg.get("currentLanguage").and_then(Value::as_str) {
        let canonical = resolve_supported_locale(raw_language)
            .ok_or_else(|| format!("Unsupported language: {raw_language}"))?;
        store
            .set_path(
                APP_LANGUAGE_CONFIG_PATH,
                Value::String(canonical.to_string()),
                events,
            )
            .await?;
        changed = true;
    }

    if let Some(raw_fallback) = cfg.get("fallbackLanguage").and_then(Value::as_str) {
        let canonical = resolve_supported_locale(raw_fallback)
            .ok_or_else(|| format!("Unsupported language: {raw_fallback}"))?;
        store
            .set_path(
                "app.i18n.fallbackLanguage",
                Value::String(canonical.to_string()),
                events,
            )
            .await?;
        changed = true;
    }

    if let Some(auto_detect) = cfg.get("autoDetect").and_then(Value::as_bool) {
        store
            .set_path("app.i18n.autoDetect", Value::Bool(auto_detect), events)
            .await?;
        changed = true;
    }

    if changed {
        Ok(Value::String("i18n config saved".to_string()))
    } else {
        Ok(Value::String(
            "i18n config saved (no language change)".to_string(),
        ))
    }
}

/// Registers i18n JSON-RPC commands matching `I18nAPI.ts` (`i18n_get_current_language`,
/// `i18n_set_language`, `i18n_get_supported_languages`, `i18n_get_config`, `i18n_set_config`)
/// plus aliases (`get_i18n_config`, `set_i18n_language`, `get_available_languages`).
pub fn register_i18n_commands(router: &mut DaemonRouter, store: Arc<ConfigStore>) {
    {
        let store = Arc::clone(&store);
        router.register("i18n_get_current_language", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(Value::String(current_language_from_store(&store).await)) }
        });
    }

    for cmd in ["i18n_set_language", "set_i18n_language"] {
        let store = Arc::clone(&store);
        router.register(cmd, move |params, events| {
            let store = Arc::clone(&store);
            async move { handle_set_language(&store, &params, &events).await }
        });
    }

    for cmd in ["i18n_get_supported_languages", "get_available_languages"] {
        router.register(cmd, |_params, _events| async move {
            serde_json::to_value(supported_languages())
                .map_err(|err| format!("Failed to serialize supported languages: {err}"))
        });
    }

    for cmd in ["i18n_get_config", "get_i18n_config"] {
        let store = Arc::clone(&store);
        router.register(cmd, move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(build_i18n_config(&store).await) }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("i18n_set_config", move |params, events| {
            let store = Arc::clone(&store);
            async move { handle_set_config(&store, &params, &events).await }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_config_path(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-i18n-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("config").join("app.json")
    }

    #[tokio::test]
    async fn i18n_commands_read_write_app_language_and_validate_locales() {
        let path = fresh_config_path("roundtrip");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_i18n_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // Default config before any write.
        let initial = router
            .dispatch("i18n_get_config", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(
            initial.result,
            Some(serde_json::json!({
                "currentLanguage": "zh-CN",
                "fallbackLanguage": "en-US",
                "autoDetect": false
            }))
        );

        // Alias `get_i18n_config` matches identically.
        let alias = router
            .dispatch("get_i18n_config", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(alias.result, initial.result);

        // Supported languages match I18nAPI.ts contract.
        let langs = router
            .dispatch(
                "i18n_get_supported_languages",
                serde_json::json!({}),
                events.clone(),
            )
            .await;
        let lang_arr = langs.result.unwrap();
        let items = lang_arr.as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["id"], "zh-CN");
        assert_eq!(items[1]["id"], "en-US");
        assert_eq!(items[2]["id"], "zh-TW");

        // Switch language via `i18n_set_language` (and alias normalization `en` -> `en-US`).
        let set_resp = router
            .dispatch(
                "i18n_set_language",
                serde_json::json!({ "request": { "language": "en" } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            set_resp.result,
            Some(Value::String("Language switched to: en-US".to_string()))
        );
        assert_eq!(
            store.get_path(Some("app.language")).await.unwrap(),
            Value::String("en-US".to_string())
        );

        let cur = router
            .dispatch(
                "i18n_get_current_language",
                serde_json::json!({}),
                events.clone(),
            )
            .await;
        assert_eq!(cur.result, Some(Value::String("en-US".to_string())));

        // Switch via alias `set_i18n_language` to `zh-TW`.
        let alias_set = router
            .dispatch(
                "set_i18n_language",
                serde_json::json!({ "request": { "language": "zh-TW" } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            alias_set.result,
            Some(Value::String("Language switched to: zh-TW".to_string()))
        );

        // Reject unsupported language.
        let bad = router
            .dispatch(
                "i18n_set_language",
                serde_json::json!({ "request": { "language": "xx-YY" } }),
                events,
            )
            .await;
        assert!(bad
            .error
            .as_ref()
            .unwrap()
            .message
            .contains("Unsupported language"));

        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }
}
