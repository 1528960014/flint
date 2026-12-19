//! MCP primitives for Memory 2.0: `memory_search`, `memory_remember`,
//! `memory_forget`.
//!
//! The tool layer is a thin adapter over [`MemoryEngine`]. Schemas are declared
//! here so the host can register them without duplicating descriptions, and the
//! handler accepts the snake_case argument names that MCP clients send.
//!
//! [`MemoryEngine`]: crate::engine::MemoryEngine

use serde_json::{json, Value};

use crate::engine::MemoryEngine;
use crate::error::{MemoryError, MemoryResult};
use crate::types::{
    MemoryDurability, MemoryRememberRequest, MemoryScope, MemorySearchRequest,
};

pub const TOOL_MEMORY_SEARCH: &str = "memory_search";
pub const TOOL_MEMORY_REMEMBER: &str = "memory_remember";
pub const TOOL_MEMORY_FORGET: &str = "memory_forget";

#[derive(Debug, Clone)]
pub struct MemoryToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

pub fn tool_specs() -> Vec<MemoryToolSpec> {
    vec![
        MemoryToolSpec {
            name: TOOL_MEMORY_SEARCH,
            description: "Search persistent memory across the global, project, assistant, and \
                         session scopes. Use this before assuming a user preference or a project \
                         rule. Results are keyword-ranked, with semantic ranking when the user \
                         enabled cloud embeddings.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "What to look for. Include concrete nouns; CJK and Latin text are both supported."
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["global", "project", "assistant", "session", "room"],
                        "description": "Restrict the search to one memory scope. Omit to search every configured scope."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "description": "Maximum number of memories to return. Defaults to 8."
                    },
                    "include_superseded": {
                        "type": "boolean",
                        "description": "Include replaced memories for history. Defaults to false."
                    },
                    "durability": {
                        "type": "string",
                        "enum": ["evergreen", "episodic"],
                        "description": "Only return memories with this durability tier."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        MemoryToolSpec {
            name: TOOL_MEMORY_REMEMBER,
            description: "Persist a durable user preference, project rule, or decision to memory. \
                         Use this only when the fact will matter in a future session. Never store \
                         secrets, tokens, or transient task state.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "The fact to remember, written as a complete statement."
                    },
                    "title": {
                        "type": "string",
                        "description": "Short label. Derived from text when omitted."
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["global", "project", "assistant", "session", "room"],
                        "description": "Where to store the fact. Defaults to the project scope when a workspace is attached, otherwise global (or room when room-isolated)."
                    },
                    "durability": {
                        "type": "string",
                        "enum": ["evergreen", "episodic"],
                        "description": "evergreen for stable rules and preferences; episodic for observations tied to one task. Defaults to evergreen."
                    },
                    "tags": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional lowercase tags."
                    },
                    "pinned": {
                        "type": "boolean",
                        "description": "Pin the memory above unrelated entries in summaries."
                    },
                    "topic": {
                        "type": "string",
                        "description": "Optional topic file name, for example 'build' or 'testing'."
                    },
                    "supersedes": {
                        "type": "string",
                        "description": "Id of an existing memory this fact replaces. The old entry is kept as history."
                    }
                },
                "required": ["text"],
                "additionalProperties": false
            }),
        },
        MemoryToolSpec {
            name: TOOL_MEMORY_FORGET,
            description: "Delete a memory by id. Use when the user asks to forget something or \
                         when a remembered fact is wrong. The deletion is idempotent.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "Id of the memory entry to delete."
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
    ]
}

