//! MCP config service data helpers.

use crate::mcp::server::MCPServerConfig;
use log::warn;
use std::collections::{BTreeMap, HashMap};

const AUTHORIZATION_KEYS: [&str; 3] = ["Authorization", "authorization", "AUTHORIZATION"];

fn config_signature(config: &MCPServerConfig) -> String {
    let env: BTreeMap<_, _> = config.env.clone().into_iter().collect();
    let headers: BTreeMap<_, _> = config.headers.clone().into_iter().collect();
    serde_json::json!({
        "serverType": config.server_type,
        "transport": config.resolved_transport().as_str(),
        "command": config.command,
        "args": config.args,
        "env": env,
        "headers": headers,
        "url": config.url,
        "oauth": config.oauth,
        "oauthEnabled": config.remote_oauth_enabled(),
        "xaa": config.xaa,
    })
    .to_string()
}

fn precedence(location: super::ConfigLocation) -> u8 {
    match location {
        super::ConfigLocation::BuiltIn => 0,
        super::ConfigLocation::User => 1,
        super::ConfigLocation::Project => 2,
    }
}

pub fn merge_mcp_server_config_source(
    merged: &mut Vec<MCPServerConfig>,
    source: Vec<MCPServerConfig>,
    signature_index: &mut HashMap<String, usize>,
    id_index: &mut HashMap<String, usize>,
) {
    for config in source {
        let config_id = config.id.clone();
        let signature = config_signature(&config);

        if let Some(existing_index) = id_index.get(&config_id).copied() {
            let previous = &merged[existing_index];
            warn!(
                "Overriding MCP config by id: id={} previous_location={:?} new_location={:?}",
                config_id, previous.location, config.location
            );

            let previous_signature = config_signature(previous);
            merged[existing_index] = config;
            signature_index.remove(&previous_signature);
            signature_index.insert(signature, existing_index);
            continue;
        }

        if let Some(existing_index) = signature_index.get(&signature).copied() {
            let previous = &merged[existing_index];
            if precedence(previous.location) <= precedence(config.location) {
                warn!(
                    "Deduplicating MCP config by content signature: previous_id={} previous_location={:?} replacement_id={} replacement_location={:?}",
                    previous.id, previous.location, config_id, config.location
                );

                id_index.remove(&previous.id);
                merged[existing_index] = config;
                id_index.insert(config_id, existing_index);
                signature_index.insert(signature, existing_index);
            }
            continue;
        }

        let next_index = merged.len();
        signature_index.insert(signature, next_index);
        id_index.insert(config_id, next_index);
        merged.push(config);
    }
}

pub fn merge_mcp_server_config_sources<I>(sources: I) -> Vec<MCPServerConfig>
where
    I: IntoIterator<Item = Vec<MCPServerConfig>>,
{
    let mut configs = Vec::new();
    let mut signature_index = HashMap::new();
    let mut id_index = HashMap::new();

    for source in sources {
        merge_mcp_server_config_source(&mut configs, source, &mut signature_index, &mut id_index);
    }

    configs
}

pub fn parse_mcp_config_array(
    servers: &[serde_json::Value],
    location: super::ConfigLocation,
) -> Vec<MCPServerConfig> {
    servers
        .iter()
        .filter_map(
            |value| match serde_json::from_value::<MCPServerConfig>(value.clone()) {
                Ok(mut config) => {
                    config.location = location;
                    Some(config)
                }
                Err(e) => {
                    warn!(
                        "Failed to parse MCP config item at {:?} scope: {}",
                        location, e
                    );
                    None
                }
            },
        )
        .collect()
}

const AUTH_SCHEME_PREFIXES: [&str; 5] = ["bearer", "token", "apikey", "api-key", "basic"];

const EXACT_PLACEHOLDER_TOKENS: [&str; 42] = [
    "your_api_key",
    "your_token",
    "your_access_token",
    "your_auth_token",
    "your_bearer_token",
    "your_secret",
    "your_secret_key",
    "your_key",
    "your_pat",
    "my_api_key",
    "my_token",
    "api_key",
    "apikey",
    "access_token",
    "auth_token",
    "bearer_token",
    "token",
    "secret",
    "secret_key",
    "placeholder",
    "changeme",
    "change_me",
    "replace_me",
    "replace_this",
    "replace_with_token",
    "replace_with_your_token",
    "replace_with_api_key",
    "insert_token",
    "insert_api_key",
    "paste_token",
    "paste_your_token",
    "enter_token",
    "enter_api_key",
    "example",
    "example_token",
    "example_api_key",
    "sample_token",
    "sample_api_key",
    "dummy",
    "dummy_token",
    "dummy_key",
    "redacted",
];

const PLACEHOLDER_TOKEN_PREFIXES: [&str; 12] = [
    "your_",
    "placeholder_",
    "replace_me_",
    "replace_with_",
    "insert_your_",
    "paste_your_",
    "enter_your_",
    "example_",
    "sample_",
    "dummy_",
    "fake_",
    "todo_",
];

fn extract_authorization_credential(trimmed: &str) -> &str {
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let first = parts.next().unwrap_or("");
    let rest = parts.next().map(str::trim).unwrap_or("");

    if AUTH_SCHEME_PREFIXES
        .iter()
        .any(|scheme| first.eq_ignore_ascii_case(scheme))
    {
        rest
    } else {
        trimmed
    }
}

