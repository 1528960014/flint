//! Spark compiler — assemble source (html/css/ui_js) + import map + runtime bridge.

use crate::bridge_builder::{
    build_bridge_script, build_csp_content, build_import_map, build_market_csp_content,
    build_miniapp_default_appearance_css, build_spark_ui_css, build_spark_ui_helper_script,
    scroll_boundary_script,
};
use crate::lifecycle::workspace_dir_string;
use crate::model::{SparkPermissions, SparkSource};
use std::fmt;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MiniAppCompileError {
    message: String,
}

impl MiniAppCompileError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for MiniAppCompileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for MiniAppCompileError {}

pub type MiniAppCompileResult<T> = Result<T, MiniAppCompileError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparkCompileRequest {
    pub app_id: String,
    pub app_data_dir: String,
    pub workspace_dir: String,
    pub appearance_mode: String,
}

impl SparkCompileRequest {
    pub fn from_paths(
        app_id: impl Into<String>,
        app_data_dir: impl AsRef<Path>,
        workspace_root: Option<&Path>,
        appearance_mode: impl Into<String>,
    ) -> Self {
        Self {
            app_id: app_id.into(),
            app_data_dir: app_data_dir.as_ref().to_string_lossy().to_string(),
            workspace_dir: workspace_dir_string(workspace_root),
            appearance_mode: appearance_mode.into(),
        }
    }
}

/// Compile Spark source into full HTML with import map, runtime bridge, and CSP injected.
pub fn compile(
    source: &SparkSource,
    permissions: &SparkPermissions,
    app_id: &str,
    app_data_dir: &str,
    workspace_dir: &str,
    appearance_mode: &str,
) -> MiniAppCompileResult<String> {
    compile_internal(
        source,
        permissions,
        app_id,
        app_data_dir,
        workspace_dir,
        appearance_mode,
        false,
    )
}

fn compile_internal(
    source: &SparkSource,
    permissions: &SparkPermissions,
    app_id: &str,
    app_data_dir: &str,
    workspace_dir: &str,
    appearance_mode: &str,
    market_strict: bool,
) -> MiniAppCompileResult<String> {
    if market_strict {
        validate_market_runtime_source(source, permissions)?;
    }
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };

    let bridge = build_bridge_script(
        app_id,
        app_data_dir,
        workspace_dir,
        appearance_mode,
        platform,
    );
    let csp = if market_strict {
        build_market_csp_content().to_string()
    } else {
        build_csp_content(permissions)
    };
    let csp_tag = format!(
        "<meta http-equiv=\"Content-Security-Policy\" content=\"{}\">",
        csp.replace('"', "&quot;")
    );
    let scroll = scroll_boundary_script();
    let appearance_default_style = build_miniapp_default_appearance_css();
    let spark_ui_style = build_spark_ui_css();
    let spark_ui_helper = build_spark_ui_helper_script();
    let import_map = build_import_map(&source.esm_dependencies);
    let style_tag = if source.css.is_empty() {
        String::new()
    } else {
        format!(
            "<style>\n{}\n</style>",
            escape_raw_text_closing_tag(&source.css, "style")
        )
    };
    let bridge_script_tag = format!("<script>\n{}\n</script>", bridge);
    let user_script_tag = if source.ui_js.is_empty() {
        String::new()
    } else {
        format!(
            "<script type=\"module\">\n{}\n</script>",
            escape_raw_text_closing_tag(&source.ui_js, "script")
        )
    };
    let head_content = format!(
        "\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
        appearance_default_style,
        spark_ui_style,
        if market_strict { "" } else { &csp_tag },
        scroll,
        import_map,
        spark_ui_helper,
        bridge_script_tag,
        style_tag,
    );

    let html = if source.html.trim().is_empty() {
        let appearance_attr = format!(
            " data-openbitfun-appearance-mode=\"{}\"",
            escape_html_attr(appearance_mode)
        );
        format!(
            r#"<!DOCTYPE html>
<html{appearance_attr}>
<head>{head}</head>
<body>
{user_script}
</body>
</html>"#,
            appearance_attr = appearance_attr,
            head = head_content,
            user_script = user_script_tag,
        )
    } else {
        let with_appearance = inject_data_appearance_mode(&source.html, appearance_mode);
        let with_head = inject_into_head(&with_appearance, &head_content)?;
        inject_before_body_close(&with_head, &user_script_tag)
    };

    if market_strict {
        // A srcdoc has no HTTP response headers. Establish its policy before
        // any package markup, even if the source has no real <head> element.
        let document = html.trim_start();
        let document = document
            .strip_prefix("<!DOCTYPE html>")
            .or_else(|| document.strip_prefix("<!doctype html>"))
            .unwrap_or(document);
        Ok(format!("<!DOCTYPE html>\n{csp_tag}\n{document}"))
    } else {
        Ok(html)
    }
}

