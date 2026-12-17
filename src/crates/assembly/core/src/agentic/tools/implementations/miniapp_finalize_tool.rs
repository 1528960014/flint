//! FinalizeSpark tool — audit, compile, and publish direct Spark file edits
//! to inline chat preview and every open product surface.

use crate::agentic::tools::framework::{PermissionIntent, Tool, ToolResult, ToolUseContext};
use crate::infrastructure::events::{emit_global_event, BackendEvent};
use crate::spark::lifecycle::spark_runtime_event_payload;
use crate::spark::try_get_global_spark_manager;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::BTreeSet;

const KNOWN_OPENBITFUN_EXACT_TOKENS: &[&str] = &[
    "--openbitfun-bg",
    "--openbitfun-bg-secondary",
    "--openbitfun-bg-tertiary",
    "--openbitfun-bg-elevated",
    "--openbitfun-bg-color",
    "--openbitfun-card-color",
    "--openbitfun-surface",
    "--openbitfun-surface-elevated",
    "--openbitfun-text",
    "--openbitfun-text-color",
    "--openbitfun-text-secondary",
    "--openbitfun-text-muted",
    "--openbitfun-text-muted-color",
    "--openbitfun-text-on-accent",
    "--openbitfun-accent",
    "--openbitfun-accent-hover",
    "--openbitfun-accent-secondary",
    "--openbitfun-primary-color",
    "--openbitfun-success",
    "--openbitfun-warning",
    "--openbitfun-error",
    "--openbitfun-info",
    "--openbitfun-border",
    "--openbitfun-border-color",
    "--openbitfun-border-subtle",
    "--openbitfun-element-bg",
    "--openbitfun-element-hover",
    "--openbitfun-focus-ring",
    "--openbitfun-link",
    "--openbitfun-field-bg",
    "--openbitfun-field-border",
    "--openbitfun-field-border-focus",
    "--openbitfun-scrollbar-thumb",
    "--openbitfun-scrollbar-thumb-hover",
    "--openbitfun-overlay-scrim",
    "--openbitfun-shadow-xs",
    "--openbitfun-shadow-sm",
    "--openbitfun-shadow-card",
    "--openbitfun-shadow-lg",
    "--openbitfun-shadow-xl",
    "--openbitfun-shadow-overlay",
    "--openbitfun-radius",
    "--openbitfun-radius-lg",
    "--openbitfun-font-sans",
    "--openbitfun-font-mono",
];

fn is_known_openbitfun_token(token: &str) -> bool {
    KNOWN_OPENBITFUN_EXACT_TOKENS.contains(&token)
        || token.starts_with("--openbitfun-color-")
        || token.starts_with("--openbitfun-type-")
        || token.starts_with("--openbitfun-radius-")
        || token.starts_with("--openbitfun-font-")
}