fn is_repeated_mask_or_dummy_chars(value: &str) -> bool {
    if value.len() < 3 {
        return false;
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let lower_first = first.to_ascii_lowercase();
    matches!(lower_first, 'x' | '*' | '.' | '0' | '?')
        && chars.all(|ch| ch.to_ascii_lowercase() == lower_first)
}

/// Returns `true` when an `Authorization` header value is empty, scheme-only,
/// or an obvious documentation/template placeholder (e.g. `Bearer YOUR_API_KEY`,
/// `Bearer <token>`, `Bearer xxx`, `Bearer ${API_KEY}`).
pub fn is_placeholder_mcp_authorization_value(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return true;
    }

    let credential = extract_authorization_credential(trimmed)
        .trim()
        .trim_matches(|ch| matches!(ch, '"' | '\'' | '`'))
        .trim();
    if credential.is_empty() {
        return true;
    }

    if (credential.starts_with('<') && credential.ends_with('>'))
        || (credential.starts_with("${") && credential.ends_with('}'))
        || (credential.starts_with("{{") && credential.ends_with("}}"))
        || (credential.starts_with('[') && credential.ends_with(']'))
        || (credential.len() >= 3 && credential.starts_with('%') && credential.ends_with('%'))
    {
        return true;
    }

    if is_repeated_mask_or_dummy_chars(credential) {
        return true;
    }

    if let Some((_, suffix)) = credential.rsplit_once(['-', '_']) {
        if is_repeated_mask_or_dummy_chars(suffix) {
            return true;
        }
    }

    let normalized: String = credential
        .to_ascii_lowercase()
        .chars()
        .map(|ch| {
            if ch == '-' || ch.is_whitespace() {
                '_'
            } else {
                ch
            }
        })
        .collect();

    if matches!(
        normalized.as_str(),
        "todo" | "tbd" | "none" | "null" | "undefined" | "fake_token" | "fake_key"
    ) {
        return true;
    }

    EXACT_PLACEHOLDER_TOKENS.contains(&normalized.as_str())
        || PLACEHOLDER_TOKEN_PREFIXES
            .iter()
            .any(|prefix| normalized.starts_with(prefix))
}

pub fn normalize_mcp_authorization_value(value: &str) -> Option<String> {
    if is_placeholder_mcp_authorization_value(value) {
        return None;
    }

    let trimmed = value.trim();
    if trimmed.to_ascii_lowercase().starts_with("bearer ") || trimmed.contains(char::is_whitespace)
    {
        return Some(trimmed.to_string());
    }

    Some(format!("Bearer {}", trimmed))
}

fn authorization_from_map(map: &HashMap<String, String>) -> Option<String> {
    AUTHORIZATION_KEYS
        .iter()
        .find_map(|key| map.get(*key))
        .and_then(|value| normalize_mcp_authorization_value(value))
}

pub fn remove_mcp_authorization_keys(map: &mut HashMap<String, String>) {
    for key in AUTHORIZATION_KEYS {
        map.remove(key);
    }
}

pub fn get_mcp_remote_authorization_value(config: &MCPServerConfig) -> Option<String> {
    authorization_from_map(&config.headers)
}

pub fn get_mcp_remote_authorization_source(config: &MCPServerConfig) -> Option<&'static str> {
    if authorization_from_map(&config.headers).is_some() {
        Some("headers")
    } else {
        None
    }
}

pub fn has_mcp_remote_authorization(config: &MCPServerConfig) -> bool {
    get_mcp_remote_authorization_value(config).is_some()
}

pub fn has_mcp_remote_oauth(config: &MCPServerConfig) -> bool {
    config.oauth.is_some()
}

pub fn has_mcp_remote_xaa(config: &MCPServerConfig) -> bool {
    config.xaa.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholder_authorization_values_are_treated_as_unset() {
        for placeholder in [
            "",
            "   ",
            "Bearer",
            "Bearer   ",
            "Bearer YOUR_API_KEY",
            "Bearer your-api-key",
            "Bearer <token>",
            "Bearer <YOUR_ACCESS_TOKEN>",
            "Bearer ${MCP_API_KEY}",
            "Bearer {{token}}",
            "Bearer [your-token]",
            "Bearer xxx",
            "Bearer XXXXX",
            "Bearer ***",
            "Bearer ...",
            "Bearer sk-xxxx",
            "Bearer ghp_xxxx",
            "YOUR_TOKEN",
            "placeholder",
            "replace_me",
            "Token <api-key>",
        ] {
            assert!(
                is_placeholder_mcp_authorization_value(placeholder),
                "expected placeholder: {placeholder:?}"
            );
            assert_eq!(
                normalize_mcp_authorization_value(placeholder),
                None,
                "expected None for placeholder: {placeholder:?}"
            );
        }
    }

    #[test]
    fn valid_authorization_values_are_preserved_and_normalized() {
        assert_eq!(
            normalize_mcp_authorization_value("plain-token").as_deref(),
            Some("Bearer plain-token")
        );
        assert_eq!(
            normalize_mcp_authorization_value("Bearer existing").as_deref(),
            Some("Bearer existing")
        );
        assert_eq!(
            normalize_mcp_authorization_value("Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig").as_deref(),
            Some("Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")
        );
        assert_eq!(
            normalize_mcp_authorization_value("sk-live-9876543210abcdef").as_deref(),
            Some("Bearer sk-live-9876543210abcdef")
        );
        assert_eq!(
            normalize_mcp_authorization_value("Token live_secret_abc123").as_deref(),
            Some("Token live_secret_abc123")
        );
    }
}