pub fn compile_with_request(
    source: &SparkSource,
    permissions: &SparkPermissions,
    request: &SparkCompileRequest,
) -> MiniAppCompileResult<String> {
    compile(
        source,
        permissions,
        &request.app_id,
        &request.app_data_dir,
        &request.workspace_dir,
        &request.appearance_mode,
    )
}

/// Compile a reviewed marketplace package using the strict runtime profile.
pub fn compile_market_with_request(
    source: &SparkSource,
    permissions: &SparkPermissions,
    request: &SparkCompileRequest,
) -> MiniAppCompileResult<String> {
    compile_internal(
        source,
        permissions,
        &request.app_id,
        &request.app_data_dir,
        &request.workspace_dir,
        &request.appearance_mode,
        true,
    )
}

fn validate_market_runtime_source(
    source: &SparkSource,
    permissions: &SparkPermissions,
) -> MiniAppCompileResult<()> {
    if permissions.node.as_ref().is_none_or(|node| node.enabled) {
        return Err(MiniAppCompileError::validation(
            "marketplace MiniApps must explicitly disable Node",
        ));
    }
    if !source.esm_dependencies.is_empty() || !source.npm_dependencies.is_empty() {
        return Err(MiniAppCompileError::validation(
            "marketplace MiniApps cannot declare ESM or npm dependencies",
        ));
    }
    let compact_worker = source
        .worker_js
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<String>()
        .replace(char::is_whitespace, "");
    if !compact_worker.is_empty()
        && !matches!(
            compact_worker.as_str(),
            "module.exports={};" | "module.exports={}" | "export{};" | "export{}"
        )
    {
        return Err(MiniAppCompileError::validation(
            "marketplace MiniApps cannot run worker code",
        ));
    }
    Ok(())
}

/// Place content just before </body>. If no </body> found, append before </html> or at end.
fn inject_before_body_close(html: &str, content: &str) -> String {
    if content.is_empty() {
        return html.to_string();
    }
    if let Some(pos) = html.rfind("</body>") {
        let (before, after) = html.split_at(pos);
        return format!("{}\n{}\n{}", before, content, after);
    }
    if let Some(pos) = html.rfind("</html>") {
        let (before, after) = html.split_at(pos);
        return format!("{}\n{}\n{}", before, content, after);
    }
    format!("{}\n{}", html, content)
}

