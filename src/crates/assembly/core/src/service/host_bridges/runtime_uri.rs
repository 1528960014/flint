//! Pure runtime URI parser (`openbitfun://runtime/<workspace_scope>/<relative_path>`) lifted
//! out of legacy `openbitfun_agent_tools` / `agentic::tools::workspace_paths`.

use crate::util::errors::{OpenBitFunError, OpenBitFunResult};

pub const OPENBITFUN_RUNTIME_URI_PREFIX: &str = "openbitfun://runtime/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedOpenBitFunRuntimeUri {
    pub workspace_scope: String,
    pub relative_path: String,
}

pub fn is_openbitfun_runtime_uri(path: &str) -> bool {
    path.trim().starts_with(OPENBITFUN_RUNTIME_URI_PREFIX)
}

pub fn normalize_runtime_relative_path(relative_path: &str) -> OpenBitFunResult<String> {
    let normalized_slashes = relative_path.trim().replace('\\', "/");
    if normalized_slashes.is_empty() {
        return Err(OpenBitFunError::tool(
            "Runtime artifact path cannot be empty".to_string(),
        ));
    }
    let mut parts = Vec::new();
    for segment in normalized_slashes.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(OpenBitFunError::tool(
                "Runtime artifact path cannot escape root".to_string(),
            ));
        }
        parts.push(segment);
    }
    if parts.is_empty() {
        return Err(OpenBitFunError::tool(
            "Runtime artifact path cannot be empty".to_string(),
        ));
    }
    Ok(parts.join("/"))
}

pub fn parse_openbitfun_runtime_uri(path: &str) -> OpenBitFunResult<ParsedOpenBitFunRuntimeUri> {
    let trimmed = path.trim();
    let suffix = trimmed
        .strip_prefix(OPENBITFUN_RUNTIME_URI_PREFIX)
        .ok_or_else(|| OpenBitFunError::tool(format!("Unsupported runtime URI: {trimmed}")))?;

    let mut parts = suffix.splitn(2, '/');
    let workspace_scope = parts
        .next()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| OpenBitFunError::tool("Missing runtime URI workspace scope".to_string()))?
        .to_string();
    let relative_path = parts
        .next()
        .ok_or_else(|| OpenBitFunError::tool("Missing runtime URI artifact path".to_string()))?;

    Ok(ParsedOpenBitFunRuntimeUri {
        workspace_scope,
        relative_path: normalize_runtime_relative_path(relative_path)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_runtime_uri_and_rejects_traversal() {
        assert!(is_openbitfun_runtime_uri("openbitfun://runtime/ws-1/a/b.png"));
        let parsed = parse_openbitfun_runtime_uri("openbitfun://runtime/ws-1/artifacts/fig.svg")
            .expect("valid uri");
        assert_eq!(parsed.workspace_scope, "ws-1");
        assert_eq!(parsed.relative_path, "artifacts/fig.svg");
        assert!(parse_openbitfun_runtime_uri("openbitfun://runtime/ws-1/../secret").is_err());
    }
}