/// Fast, deterministic static audit run during FinalizeSpark to catch common
/// AI-authoring pitfalls (hallucinated tokens, CDN links that break inline/offline,
/// missing theme adaptation, or unbalanced JS delimiters).
pub(crate) fn audit_spark_source(html: &str, css: &str, ui_js: &str) -> Vec<String> {
    let mut warnings = Vec::new();

    // 1. Check unknown --openbitfun-* CSS variable references
    let legacy_token_prefix = "--openbitfun-bg".trim_end_matches("bg");
    let mut unknown_tokens = BTreeSet::new();
    for blob in [css, html] {
        let mut rest = blob;
        while let Some(idx) = rest.find("var(") {
            let after = &rest[idx + 4..];
            let end = after
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
                .unwrap_or(after.len());
            let token = &after[..end];
            if token.starts_with(legacy_token_prefix) && !is_known_openbitfun_token(token) {
                unknown_tokens.insert(token.to_string());
            }
            rest = &after[end..];
        }
    }
    if !unknown_tokens.is_empty() {
        let list = unknown_tokens.into_iter().collect::<Vec<_>>().join(", ");
        warnings.push(format!(
            "Unknown host CSS token(s): {list}. Prefer --spark-* tokens (--spark-bg, --spark-surface, --spark-text, --spark-text-secondary, --spark-accent, --spark-border) so light and dark themes adapt cleanly."
        ));
    }

    // 2. External CDN script/stylesheet links break offline and inline Spark CSP
    let lower_html = html.to_ascii_lowercase();
    if lower_html.contains("<script src=\"http")
        || lower_html.contains("<script src='http")
        || (lower_html.contains("<link")
            && lower_html.contains("stylesheet")
            && lower_html.contains("http"))
    {
        warnings.push(
            "External CDN <script> or stylesheet <link> detected in index.html; these are blocked in inline Spark preview and fail offline. Use built-in Spark UI Kit (.sk-*) and window.sparkUI instead."
                .to_string(),
        );
    }

    // 3. Encourage Agent bridge exposure for interactive Sparks
    if !ui_js.trim().is_empty() && !ui_js.contains("agent") {
        warnings.push(
            "No app.agent?.expose() detected in source/ui.js. Exposing { observe, actions, act } lets Flint's AI inspect and operate this Spark reliably."
                .to_string(),
        );
    }

    // 4. Lightweight delimiter balance check on ui.js (ignoring strings/comments)
    if let Some(msg) = check_js_delimiter_balance(ui_js) {
        warnings.push(msg);
    }

    // 5. Anti-slop craft gates (inspired by Impeccable / Unslop & WebView2 sharpness checks)
    let lower_css = css.to_ascii_lowercase();

    // 5a. Overloaded <header> chrome (too many primary CTAs or raw <select> controls)
    if let Some(h_start) = lower_html.find("<header") {
        if let Some(h_end_rel) = lower_html[h_start..].find("</header>") {
            let header_slice = &lower_html[h_start..h_start + h_end_rel];
            let select_count = header_slice.matches("<select").count();
            let primary_count = header_slice.matches("sk-btn-primary").count();
            if select_count > 2 || primary_count > 2 {
                warnings.push(format!(
                    "Header chrome overload detected ({primary_count} primary button(s), {select_count} <select> control(s)). Keep a single primary CTA and move secondary settings into a `.sk-popover`."
                ));
            }
        }
    }

    // 5b. Hardcoded hex background on root containers breaks host Light/Dark adaptation
    if has_hardcoded_root_surface_hex(&lower_css) {
        warnings.push(
            "Hardcoded hex background detected on html/body/.sk-app. Use `--spark-bg`, `--spark-surface`, or `.sk-stage-clean` so both light and dark host themes look native."
                .to_string(),
        );
    }

    // 5c. WebView2 subpixel blur trap: combining small-angle rotate() with will-change: transform
    let has_will_change_transform =
        lower_css.contains("will-change: transform") || lower_css.contains("will-change:transform");
    let has_small_rotate = lower_css.contains("rotate(")
        && !lower_css.contains("rotate(90deg)")
        && !lower_css.contains("rotate(180deg)")
        && !lower_css.contains("rotate(0deg)");
    if has_will_change_transform && has_small_rotate {
        warnings.push(
            "WebView2 sharpness hint: combining `rotate()` with `will-change: transform` causes blurry text/screenshots. Keep resting cards flat at integer pixel `translate(x, y)` and enable `will-change` only while actively dragging."
                .to_string(),
        );
    }

    // 5d. Generic AI neon purple/blue glow cliché
    let has_neon_purple = lower_css.contains("#8b5cf6")
        || lower_css.contains("#a855f7")
        || lower_css.contains("#7c3aed");
    let has_neon_glow = lower_css.contains("box-shadow: 0 0 2")
        || lower_css.contains("box-shadow: 0 0 3")
        || lower_css.contains("box-shadow:0 0 2")
        || lower_css.contains("box-shadow:0 0 3");
    if has_neon_purple && has_neon_glow && lower_css.contains("linear-gradient(") {
        warnings.push(
            "Generic purple neon gradient/glow detected. Prefer restrained host tokens (`--spark-accent`, `--spark-shadow-elevated`) for native desktop polish."
                .to_string(),
        );
    }

    warnings
}

fn has_hardcoded_root_surface_hex(lower_css: &str) -> bool {
    for selector in ["body {", "body{", "html, body", ".sk-app {", ".sk-app{"] {
        let mut rest = lower_css;
        while let Some(idx) = rest.find(selector) {
            let after = &rest[idx + selector.len()..];
            if let Some(end) = after.find('}') {
                let block = &after[..end];
                for prop in ["background:", "background-color:"] {
                    if let Some(p_idx) = block.find(prop) {
                        let val_tail = block[p_idx + prop.len()..].trim_start();
                        let val = val_tail.split(';').next().unwrap_or("").trim();
                        if val.starts_with('#') {
                            return true;
                        }
                    }
                }
                rest = &after[end + 1..];
            } else {
                break;
            }
        }
    }
    false
}