fn escape_html_attr(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Neutralizes HTML raw-text breakout sequences inside embedded `<style>` and
/// `<script>` blocks without corrupting legitimate JS/CSS syntax:
///
/// - Closing tags (`</style>` / `</script>`) are escaped **only** when the tag
///   name is immediately followed by an HTML5 end-tag delimiter (ASCII
///   whitespace, `>`, `/`, or end-of-input), so expressions like
///   `a</scriptName` or `/* </styleSheet */` are left untouched.
/// - Inside `<script>` blocks, HTML5 script-data-escaped-state openers (`<!--`)
///   are neutralized safely depending on lexical context: inside string/template
///   literals `<!--` is rewritten to `\x3c!--` (valid in JS strings/templates,
///   evaluating to identical text), while in code/comment context it is
///   rewritten to `< !--` (preserving JS `a < !--b` semantics while preventing
///   the HTML5 parser from entering the script data escaped state).
fn is_html_end_tag_delimiter(next_byte: Option<u8>) -> bool {
    matches!(
        next_byte,
        None | Some(b'>') | Some(b'/') | Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r') | Some(0x0c)
    )
}

fn escape_raw_text_closing_tag(content: &str, tag: &str) -> String {
    if tag.eq_ignore_ascii_case("script") {
        return escape_script_raw_text(content);
    }
    let needle_str = format!("</{}", tag.to_ascii_lowercase());
    let needle = needle_str.as_bytes();
    let bytes = content.as_bytes();
    if bytes.len() < needle.len()
        || !bytes
            .windows(needle.len())
            .any(|w| w.eq_ignore_ascii_case(needle))
    {
        return content.to_string();
    }
    let mut out = String::with_capacity(content.len() + 8);
    let mut cursor = 0;
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if bytes[i..i + needle.len()].eq_ignore_ascii_case(needle) {
            let after = i + needle.len();
            if is_html_end_tag_delimiter(bytes.get(after).copied()) {
                out.push_str(&content[cursor..i]);
                out.push_str("<\\/");
                cursor = i + 2; // advance past "</"
                i = cursor;
            } else {
                i = after;
            }
        } else {
            i += 1;
        }
    }
    out.push_str(&content[cursor..]);
    out
}