/// Canonicalize known aliases for this tool before validation. A present
/// canonical key wins (even if invalid); otherwise the first alias wins.
/// Leave unrelated keys and non-object inputs for the normal validator.
pub fn normalize_tool_arguments(name: &str, args: &mut Value) {
    if let Some(raw) = args.as_str() {
        let trimmed = raw.trim();
        if trimmed.starts_with('{') {
            if let Ok(parsed @ Value::Object(_)) = serde_json::from_str::<Value>(trimmed) {
                *args = parsed;
            }
        }
    }
    let Some(object) = args.as_object_mut() else {
        return;
    };
    let (canonical, aliases): (&str, &[&str]) = match name {
        TOOL_MEMORY_SEARCH => ("limit", &["top_k", "topK"]),
        TOOL_MEMORY_REMEMBER => ("text", &["content", "body", "fact", "memory"]),
        _ => return,
    };
    for &alias in aliases {
        if let Some(value) = object.remove(alias) {
            object.entry(canonical).or_insert(value);
        }
    }
    // Normalize common model-written `scope: "workspace"` alias to `"project"`.
    if let Some(Value::String(scope)) = object.get("scope") {
        if scope.trim().eq_ignore_ascii_case("workspace") {
            object.insert("scope".to_string(), Value::String("project".to_string()));
        }
    }
    // Accept single-element `scopes: ["global"]` on search when `scope` is absent.
    if name == TOOL_MEMORY_SEARCH && !object.contains_key("scope") {
        let single_scope = object.get("scopes").and_then(|v| {
            let arr = v.as_array()?;
            if arr.len() != 1 {
                return None;
            }
            let s = arr[0].as_str()?.trim();
            Some(if s.eq_ignore_ascii_case("workspace") {
                "project".to_string()
            } else {
                s.to_string()
            })
        });
        if let Some(normalized) = single_scope {
            object.remove("scopes");
            object.insert("scope".to_string(), Value::String(normalized));
        }
    }
}

/// Dispatch a tool call. Unknown tools and malformed arguments are errors, not
/// silent successes, so the model can correct itself.
pub async fn handle_tool_call(
    engine: &MemoryEngine,
    name: &str,
    arguments: &Value,
) -> MemoryResult<Value> {
    let mut arguments = arguments.clone();
    normalize_tool_arguments(name, &mut arguments);
    match name {
        TOOL_MEMORY_SEARCH => {
            let request = parse_search(&arguments)?;
            let response = engine.search(request).await?;
            Ok(serde_json::to_value(response)?)
        }
        TOOL_MEMORY_REMEMBER => {
            let request = parse_remember(&arguments)?;
            let is_supersede = request
                .supersedes
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
            let duplicate_hint = if !is_supersede {
                engine
                    .find_near_duplicate_hint(&request.text, request.scope, None)
                    .await
                    .ok()
                    .flatten()
            } else {
                None
            };
            let entry = engine.remember(request).await?;
            let mut payload = json!({
                "ok": true,
                "entry": entry,
            });
            if let Some(hint) = duplicate_hint {
                payload["near_duplicate_warning"] = serde_json::to_value(hint)?;
            }
            Ok(payload)
        }
        TOOL_MEMORY_FORGET => {
            ensure_known_keys(&arguments, &["id"])?;
            let id = required_str(&arguments, "id")?;
            let forgotten = engine.forget(&id).await?;
            Ok(json!({
                "ok": true,
                "forgotten": forgotten,
            }))
        }
        other => Err(MemoryError::InvalidEntry(format!(
            "unknown memory tool: {other}"
        ))),
    }
}

fn parse_search(arguments: &Value) -> MemoryResult<MemorySearchRequest> {
    ensure_known_keys(
        arguments,
        &[
            "query",
            "scope",
            "limit",
            "include_superseded",
            "durability",
        ],
    )?;
    let query = required_str(arguments, "query")?;
    if query.trim().is_empty() {
        return Err(MemoryError::InvalidEntry(
            "memory_search requires a non-empty query".to_string(),
        ));
    }
    let scope =
        match optional_str(arguments, "scope")? {
            Some(scope) => Some(MemoryScope::parse(&scope).ok_or_else(|| {
                MemoryError::InvalidEntry(format!("unknown memory scope: {scope}"))
            })?),
            None => None,
        };
    let limit = optional_limit(arguments, "limit")?;
    let include_superseded = optional_bool(arguments, "include_superseded")?;
    let durability = match optional_str(arguments, "durability")? {
        Some(value) => Some(MemoryDurability::parse(&value).ok_or_else(|| {
            MemoryError::InvalidEntry(format!("unknown durability tier: {value}"))
        })?),
        None => None,
    };
    Ok(MemorySearchRequest {
        query,
        scope,
        limit,
        include_superseded,
        durability,
        track_access: Some(true),
    })
}

