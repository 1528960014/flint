//! Shared MCP runtime error contracts.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MCPRuntimeErrorKind {
    Configuration,
    Validation,
    Io,
    Serialization,
    Deserialization,
    Process,
    MCP,
    NotFound,
    NotImplemented,
    Timeout,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MCPRuntimeError {
    kind: MCPRuntimeErrorKind,
    message: String,
}

pub type MCPRuntimeResult<T> = Result<T, MCPRuntimeError>;

impl MCPRuntimeError {
    pub fn new(kind: MCPRuntimeErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn kind(&self) -> MCPRuntimeErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn configuration(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Configuration, message)
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Validation, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Io, message)
    }

    pub fn serialization(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Serialization, message)
    }

    pub fn deserialization(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Deserialization, message)
    }

    pub fn process(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Process, message)
    }

    pub fn mcp(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::MCP, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::NotFound, message)
    }

    pub fn not_implemented(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::NotImplemented, message)
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Timeout, message)
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(MCPRuntimeErrorKind::Other, message)
    }
}

impl fmt::Display for MCPRuntimeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MCPRuntimeError {}

impl From<std::io::Error> for MCPRuntimeError {
    fn from(error: std::io::Error) -> Self {
        Self::io(error.to_string())
    }
}

impl From<serde_json::Error> for MCPRuntimeError {
    fn from(error: serde_json::Error) -> Self {
        Self::serialization(error.to_string())
    }
}

impl From<anyhow::Error> for MCPRuntimeError {
    fn from(error: anyhow::Error) -> Self {
        Self::other(error.to_string())
    }
}

/// Structured classification for MCP remote authorization, session, and OAuth failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MCPAuthErrorCode {
    AuthorizationRequired,
    InvalidToken,
    InsufficientScope,
    SessionExpired,
    OAuthDiscoveryFailed,
    OAuthRegistrationFailed,
    OAuthTokenExchangeFailed,
}

/// Parsed fields from an HTTP `WWW-Authenticate` challenge header (RFC 6750 / RFC 9728).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MCPWwwAuthenticateChallenge {
    pub scheme: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
    pub scope: Option<String>,
    pub realm: Option<String>,
    pub resource_metadata: Option<String>,
}

/// Actionable diagnosis derived from an MCP HTTP challenge or runtime error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MCPAuthErrorDiagnosis {
    pub code: MCPAuthErrorCode,
    pub requires_reauth: bool,
    pub summary: String,
    pub action_hint: String,
    pub required_scope: Option<String>,
    pub detail: Option<String>,
}

impl MCPAuthErrorDiagnosis {
    /// Renders a concise, user-facing message that avoids raw JSON-RPC dumps while
    /// keeping clear auth/re-auth guidance.
    pub fn format_message(&self) -> String {
        let mut parts = vec![self.summary.clone()];
        if let Some(scope) = self.required_scope.as_deref().filter(|s| !s.is_empty()) {
            parts.push(format!("Required scope: {scope}."));
        }
        if let Some(detail) = self.detail.as_deref().filter(|d| !d.is_empty()) {
            if !self
                .summary
                .to_ascii_lowercase()
                .contains(&detail.to_ascii_lowercase())
            {
                parts.push(format!("Details: {detail}."));
            }
        }
        parts.push(self.action_hint.clone());
        parts.join(" ")
    }
}