fn escape_script_raw_text(content: &str) -> String {
    let bytes = content.as_bytes();
    let len = bytes.len();
    if len < 4 {
        return content.to_string();
    }
    let has_candidate = bytes.windows(4).any(|w| w == b"<!--")
        || bytes
            .windows(8)
            .any(|w| w.eq_ignore_ascii_case(b"</script"));
    if !has_candidate {
        return content.to_string();
    }
    let mut out = String::with_capacity(len + 16);

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum JsLexState {
        Code,
        SingleQuote,
        DoubleQuote,
        Template,
        LineComment,
        BlockComment,
    }

    let mut state = JsLexState::Code;
    let mut i = 0;
    while i < len {
        // Check for HTML5 closing `</script` followed by delimiter.
        if i + 8 <= len
            && bytes[i..i + 8].eq_ignore_ascii_case(b"</script")
            && is_html_end_tag_delimiter(bytes.get(i + 8).copied())
        {
            match state {
                JsLexState::Code => out.push_str("< /"),
                JsLexState::SingleQuote
                | JsLexState::DoubleQuote
                | JsLexState::Template
                | JsLexState::LineComment
                | JsLexState::BlockComment => out.push_str("<\\/"),
            }
            i += 2;
            continue;
        }

        // Check for HTML5 script-data-escaped-state opener `<!--`.
        if i + 4 <= len && &bytes[i..i + 4] == b"<!--" {
            match state {
                JsLexState::SingleQuote | JsLexState::DoubleQuote | JsLexState::Template => {
                    out.push_str("\\x3c!--");
                }
                JsLexState::Code | JsLexState::LineComment | JsLexState::BlockComment => {
                    out.push_str("< !--");
                }
            }
            i += 4;
            continue;
        }

        let b = bytes[i];
        match state {
            JsLexState::Code => {
                if b == b'\'' {
                    state = JsLexState::SingleQuote;
                    out.push('\'');
                    i += 1;
                } else if b == b'"' {
                    state = JsLexState::DoubleQuote;
                    out.push('"');
                    i += 1;
                } else if b == b'`' {
                    state = JsLexState::Template;
                    out.push('`');
                    i += 1;
                } else if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
                    state = JsLexState::LineComment;
                    out.push_str("//");
                    i += 2;
                } else if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    state = JsLexState::BlockComment;
                    out.push_str("/*");
                    i += 2;
                } else {
                    let ch = content[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
            }
            JsLexState::SingleQuote => {
                if b == b'\\' && i + 1 < len {
                    let next_ch = content[i + 1..].chars().next().unwrap();
                    out.push('\\');
                    out.push(next_ch);
                    i += 1 + next_ch.len_utf8();
                } else if b == b'\'' {
                    state = JsLexState::Code;
                    out.push('\'');
                    i += 1;
                } else {
                    if b == b'\n' || b == b'\r' {
                        state = JsLexState::Code;
                    }
                    let ch = content[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
            }
            JsLexState::DoubleQuote => {
                if b == b'\\' && i + 1 < len {
                    let next_ch = content[i + 1..].chars().next().unwrap();
                    out.push('\\');
                    out.push(next_ch);
                    i += 1 + next_ch.len_utf8();
                } else if b == b'"' {
                    state = JsLexState::Code;
                    out.push('"');
                    i += 1;
                } else {
                    if b == b'\n' || b == b'\r' {
                        state = JsLexState::Code;
                    }
                    let ch = content[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
            }
            JsLexState::Template => {
                if b == b'\\' && i + 1 < len {
                    let next_ch = content[i + 1..].chars().next().unwrap();
                    out.push('\\');
                    out.push(next_ch);
                    i += 1 + next_ch.len_utf8();
                } else if b == b'`' {
                    state = JsLexState::Code;
                    out.push('`');
                    i += 1;
                } else {
                    let ch = content[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
            }
            JsLexState::LineComment => {
                if b == b'\n' || b == b'\r' {
                    state = JsLexState::Code;
                }
                let ch = content[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
            JsLexState::BlockComment => {
                if b == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    state = JsLexState::Code;
                    out.push_str("*/");
                    i += 2;
                } else {
                    let ch = content[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                }
            }
        }
    }
    out
}

/// Inject data-openbitfun-appearance-mode on the first <html> tag.
fn inject_data_appearance_mode(html: &str, appearance_mode: &str) -> String {
    let safe = escape_html_attr(appearance_mode);
    if let Some(idx) = html.find("<html") {
        let after_html = idx + 5;
        let rest = &html[after_html..];
        if let Some(close) = rest.find('>') {
            let tag = &html[idx..after_html + close + 1];
            if tag.contains("data-openbitfun-appearance-mode=") {
                return html.to_string();
            }
            let insert = format!(" data-openbitfun-appearance-mode=\"{}\"", safe);
            return format!(
                "{}{}>{}",
                &html[..after_html + close],
                insert,
                &html[after_html + close + 1..]
            );
        }
    }
    html.to_string()
}

fn inject_into_head(html: &str, content: &str) -> MiniAppCompileResult<String> {
    if let Some(head_start) = html.find("<head") {
        let after_head_open = if let Some(close_bracket) = html[head_start..].find('>') {
            head_start + close_bracket + 1
        } else {
            return Err(MiniAppCompileError::validation(
                "Invalid HTML: <head> not properly opened".to_string(),
            ));
        };
        let before = &html[..after_head_open];
        let after = &html[after_head_open..];
        return Ok(format!("{}{}{}", before, content, after));
    }

    if let Some(html_open) = html.find("<html") {
        let after_html_open = if let Some(close_bracket) = html[html_open..].find('>') {
            html_open + close_bracket + 1
        } else {
            return Err(MiniAppCompileError::validation(
                "Invalid HTML: <html> not properly opened".to_string(),
            ));
        };
        let before = &html[..after_html_open];
        let after = &html[after_html_open..];
        return Ok(format!("{}\n<head>{}</head>{}", before, content, after));
    }

    Ok(format!(
        r#"<!DOCTYPE html>
<html>
<head>{}</head>
<body>
{}
</body>
</html>"#,
        content, html
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{SparkPermissions, SparkSource};
    use std::path::Path;

    #[test]
    fn market_srcdoc_starts_with_host_policy_before_package_markup() {
        let source = SparkSource {
            html: "<!-- reviewed fixture --><html><body>example</body></html>".into(),
            ..Default::default()
        };
        let permissions = SparkPermissions {
            node: Some(Default::default()),
            ..Default::default()
        };
        let request = SparkCompileRequest::from_paths("example", Path::new("data"), None, "dark");
        let html = compile_market_with_request(&source, &permissions, &request).unwrap();
        assert!(html.starts_with("<!DOCTYPE html>\n<meta http-equiv=\"Content-Security-Policy\""));
        assert!(html.find("connect-src 'none'").unwrap() < html.find("<!-- reviewed fixture").unwrap());
    }

    #[test]
    fn inject_into_head_preserves_existing_head_content() {
        let html =
            r#"<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>x</body></html>"#;
        let content = "<!-- injected -->";
        let out = inject_into_head(html, content).unwrap();

        assert!(out.contains("<!-- injected -->"));
        assert!(out.contains("<meta charset"));
    }

    #[test]
    fn compile_request_from_paths_preserves_runtime_paths() {
        let app_data_dir = Path::new("miniapps").join("app-1");
        let workspace_root = Path::new("workspace").join("project");

        let request = SparkCompileRequest::from_paths(
            "app-1",
            &app_data_dir,
            Some(&workspace_root),
            "dark",
        );

        assert_eq!(request.app_id, "app-1");
        assert_eq!(request.app_data_dir, app_data_dir.to_string_lossy());
        assert_eq!(request.workspace_dir, workspace_root.to_string_lossy());
        assert_eq!(request.appearance_mode, "dark");
    }

    #[test]
    fn compile_with_request_preserves_legacy_compile_output() {
        let source = SparkSource {
            html: "<!DOCTYPE html><html><head></head><body><div id=\"app\"></div></body></html>"
                .to_string(),
            css: "#app { color: red; }".to_string(),
            ui_js: "console.log('ready');".to_string(),
            worker_js: String::new(),
            esm_dependencies: Vec::new(),
            npm_dependencies: Vec::new(),
        };
        let permissions = SparkPermissions::default();
        let request = SparkCompileRequest {
            app_id: "app-1".to_string(),
            app_data_dir: "/tmp/miniapps/app-1".to_string(),
            workspace_dir: "/tmp/workspace".to_string(),
            appearance_mode: "dark".to_string(),
        };

        let legacy = compile(
            &source,
            &permissions,
            &request.app_id,
            &request.app_data_dir,
            &request.workspace_dir,
            &request.appearance_mode,
        )
        .unwrap();
        let compiled = compile_with_request(&source, &permissions, &request).unwrap();

        assert_eq!(compiled, legacy);
        assert!(compiled.contains("data-openbitfun-appearance-mode=\"dark\""));
        assert!(compiled.contains("console.log('ready');"));
        assert!(compiled.contains("event === 'chat:userMessage'"));
        assert!(compiled.contains("_chatUserMessagePending"));
        assert!(compiled.contains("Promise.all(handlers.map"));
        assert!(compiled.contains("_rpc('chat.completeUserMessage'"));
    }

    #[test]
    fn inject_data_appearance_mode_skips_existing_attribute() {
        let source = SparkSource {
            html:
                r#"<!DOCTYPE html><html lang="zh-CN" data-openbitfun-appearance-mode="dark"><body></body></html>"#
                    .to_string(),
            css: String::new(),
            ui_js: String::new(),
            esm_dependencies: vec![],
            worker_js: String::new(),
            npm_dependencies: vec![],
        };
        let permissions = SparkPermissions::default();
        let request = SparkCompileRequest {
            app_id: "app-1".to_string(),
            app_data_dir: "/tmp/miniapps/app-1".to_string(),
            workspace_dir: "/tmp/workspace".to_string(),
            appearance_mode: "dark".to_string(),
        };

        let compiled = compile_with_request(&source, &permissions, &request).unwrap();
        assert_eq!(
            compiled
                .matches("data-openbitfun-appearance-mode=\"dark\"")
                .count(),
            1
        );
    }

    #[test]
    fn market_compile_uses_strict_csp_and_rejects_dependencies() {
        let mut source = SparkSource {
            html: "<!DOCTYPE html><html><head></head><body></body></html>".to_string(),
            css: String::new(),
            ui_js: "window.ready = true;".to_string(),
            esm_dependencies: vec![],
            worker_js: String::new(),
            npm_dependencies: vec![],
        };
        let permissions = SparkPermissions {
            node: Some(crate::model::NodePermissions {
                enabled: false,
                ..Default::default()
            }),
            ..Default::default()
        };
        let request = SparkCompileRequest::from_paths("market-app", "/tmp/app", None, "dark");

        let compiled = compile_market_with_request(&source, &permissions, &request).unwrap();
        assert!(compiled.contains("connect-src 'none'"));
        assert!(compiled.contains("frame-src 'none'"));
        assert!(!compiled.contains("'unsafe-eval'"));
        assert!(!compiled.contains("script-src 'self'"));

        source.esm_dependencies.push(crate::model::EsmDep {
            name: "react".to_string(),
            version: None,
            url: None,
        });
        assert!(compile_market_with_request(&source, &permissions, &request).is_err());
    }

    #[test]
    fn security_neutralizes_style_and_script_tag_breakout_in_compiled_html() {
        let source = SparkSource {
            html: "<!DOCTYPE html><html><head></head><body><div id=\"app\"></div></body></html>"
                .to_string(),
            css: "body { color: red; }</style><script>alert('css-xss')</script><style> /* </styleSheet */"
                .to_string(),
            ui_js: "const a = 1; const scriptName = 2; const ok = a</scriptName/i.source.length; const s = '</script><img src=x onerror=alert(1)>'; const c = '<!--<script></script>'; const ws = '</SCRIPT\t>'; const cmp = a<!--b;"
                .to_string(),
            worker_js: String::new(),
            esm_dependencies: Vec::new(),
            npm_dependencies: Vec::new(),
        };
        let permissions = SparkPermissions::default();
        let request = SparkCompileRequest::from_paths("app-1", Path::new("/tmp/app"), None, "dark");
        let compiled = compile_with_request(&source, &permissions, &request).unwrap();

        // Attack payloads must be neutralized.
        assert!(!compiled.contains("</style><script>alert('css-xss')"));
        assert!(!compiled.contains("</script><img src=x onerror=alert(1)>"));
        assert!(!compiled.contains("</SCRIPT\t>"));
        assert!(!compiled.contains("<!--<script>"));
        assert!(compiled.contains("<\\/style>"));
        assert!(compiled.contains("<\\/script>"));
        assert!(compiled.contains("<\\/SCRIPT\t>"));
        assert_eq!(escape_raw_text_closing_tag("x</script/2", "script"), "x< /script/2");
        assert!(compiled.contains("\\x3c!--"));
        assert!(compiled.contains("a< !--b"));

        // Legitimate JS/CSS expressions (including non-ASCII Unicode before tags) must remain intact.
        assert!(compiled.contains("a</scriptName/i.source.length"));
        assert!(compiled.contains("/* </styleSheet */"));
        assert_eq!(
            escape_raw_text_closing_tag("const title = 'İ</script>';", "script"),
            "const title = 'İ<\\/script>';"
        );
        assert_eq!(
            escape_raw_text_closing_tag("/* İ */ body { color: red; }</style>", "style"),
            "/* İ */ body { color: red; }<\\/style>"
        );
    }
}