fn parse_remember(arguments: &Value) -> MemoryResult<MemoryRememberRequest> {
    ensure_known_keys(
        arguments,
        &[
            "text",
            "title",
            "scope",
            "durability",
            "tags",
            "pinned",
            "topic",
            "supersedes",
        ],
    )?;
    let text = required_str(arguments, "text")?;
    let scope =
        match optional_str(arguments, "scope")? {
            Some(scope) => Some(MemoryScope::parse(&scope).ok_or_else(|| {
                MemoryError::InvalidEntry(format!("unknown memory scope: {scope}"))
            })?),
            None => None,
        };
    let durability = match optional_str(arguments, "durability")? {
        Some(value) => Some(MemoryDurability::parse(&value).ok_or_else(|| {
            MemoryError::InvalidEntry(format!("unknown durability tier: {value}"))
        })?),
        None => None,
    };
    let tags = match arguments.get("tags") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                value.as_str().map(str::to_string).ok_or_else(|| {
                    MemoryError::InvalidEntry(
                        "argument tags must be an array of strings".to_string(),
                    )
                })
            })
            .collect::<MemoryResult<Vec<_>>>()?,
        Some(_) => {
            return Err(MemoryError::InvalidEntry(
                "argument tags must be an array of strings".to_string(),
            ));
        }
    };
    Ok(MemoryRememberRequest {
        text,
        title: optional_str(arguments, "title")?,
        scope,
        durability,
        tags,
        pinned: optional_bool(arguments, "pinned")?.unwrap_or(false),
        topic: optional_str(arguments, "topic")?,
        // Imports are the only read-only source. A model must not be able to
        // label its own entry as imported, so the tool schema exposes no source.
        source: None,
        supersedes: optional_str(arguments, "supersedes")?,
    })
}

fn optional_bool(arguments: &Value, key: &str) -> MemoryResult<Option<bool>> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(MemoryError::InvalidEntry(format!(
            "argument {key} must be a boolean"
        ))),
    }
}

fn optional_limit(arguments: &Value, key: &str) -> MemoryResult<Option<usize>> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let limit = value.as_u64().ok_or_else(|| {
                MemoryError::InvalidEntry(format!("argument {key} must be an integer"))
            })?;
            if !(1..=50).contains(&limit) {
                return Err(MemoryError::InvalidEntry(format!(
                    "argument {key} must be between 1 and 50"
                )));
            }
            usize::try_from(limit)
                .map(Some)
                .map_err(|_| MemoryError::InvalidEntry(format!("argument {key} is out of range")))
        }
    }
}

fn ensure_known_keys(arguments: &Value, allowed: &[&str]) -> MemoryResult<()> {
    let Some(object) = arguments.as_object() else {
        return Err(MemoryError::InvalidEntry(
            "memory tool arguments must be a JSON object".to_string(),
        ));
    };
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        let hint = match key.as_str() {
            "queries" => " (use singular `query` string)",
            "scopes" => " (use singular `scope`: global, assistant, or project)",
            "importance" => " (use `durability`: evergreen, volatile, or ephemeral)",
            "entry" => " (pass fields at the top level instead of nesting under `entry`)",
            _ => "",
        };
        return Err(MemoryError::InvalidEntry(format!(
            "unknown memory tool argument: {key}{hint}"
        )));
    }
    Ok(())
}

fn required_str(arguments: &Value, key: &str) -> MemoryResult<String> {
    match arguments.get(key).and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => Ok(value.to_string()),
        _ => Err(MemoryError::InvalidEntry(format!(
            "missing required string argument: {key}"
        ))),
    }
}

