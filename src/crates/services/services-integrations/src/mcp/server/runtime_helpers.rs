//! MCP server runtime helper contracts.

use super::{MCPRuntimeError, MCPRuntimeResult};
use openbitfun_services_core::managed_runtime::{
    ManagedRuntimeResolver, ResolvedCommand, RuntimeSource,
};
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MCPLocalCommandResolution {
    pub command: String,
    pub source_label: &'static str,
}

pub fn resolve_mcp_local_command(
    command: &str,
    runtime_root: impl Into<PathBuf>,
) -> MCPRuntimeResult<MCPLocalCommandResolution> {
    resolve_mcp_local_command_with_resolver(command, ManagedRuntimeResolver::new(runtime_root))
}

pub(crate) fn resolve_mcp_local_command_with_resolver(
    command: &str,
    resolver: ManagedRuntimeResolver,
) -> MCPRuntimeResult<MCPLocalCommandResolution> {
    let resolved = resolver.resolve_command(command).ok_or_else(|| {
        MCPRuntimeError::process(format!(
            "MCP server command '{}' not found in system PATH or OpenBitFun managed runtimes at {}",
            command,
            resolver.runtime_root_display()
        ))
    })?;

    Ok(MCPLocalCommandResolution {
        source_label: mcp_local_command_source_label(&resolved),
        command: resolved.command,
    })
}

fn mcp_local_command_source_label(resolved: &ResolvedCommand) -> &'static str {
    match resolved.source {
        RuntimeSource::System => "system",
        RuntimeSource::Managed => "managed",
    }
}

pub fn is_mcp_auth_error_message(message: &str) -> bool {
    let msg = message.to_ascii_lowercase();
    let patterns = [
        "unauthorized",
        "forbidden",
        "auth required",
        "authorization required",
        "authorization failed",
        "authorization forbidden",
        "authentication required",
        "authentication failed",
        "oauth authorization required",
        "oauth token refresh failed",
        "oauth token exchange failed",
        "oauth dynamic client registration failed",
        "token refresh failed",
        "www-authenticate",
        "invalid token",
        "invalid_token",
        "insufficient scope",
        "insufficient_scope",
        "token expired",
        "access token expired",
        "refresh token",
        "re-authorize",
        "re-authenticate",
        "session expired",
        "status code: 401",
        "status code: 403",
        "http 401",
        "http 403",
        "status 401",
        "status 403",
        " 401 ",
        " 403 ",
    ];
    patterns.iter().any(|p| msg.contains(p))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn create_test_file(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"test").unwrap();
    }

    fn temp_runtime_root() -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!(
            "openbitfun-mcp-local-command-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        p
    }

    #[test]
    fn local_command_resolution_reports_resolver_source() {
        let root = temp_runtime_root();
        let node_path = root.join("node").join("current").join("bin").join("node");
        create_test_file(&node_path);

        let resolved = resolve_mcp_local_command_with_resolver(
            "node",
            ManagedRuntimeResolver::new(root.clone()),
        )
        .expect("managed node command");

        if resolved.command == node_path.to_string_lossy() {
            assert_eq!(resolved.source_label, "managed");
        } else {
            assert_eq!(resolved.source_label, "system");
            assert!(resolved.command.to_ascii_lowercase().contains("node"));
        }

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn local_command_resolution_reports_missing_command_as_process_error() {
        let root = temp_runtime_root();
        let error = resolve_mcp_local_command_with_resolver(
            "definitely-missing-openbitfun-command",
            ManagedRuntimeResolver::new(root.clone()),
        )
        .expect_err("missing command");

        assert!(error
            .to_string()
            .contains("definitely-missing-openbitfun-command"));
        assert!(error
            .to_string()
            .contains(&root.to_string_lossy().to_string()));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn auth_error_classifier_recognizes_oauth_challenges_and_expired_sessions() {
        for message in [
            "Handshake failed: Authorization failed: invalid or expired access token (invalid_token, HTTP 401).",
            "MCP tools/list failed: Authorization failed: insufficient permissions (insufficient_scope, HTTP 403).",
            "MCP ping failed: MCP session expired or was terminated by the server (HTTP 404).",
            "OAuth dynamic client registration failed for server 'github'.",
            "OAuth token exchange failed for server 'linear'.",
        ] {
            assert!(
                is_mcp_auth_error_message(message),
                "expected auth classification for: {message}"
            );
        }

        assert!(!is_mcp_auth_error_message("Handshake failed: connection refused"));
    }
}