/// Parses an HTTP `WWW-Authenticate` header (e.g. `Bearer error="invalid_token", error_description="..."`).
pub fn parse_www_authenticate_challenge(header: &str) -> MCPWwwAuthenticateChallenge {
    let trimmed = header.trim();
    if trimmed.is_empty() {
        return MCPWwwAuthenticateChallenge::default();
    }

    let mut challenge = MCPWwwAuthenticateChallenge::default();
    let rest = if let Some(space_idx) = trimmed.find(char::is_whitespace) {
        let candidate_scheme = trimmed[..space_idx].trim();
        if !candidate_scheme.contains('=') {
            challenge.scheme = Some(candidate_scheme.to_string());
            trimmed[space_idx..].trim()
        } else {
            trimmed
        }
    } else if !trimmed.contains('=') {
        challenge.scheme = Some(trimmed.to_string());
        return challenge;
    } else {
        trimmed
    };

    let bytes = rest.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] == b',' || bytes[i].is_ascii_whitespace()) {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }

        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        let key = rest[key_start..i].trim().to_ascii_lowercase();
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        let value = if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            let mut buf = String::new();
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    buf.push(bytes[i + 1] as char);
                    i += 2;
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    buf.push(bytes[i] as char);
                    i += 1;
                }
            }
            buf
        } else {
            let val_start = i;
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            rest[val_start..i].trim().to_string()
        };

        let value = value.trim().to_string();
        if value.is_empty() {
            continue;
        }

        match key.as_str() {
            "error" => challenge.error = Some(value),
            "error_description" => challenge.error_description = Some(value),
            "scope" => challenge.scope = Some(value),
            "realm" => challenge.realm = Some(value),
            "resource_metadata" => challenge.resource_metadata = Some(value),
            _ => {}
        }
    }

    challenge
}

/// Extracts a concise human-readable error detail from a raw JSON-RPC or OAuth JSON error body.
pub fn extract_readable_json_error_detail(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let json_slice = if trimmed.starts_with('{') {
        trimmed
    } else if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if end > start {
            &trimmed[start..=end]
        } else {
            return None;
        }
    } else {
        return None;
    };

    let parsed: serde_json::Value = serde_json::from_str(json_slice).ok()?;

    // OAuth error format: { "error": "...", "error_description": "..." }
    let oauth_err = parsed
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let oauth_desc = parsed
        .get("error_description")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(desc) = oauth_desc {
        return Some(match oauth_err {
            Some(code) => format!("{desc} ({code})"),
            None => desc.to_string(),
        });
    }

    // JSON-RPC error format: { "jsonrpc": "2.0", "error": { "code": ..., "message": "..." } }
    if let Some(err_obj) = parsed.get("error").and_then(|v| v.as_object()) {
        if let Some(msg) = err_obj
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(msg.to_string());
        }
    }

    if let Some(msg) = parsed
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(msg.to_string());
    }

    oauth_err.map(str::to_string)
}

fn clean_detail_snippet(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    if let Some(extracted) = extract_readable_json_error_detail(text) {
        return Some(extracted);
    }
    let single_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.len() > 240 {
        Some(format!("{}...", &single_line[..240]))
    } else {
        Some(single_line)
    }
}

/// Classifies HTTP 401 / 403 / 404 (with session ID) responses from Streamable HTTP MCP servers
/// into structured authorization / re-auth / session-expiry diagnoses.
pub fn diagnose_mcp_http_auth_error(
    status: u16,
    www_authenticate: Option<&str>,
    had_session_id: bool,
    body_snippet: Option<&str>,
) -> Option<MCPAuthErrorDiagnosis> {
    if status == 404 && had_session_id {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::SessionExpired,
            requires_reauth: false,
            summary: "MCP session expired or was terminated by the server (HTTP 404).".to_string(),
            action_hint:
                "Reconnect the server to establish a new MCP session, or re-authorize if credentials also expired."
                    .to_string(),
            required_scope: None,
            detail: clean_detail_snippet(body_snippet),
        });
    }

    if status != 401 && status != 403 {
        return None;
    }

    let challenge = www_authenticate
        .map(parse_www_authenticate_challenge)
        .unwrap_or_default();
    let challenge_error = challenge
        .error
        .as_deref()
        .map(|s| s.to_ascii_lowercase());
    let body_lower = body_snippet.unwrap_or("").to_ascii_lowercase();
    let detail = challenge
        .error_description
        .clone()
        .or_else(|| clean_detail_snippet(body_snippet));

    if challenge_error.as_deref() == Some("invalid_token")
        || body_lower.contains("invalid_token")
        || body_lower.contains("token expired")
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::InvalidToken,
            requires_reauth: true,
            summary: format!(
                "Authorization failed: invalid or expired access token (invalid_token, HTTP {status})."
            ),
            action_hint:
                "Re-authorize via OAuth or update the Bearer token in Remote Auth settings."
                    .to_string(),
            required_scope: challenge.scope,
            detail,
        });
    }

    if challenge_error.as_deref() == Some("insufficient_scope")
        || body_lower.contains("insufficient_scope")
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::InsufficientScope,
            requires_reauth: true,
            summary: format!(
                "Authorization failed: insufficient permissions (insufficient_scope, HTTP {status})."
            ),
            action_hint:
                "Re-authorize with the required OAuth scopes or configure a token with broader permissions."
                    .to_string(),
            required_scope: challenge.scope,
            detail,
        });
    }

    if status == 403 {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::InsufficientScope,
            requires_reauth: true,
            summary: "Authorization forbidden by remote MCP server (HTTP 403).".to_string(),
            action_hint:
                "Verify your account permissions or OAuth scopes, then re-authorize or update the Authorization header."
                    .to_string(),
            required_scope: challenge.scope,
            detail,
        });
    }

    Some(MCPAuthErrorDiagnosis {
        code: MCPAuthErrorCode::AuthorizationRequired,
        requires_reauth: true,
        summary: "Authorization required by remote MCP server (HTTP 401).".to_string(),
        action_hint:
            "Sign in with OAuth or provide a valid Bearer token in Remote Auth settings."
                .to_string(),
        required_scope: challenge.scope,
        detail,
    })
}