fn optional_str(arguments: &Value, key: &str) -> MemoryResult<Option<String>> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(MemoryError::InvalidEntry(format!(
            "argument {key} must be a string"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{InMemorySecretStore, MemoryRoots};
    use std::sync::Arc;

    #[test]
    fn memory_argument_aliases_are_tool_specific_and_prefer_canonical_keys() {
        for (tool, canonical, aliases) in [
            (TOOL_MEMORY_SEARCH, "limit", &["top_k", "topK"][..]),
            (
                TOOL_MEMORY_REMEMBER,
                "text",
                &["content", "body", "fact", "memory"][..],
            ),
        ] {
            for &alias in aliases {
                let mut args = json!({(alias): "legacy", "extra": true});
                normalize_tool_arguments(tool, &mut args);
                assert_eq!(args, json!({(canonical): "legacy", "extra": true}));
            }

            let mut aliases_only = json!({});
            for &alias in aliases.iter().rev() {
                aliases_only[alias] = json!(alias);
            }
            let mut with_canonical = aliases_only.clone();
            with_canonical[canonical] = Value::Null;
            normalize_tool_arguments(tool, &mut aliases_only);
            normalize_tool_arguments(tool, &mut with_canonical);
            assert_eq!(aliases_only, json!({(canonical): aliases[0]}));
            assert_eq!(with_canonical, json!({(canonical): null}));
        }

        for (tool, input) in [
            (TOOL_MEMORY_SEARCH, json!({"content": "not a search alias"})),
            (TOOL_MEMORY_REMEMBER, json!({"topK": 3})),
            (TOOL_MEMORY_FORGET, json!({"body": "not an id"})),
            ("item_add", json!({"body": "unchanged"})),
            (TOOL_MEMORY_REMEMBER, json!(["not an object"])),
        ] {
            let mut args = input.clone();
            normalize_tool_arguments(tool, &mut args);
            assert_eq!(args, input);
        }
    }

    #[tokio::test]
    async fn memory_argument_aliases_reach_the_core_parser() {
        let dir = tempfile::tempdir().unwrap();
        let engine = MemoryEngine::open_with_secrets(
            MemoryRoots::new(dir.path().join("memory")).with_project(
                dir.path().join("project-memory"),
                dir.path().join("project"),
            ),
            Arc::new(InMemorySecretStore::new()),
        )
        .unwrap();
        let saved = handle_tool_call(
            &engine,
            TOOL_MEMORY_REMEMBER,
            &json!({"content": "Release builds use signed artifacts."}),
        )
        .await
        .unwrap();
        assert_eq!(
            saved["entry"]["text"],
            "Release builds use signed artifacts."
        );

        let found = handle_tool_call(
            &engine,
            TOOL_MEMORY_SEARCH,
            &json!({"query": "release", "top_k": 1}),
        )
        .await
        .unwrap();
        assert_eq!(found["hits"][0]["entry"]["id"], saved["entry"]["id"]);

        for (args, expected_error) in [
            (json!({"query": "release", "topK": 0}), "between 1 and 50"),
            (
                json!({"query": "release", "top_k": 1, "extra": 2}),
                "unknown memory tool argument: extra",
            ),
        ] {
            let err = handle_tool_call(&engine, TOOL_MEMORY_SEARCH, &args)
                .await
                .unwrap_err();
            assert!(err.to_string().contains(expected_error), "{err}");
        }
    }

    #[tokio::test]
    async fn memory_tools_tolerate_stringified_json_workspace_scope_and_give_clear_hints() {
        let dir = tempfile::tempdir().unwrap();
        let engine = MemoryEngine::open_with_secrets(
            MemoryRoots::new(dir.path().join("memory")).with_project(
                dir.path().join("project-memory"),
                dir.path().join("project"),
            ),
            Arc::new(InMemorySecretStore::new()),
        )
        .unwrap();

        let saved = handle_tool_call(
            &engine,
            TOOL_MEMORY_REMEMBER,
            &json!(r#"{"text":"Tolerance check fact","scope":"workspace"}"#),
        )
        .await
        .unwrap();
        assert_eq!(saved["entry"]["text"], "Tolerance check fact");

        let found = handle_tool_call(
            &engine,
            TOOL_MEMORY_SEARCH,
            &json!({"query": "Tolerance", "scopes": ["global"]}),
        )
        .await
        .unwrap();
        assert!(found["hits"].is_array());

        let err_queries = handle_tool_call(
            &engine,
            TOOL_MEMORY_SEARCH,
            &json!({"queries": ["a"]}),
        )
        .await
        .unwrap_err();
        assert!(err_queries.to_string().contains("singular `query`"), "{err_queries}");

        let err_imp = handle_tool_call(
            &engine,
            TOOL_MEMORY_REMEMBER,
            &json!({"text": "x", "importance": "high"}),
        )
        .await
        .unwrap_err();
        assert!(err_imp.to_string().contains("durability"), "{err_imp}");
    }
}