fn check_js_delimiter_balance(source: &str) -> Option<String> {
    let bytes = source.as_bytes();
    let mut i = 0;
    let mut stack: Vec<u8> = Vec::new();
    while i < bytes.len() {
        let b = bytes[i];
        // Line comment
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        // Quoted string or template literal (best-effort skip)
        if b == b'\'' || b == b'"' || b == b'`' {
            let quote = b;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == quote {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        match b {
            b'{' | b'(' | b'[' => stack.push(b),
            b'}' | b')' | b']' => {
                let expected = match b {
                    b'}' => b'{',
                    b')' => b'(',
                    _ => b'[',
                };
                if stack.pop() != Some(expected) {
                    return Some(format!(
                        "Possible syntax error in source/ui.js: unexpected closing '{}'. Verify JS syntax before delivery.",
                        b as char
                    ));
                }
            }
            _ => {}
        }
        i += 1;
    }
    if let Some(unclosed) = stack.last() {
        return Some(format!(
            "Possible syntax error in source/ui.js: unclosed '{}'. Verify JS syntax before delivery.",
            *unclosed as char
        ));
    }
    None
}

pub struct FinalizeMiniAppTool;

impl FinalizeMiniAppTool {
    pub fn new() -> Self {
        Self
    }
}

impl Default for FinalizeMiniAppTool {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl Tool for FinalizeMiniAppTool {
    fn name(&self) -> &str {
        "FinalizeSpark"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(r#"Audit, compile, and publish source files edited for an installed Flint Spark, rendering it live inline in chat.

Call this after every Read/Write/Edit pass under a Spark root returned by InitSpark, and after modifying an existing Spark. It:
- reloads source files from disk and runs static quality checks (unknown CSS tokens, CDN blockers, delimiter syntax, Agent bridge hints);
- recompiles and persists compiled.html with the offline Spark UI Kit and runtime bridge;
- increments the Spark version only when user-controlled content changed;
- emits runtime update events and returns the Spark metadata and audit warnings so chat renders an interactive InlineSparkCard immediately.

Input: app_id and optional theme ('dark' or 'light').
Do not edit meta.json version fields manually; this tool owns version transitions.
Returns app_id, name, version, changed, source_revision, and warnings."#
            .to_string())
    }

    fn short_description(&self) -> String {
        "Audit, compile, and publish Flint Spark edits inline in chat.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["app_id"],
            "properties": {
                "app_id": {
                    "type": "string",
                    "description": "Installed Spark id returned by InitSpark."
                },
                "theme": {
                    "type": "string",
                    "enum": ["dark", "light"],
                    "description": "Theme used for the persisted compiled preview. Defaults to dark."
                }
            }
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "app_id": {"type": "string"},
                "name": {"type": "string"},
                "version": {"type": "string"},
                "changed": {"type": "boolean"},
                "source_revision": {"type": "string"},
                "warnings": {"type": "array", "items": {"type": "string"}},
                "source_html": {"type": "string"},
                "source_css": {"type": "string"},
                "source_js": {"type": "string"}
            },
            "required": ["app_id", "version", "changed"],
            "additionalProperties": true
        })
    }

    fn is_readonly(&self) -> bool {
        false
    }

    fn permission_intents(
        &self,
        input: &Value,
        _context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let app_id = input
            .get("app_id")
            .and_then(Value::as_str)
            .unwrap_or("<missing>")
            .trim();
        Ok(vec![PermissionIntent::new(
            "miniapp.finalize",
            vec![format!("app:{app_id}")],
        )])
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        if context.is_remote() {
            return Err(OpenBitFunError::tool(
                "FinalizeSpark reads product-host-local files and cannot be used in a remote workspace. Use OpenBitFunControl get feature.miniapps and its structured update-app operation instead".to_string(),
            ));
        }
        let manager = try_get_global_spark_manager()
            .ok_or_else(|| OpenBitFunError::tool("SparkManager not initialized".to_string()))?;
        let app_id = input
            .get("app_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| OpenBitFunError::validation("Missing required field: app_id"))?;
        let theme = input.get("theme").and_then(Value::as_str).unwrap_or("dark");

        let previous = manager
            .get_meta(app_id)
            .await
            .map_err(|error| OpenBitFunError::tool(format!("Failed to load Spark: {error}")))?;
        let app = manager
            .sync_from_fs(app_id, theme, context.workspace_root())
            .await
            .map_err(|error| {
                OpenBitFunError::tool(format!("Failed to finalize Spark: {error}"))
            })?;
        let changed = app.version != previous.version;
        let reason = if changed {
            "agent-finalize"
        } else {
            "agent-finalize-noop"
        };

        let warnings = audit_spark_source(&app.source.html, &app.source.css, &app.source.ui_js);

        for event_name in ["spark-recompiled", "spark-updated"] {
            let _ = emit_global_event(BackendEvent::Custom {
                event_name: event_name.to_string(),
                payload: spark_runtime_event_payload(&app, reason),
            })
            .await;
        }

        let mut result_text = if changed {
            format!(
                "Spark '{}' finalized at version {}. Inline preview and open runtimes were updated.",
                app.name, app.version
            )
        } else {
            format!(
                "Spark '{}' was recompiled with no content change; version remains {}. Inline preview and open runtimes were updated.",
                app.name, app.version
            )
        };
        if !warnings.is_empty() {
            result_text.push_str("\nAudit warnings:\n- ");
            result_text.push_str(&warnings.join("\n- "));
        }

        Ok(vec![ToolResult::Result {
            data: json!({
                "app_id": app.id,
                "name": app.name,
                "version": app.version,
                "changed": changed,
                "source_revision": app.runtime.source_revision,
                "warnings": warnings,
                "source_html": app.source.html,
                "source_css": app.source.css,
                "source_js": app.source.ui_js,
            }),
            result_for_assistant: Some(result_text),
            image_attachments: None,
        }])
    }
}

#[cfg(test)]
mod tests {
    use super::{audit_spark_source, FinalizeMiniAppTool};
    use crate::agentic::tools::framework::{Tool, ToolExposure, ToolUseContext};
    use serde_json::json;

    #[test]
    fn finalize_spark_stays_expanded_for_assistant_updates() {
        let tool = FinalizeMiniAppTool::new();
        assert_eq!(tool.name(), "FinalizeSpark");
        assert_eq!(tool.default_exposure(), ToolExposure::Direct);
    }

    #[test]
    fn finalize_spark_emits_stable_permission_identity() {
        let tool = FinalizeMiniAppTool::new();
        let context = ToolUseContext::for_tool_listing(None, None);
        let intents = tool
            .permission_intents(&json!({ "app_id": "demo-app" }), &context)
            .expect("permission intent");

        assert_eq!(intents.len(), 1);
        assert_eq!(intents[0].action, "miniapp.finalize");
        assert_eq!(intents[0].resources, ["app:demo-app".to_string()]);
    }

    #[test]
    fn audit_flags_unknown_tokens_and_cdn_links() {
        let warnings = audit_spark_source(
            r#"<script src="https://cdn.example.com/lib.js"></script>"#,
            ".card { background: var(--openbitfun-imaginary-bg); }",
            "const x = 1; function broken() {",
        );
        assert!(warnings.iter().any(|w| w.contains("--openbitfun-imaginary-bg")));
        assert!(warnings.iter().any(|w| w.contains("CDN")));
        assert!(warnings.iter().any(|w| w.contains("unclosed '{'")));
        assert!(warnings.iter().any(|w| w.contains("app.agent?.expose")));
    }

    #[test]
    fn audit_passes_clean_spark_without_warnings() {
        let warnings = audit_spark_source(
            "<main class=\"sk-app\"><header class=\"sk-header\"><button class=\"sk-btn sk-btn-primary\">Run</button></header><div class=\"sk-card\">Hi</div></main>",
            "body { background: var(--spark-bg); } .box { background: var(--spark-surface); color: var(--openbitfun-text); }",
            "window.app?.agent?.expose?.({ observe: () => ({ ok: true }) });",
        );
        assert!(warnings.is_empty(), "unexpected warnings: {warnings:?}");
    }

    #[test]
    fn audit_flags_anti_slop_and_webview_blur_pitfalls() {
        let html = r#"<header><button class="sk-btn-primary">A</button><button class="sk-btn-primary">B</button><button class="sk-btn-primary">C</button><select></select><select></select><select></select></header>"#;
        let css = r#"
            body { background: #121214; }
            .card { will-change: transform; transform: rotate(-1.5deg); background: linear-gradient(135deg, #8b5cf6, #3b82f6); box-shadow: 0 0 28px rgba(139,92,246,0.5); }
        "#;
        let js = "window.app?.agent?.expose?.({ observe: () => ({}) });";
        let warnings = audit_spark_source(html, css, js);
        assert!(warnings.iter().any(|w| w.contains("Header chrome overload")));
        assert!(warnings.iter().any(|w| w.contains("Hardcoded hex background")));
        assert!(warnings.iter().any(|w| w.contains("WebView2 sharpness hint")));
        assert!(warnings.iter().any(|w| w.contains("Generic purple neon")));
    }
}