/// Classifies raw runtime / transport error strings (including `AuthRequired` challenges
/// and raw JSON-RPC dumps) into a structured `MCPAuthErrorDiagnosis` when applicable.
pub fn diagnose_mcp_error_message(raw_message: &str) -> Option<MCPAuthErrorDiagnosis> {
    let lower = raw_message.to_ascii_lowercase();

    // Extract an embedded WWW-Authenticate challenge if present (e.g. from rmcp AuthRequiredError).
    let www_auth_slice = raw_message
        .find("Bearer ")
        .or_else(|| raw_message.find("bearer "))
        .map(|idx| &raw_message[idx..]);
    let challenge = www_auth_slice
        .map(parse_www_authenticate_challenge)
        .unwrap_or_default();

    let extracted_detail = challenge
        .error_description
        .clone()
        .or_else(|| extract_readable_json_error_detail(raw_message));

    if challenge
        .error
        .as_deref()
        .is_some_and(|e| e.eq_ignore_ascii_case("invalid_token"))
        || lower.contains("invalid_token")
        || lower.contains("invalid token")
        || lower.contains("access token expired")
        || lower.contains("token expired")
        || lower.contains("oauth token refresh failed")
        || lower.contains("token refresh failed")
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::InvalidToken,
            requires_reauth: true,
            summary: "Authorization failed: access token is invalid or expired (invalid_token)."
                .to_string(),
            action_hint:
                "Re-authorize via OAuth or update the Bearer token in Remote Auth settings."
                    .to_string(),
            required_scope: challenge.scope,
            detail: extracted_detail,
        });
    }

    if challenge
        .error
        .as_deref()
        .is_some_and(|e| e.eq_ignore_ascii_case("insufficient_scope"))
        || lower.contains("insufficient_scope")
        || lower.contains("insufficient scope")
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::InsufficientScope,
            requires_reauth: true,
            summary:
                "Authorization failed: token lacks required permissions (insufficient_scope)."
                    .to_string(),
            action_hint:
                "Re-authorize with the required OAuth scopes or configure a token with broader permissions."
                    .to_string(),
            required_scope: challenge.scope,
            detail: extracted_detail,
        });
    }

    if lower.contains("mcp session expired")
        || lower.contains("session expired")
        || lower.contains("session not found")
        || (lower.contains("session") && (lower.contains("404") || lower.contains("not found")))
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::SessionExpired,
            requires_reauth: false,
            summary: "MCP session expired or was closed by the server.".to_string(),
            action_hint:
                "Reconnect the server to establish a new MCP session, or re-authorize if credentials expired."
                    .to_string(),
            required_scope: None,
            detail: extracted_detail,
        });
    }

    if lower.contains("forbidden")
        || lower.contains("status code: 403")
        || lower.contains("http 403")
        || lower.contains(" 403 ")
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::InsufficientScope,
            requires_reauth: true,
            summary: "Authorization forbidden by remote MCP server (HTTP 403).".to_string(),
            action_hint:
                "Verify your account permissions or OAuth scopes, then re-authorize or update the Authorization header."
                    .to_string(),
            required_scope: challenge.scope,
            detail: extracted_detail,
        });
    }

    if lower.contains("auth required")
        || lower.contains("authorization required")
        || lower.contains("authentication required")
        || lower.contains("www-authenticate")
        || lower.contains("unauthorized")
        || lower.contains("status code: 401")
        || lower.contains("http 401")
        || lower.contains(" 401 ")
    {
        return Some(MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::AuthorizationRequired,
            requires_reauth: true,
            summary: "Authorization required by remote MCP server (HTTP 401).".to_string(),
            action_hint:
                "Sign in with OAuth or provide a valid Bearer token in Remote Auth settings."
                    .to_string(),
            required_scope: challenge.scope,
            detail: extracted_detail,
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_www_authenticate_bearer_challenges() {
        let challenge = parse_www_authenticate_challenge(
            r#"Bearer realm="mcp", error="insufficient_scope", error_description="Missing tools:write", scope="mcp:tools tools:write", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource""#,
        );
        assert_eq!(challenge.scheme.as_deref(), Some("Bearer"));
        assert_eq!(challenge.realm.as_deref(), Some("mcp"));
        assert_eq!(challenge.error.as_deref(), Some("insufficient_scope"));
        assert_eq!(
            challenge.error_description.as_deref(),
            Some("Missing tools:write")
        );
        assert_eq!(challenge.scope.as_deref(), Some("mcp:tools tools:write"));
        assert_eq!(
            challenge.resource_metadata.as_deref(),
            Some("https://mcp.example.com/.well-known/oauth-protected-resource")
        );
    }

    #[test]
    fn diagnoses_invalid_token_insufficient_scope_and_expired_session() {
        let invalid = diagnose_mcp_http_auth_error(
            401,
            Some(r#"Bearer error="invalid_token", error_description="JWT expired""#),
            false,
            None,
        )
        .expect("should diagnose invalid_token");
        assert_eq!(invalid.code, MCPAuthErrorCode::InvalidToken);
        assert!(invalid.requires_reauth);
        let msg = invalid.format_message();
        assert!(msg.contains("invalid_token"));
        assert!(msg.contains("JWT expired"));
        assert!(msg.contains("Re-authorize"));

        let scope = diagnose_mcp_http_auth_error(
            403,
            Some(r#"Bearer error="insufficient_scope", scope="mcp:read mcp:write""#),
            false,
            None,
        )
        .expect("should diagnose insufficient_scope");
        assert_eq!(scope.code, MCPAuthErrorCode::InsufficientScope);
        assert!(scope.requires_reauth);
        assert_eq!(scope.required_scope.as_deref(), Some("mcp:read mcp:write"));
        assert!(scope.format_message().contains("Required scope: mcp:read mcp:write"));

        let expired = diagnose_mcp_http_auth_error(
            404,
            None,
            true,
            Some(r#"{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"}}"#),
        )
        .expect("should diagnose expired MCP session");
        assert_eq!(expired.code, MCPAuthErrorCode::SessionExpired);
        let expired_msg = expired.format_message();
        assert!(expired_msg.contains("session expired"));
        assert!(expired_msg.contains("Session not found"));
        assert!(!expired_msg.contains("\"jsonrpc\""));

        // Plain 404 without a session ID is not classified as session expiry.
        assert!(diagnose_mcp_http_auth_error(404, None, false, None).is_none());
    }

    #[test]
    fn diagnoses_raw_json_rpc_and_www_authenticate_error_messages() {
        let diag = diagnose_mcp_error_message(
            r#"Auth required: WWW-Authenticate: Bearer error="invalid_token", error_description="Token revoked""#,
        )
        .expect("should classify invalid_token");
        assert_eq!(diag.code, MCPAuthErrorCode::InvalidToken);
        assert!(diag.format_message().contains("Token revoked"));

        let json_rpc_detail = extract_readable_json_error_detail(
            r#"Server error: {"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"Unauthorized client"}}"#,
        );
        assert_eq!(json_rpc_detail.as_deref(), Some("Unauthorized client"));
    }
}
