//! Negotiate optional top-level fields before reading a successful body. A rejection
//! must identify a field we actually sent. Each retry strictly shrinks the same JSON
//! object, so no retry budget, transcript edit or re-projection of inputs is needed.

use super::{
    apply_custom_headers, encode_and_trace, format_session_uuid, transport, ModelHttpPool,
    ProviderError, SendContext,
};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::OnceLock;

const OPTIONAL: &[&str] = &[
    "service_tier",
    "stream_options",
    "reasoning_effort",
    "enable_thinking",
    "reasoning_split",
    "thinking",
    "reasoning",
];

fn field(name: &str) -> Option<&'static str> {
    OPTIONAL
        .iter()
        .copied()
        .find(|s| s.eq_ignore_ascii_case(name))
}

fn rejected_in_message(message: &str) -> Option<&'static str> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        let fields = OPTIONAL.join("|");
        Regex::new(&format!(
            r#"(?ix)
            \b(?:unknown|unrecognized|unexpected|unsupported|invalid|not \s+ supported|does \s+ not \s+ support|extra \s+ inputs \s+ are \s+ not \s+ permitted)
            (?:\s+(?:the|request|keyword|additional|argument|parameter|param|field|key|value|for|of|supplied|named))*\s*[:=]?\s*['"\x60]?(?P<after>{fields})\b
            |
            \b(?P<before>{fields})\b['"\x60]?\s*(?:(?:parameter|field|value|is|was|are)\s+)*:?\s*
            (?:unknown|unrecognized|unexpected|unsupported|invalid|not\s+(?:a\s+valid|allowed|supported|permitted)|must\s+be|should\s+be)
            "#,
        )).expect("valid optional-field matcher")
    });
    let caps = re.captures(message)?;
    field(caps.name("before").or_else(|| caps.name("after"))?.as_str())
}

fn validation_error(err: &Value) -> Option<&'static str> {
    if let Some(text) = err.as_str() {
        return rejected_in_message(text);
    }
    let msg = err
        .get("message")
        .or_else(|| err.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // OpenAI error.param and FastAPI/Pydantic detail[].loc distinguish the
    // rejected field from arbitrary values in the echoed request (input).
    let param = if let Some(loc) = err.get("loc").and_then(Value::as_array) {
        match loc.as_slice() {
            [p] => p.as_str(),
            [root, p] if root.as_str() == Some("body") => p.as_str(),
            _ => return None,
        }
    } else {
        err.get("param").and_then(Value::as_str)
    };
    if let Some(param) = param {
        let field = field(param.split('.').next()?)?;
        let code = err
            .get("code")
            .and_then(Value::as_str)
            .or_else(|| err.get("type").and_then(Value::as_str))
            .unwrap_or("");
        let lower = msg.to_ascii_lowercase();
        return (matches!(
            code,
            "unsupported_parameter"
                | "unknown_parameter"
                | "invalid_parameter"
                | "unsupported_value"
                | "invalid_value"
                | "extra_forbidden"
                | "value_error.extra"
                | "literal_error"
                | "enum"
        ) || [
            "unknown",
            "unsupported",
            "not supported",
            "not allowed",
            "invalid value",
            "not permitted",
            "unrecognized",
            "unexpected",
            "must be",
            "should be",
        ]
        .iter()
        .any(|s| lower.contains(s)))
        .then_some(field);
    }
    rejected_in_message(msg)
}

pub(super) fn rejected_field(body: &str) -> Option<&'static str> {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        let v = v.as_array().and_then(|arr| arr.first()).unwrap_or(&v);
        let err = v.get("error").unwrap_or(v);
        if let Some(detail) = err.get("detail") {
            if let Some(errors) = detail.as_array() {
                return errors.iter().find_map(validation_error);
            }
            if detail.is_string() {
                return validation_error(detail);
            }
        }
        validation_error(err)
    } else {
        rejected_in_message(body)
    }
}

pub(super) fn strip_remembered(body: &mut Map<String, Value>, ctx: &SendContext<'_>) {
    if *ctx.no_stream_options {
        body.remove("stream_options");
    }
    for field in ctx.unsupported_reasoning_fields.iter() {
        body.remove(field);
    }
}

pub(super) async fn post(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
    url: &str,
    mut body: Value,
    items_key: &'static str,
    affinity_header: Option<&'static str>,
) -> Result<reqwest::Response, ProviderError> {
    super::apply_catalog_request(ctx, &mut body)?;
    if let Some(object) = body.as_object_mut() {
        strip_remembered(object, ctx);
    }
    let client = http.client(ctx.cfg, url)?;
    loop {
        if ctx.cancel.is_cancelled() {
            return Err(ProviderError::Cancelled);
        }
        let bytes = encode_and_trace(ctx, &mut body, items_key, &[])?;
        let mut req = client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream, application/json");
        if let Some(key) = ctx.api_key {
            req = req.bearer_auth(key);
        }
        if let Some(header) = affinity_header {
            req = req.header(header, format_session_uuid(ctx.session_id));
        }
        let req = apply_custom_headers(req, ctx.cfg).body(bytes);
        let result = transport::send_http(req, url, ctx).await;
        if let Err(ProviderError::HttpStatus {
            status: 400 | 422,
            body: diagnostic,
            ..
        }) = &result
        {
            if let Some(field) = rejected_field(diagnostic) {
                if body.as_object_mut().and_then(|m| m.remove(field)).is_some() {
                    if field == "stream_options" {
                        *ctx.no_stream_options = true;
                    } else {
                        ctx.unsupported_reasoning_fields.insert(field.to_owned());
                    }
                    continue;
                }
            }
        }
        return result;
    }
}
