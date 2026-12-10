//! Exercises the same registry/trace entry points used by the kernel (no provider or network).
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    KernelTool, ScopeId, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolRegistry,
    ToolUpdateSink, CALL_DEFERRED_TOOL_NAME, GET_TOOL_SPEC_NAME,
};
use serde_json::{json, Value};

const N: usize = 200;

struct FixtureTool {
    name: String,
    exposure: ToolExposure,
    id: usize,
    schema_revision: usize,
    schema_calls: Arc<AtomicUsize>,
}

impl FixtureTool {
    fn new(name: String, id: usize, calls: &Arc<AtomicUsize>) -> Self {
        Self {
            name,
            exposure: ToolExposure::Deferred,
            id,
            schema_revision: 1,
            schema_calls: calls.clone(),
        }
    }

    fn short(id: usize) -> String {
        format!("Read indexed record {id:03} and return its current owner.")
    }
}

#[async_trait]
impl KernelTool for FixtureTool {
    fn name(&self) -> &str {
        &self.name
    }
    fn description(&self) -> String {
        format!(
            "{}\nSupports the audit-{:03} response format.",
            Self::short(self.id),
            self.id
        )
    }
    fn input_schema(&self) -> Value {
        self.schema_calls.fetch_add(1, Ordering::Relaxed);
        json!({"type":"object", "properties":{"record":{"type":"string","minLength":self.schema_revision}},
            "required":["record"], "additionalProperties":false})
    }
    fn exposure(&self) -> ToolExposure {
        self.exposure
    }
    async fn execute(
        &self,
        _: Value,
        _: &ToolCtx,
        _: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        unreachable!("metadata lookup must not invoke tools")
    }
}

fn identity(i: usize) -> (String, &'static str, String) {
    if i == 0 {
        return ("WebFetch".into(), "builtin", "WebFetch".into());
    }
    if i == 73 {
        // A length-bounded MCP wire name cannot be decoded to its (source, tool).
        return (
            "mcp__hc7b29ac7c034ebe04808db74ad14a981_record".into(),
            "docs_api/v2",
            "quasar_lookup".into(),
        );
    }
    let ns = ["docs", "docs-archive", "calendar", "mail", "storage"][i % 5];
    let op = format!("read_record_{i:03}");
    (format!("mcp_{ns}_{op}"), ns, op)
}

// Exactly 200 deferred bindings and one unchanged eager tool. Compare opposite
// enumeration orders too: a cache hit in a single instance isn't proof of a content fingerprint.
fn fixture(reverse: bool, calls: &Arc<AtomicUsize>) -> ToolRegistry {
    let reg = ToolRegistry::new();
    let scope = ScopeId::new();
    let mut batch = Vec::new();
    for offset in 0..N {
        let i = if reverse { N - 1 - offset } else { offset };
        let (name, ns, op) = identity(i);
        let tool = Arc::new(FixtureTool::new(name, i, calls));
        if i == 0 {
            reg.register(scope, tool);
        } else {
            batch.push(((ns.to_owned(), op), tool as Arc<dyn KernelTool>));
        }
    }
    reg.try_register_external_batch(scope, "mcp", batch)
        .unwrap();
    let mut eager = FixtureTool::new("Read".into(), N, calls);
    eager.exposure = ToolExposure::Eager;
    reg.register(scope, Arc::new(eager));
    reg
}

fn legacy_bridge(lines: &[String]) -> Value {
    json!({
        "type":"function", "name":GET_TOOL_SPEC_NAME,
        "description":format!(
            "Load the full JSON input schema for one or more deferred tools before calling them via {CALL_DEFERRED_TOOL_NAME}.\nAvailable deferred tools:\n{}", lines.join("\n")
        ),
        "parameters":{"type":"object","properties":{"names":{"type":"array","items":{"type":"string"},
            "description":"Exact deferred tool names to inspect."}},"required":["names"],"additionalProperties":false}
    })
}

fn loaded(reg: &ToolRegistry, input: Value) -> Value {
    let result = reg.handle_get_tool_spec(&input);
    assert!(!result.is_error, "{}", result.content_for_llm);
    let payload = result.structured_result.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&result.content_for_llm).unwrap(),
        payload
    );
    payload
}

fn names(payload: &Value) -> Vec<&str> {
    payload["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect()
}

#[test]
fn compact_wire_halves_the_previous_one_line_index_and_is_content_stable() {
    let calls = Arc::new(AtomicUsize::new(0));
    let reg = fixture(false, &calls);
    let wire = reg.wire_tool_specs();
    assert_eq!(
        wire.iter()
            .map(|v| v["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Read", GET_TOOL_SPEC_NAME, CALL_DEFERRED_TOOL_NAME]
    );
    let description = wire[1]["description"].as_str().unwrap();
    for label in ["docs (", "docs-archive (", "docs_api/v2 (1)", "WebFetch"] {
        assert!(description.contains(label), "missing index entry: {label}");
    }
    assert!(!description.contains(&identity(199).0));
    assert_eq!(
        wire[1]["parameters"]["properties"]["query"]["type"],
        "string"
    );
    assert_eq!(
        wire[1]["parameters"]["properties"]["namespace"]["type"],
        "string"
    );
    assert!(wire[1]["parameters"].get("required").is_none());

    // Strong baseline: the old bridge already omitted full deferred schemas.
    // Only replace GetToolSpec; include both unchanged top-level tools in the cost.
    let lines: Vec<_> = (0..N)
        .map(|i| format!("- {}: {}", identity(i).0, FixtureTool::short(i)))
        .collect();
    let mut before = wire.clone();
    before[1] = legacy_bridge(&lines);
    let full_desc = before[1]["description"].as_str().unwrap().chars().count();
    let small_desc = description.chars().count();
    let full_chars = serde_json::to_string(&before).unwrap().chars().count();
    let compact_bytes = serde_json::to_string(&wire).unwrap();
    let small_chars = compact_bytes.chars().count();
    let full_tokens = flint_kernel::compaction::estimate_tokens(&Value::Array(before));
    let compact_tokens = flint_kernel::compaction::estimate_tokens(&Value::Array(wire.clone()));
    eprintln!("200 deferred: GetToolSpec description {full_desc} -> {small_desc} chars; tools {full_chars} -> {small_chars} chars; kernel-estimated tokens {full_tokens} -> {compact_tokens}");
    assert!(2 * small_desc <= full_desc);
    assert!(2 * small_chars <= full_chars);
    assert!(2 * compact_tokens <= full_tokens);

    let version = reg.catalog_fingerprint();
    let compiled_calls = calls.load(Ordering::Relaxed);
    assert_eq!(compiled_calls, N + 1);
    for _ in 0..5 {
        let clone = reg.clone();
        loaded(&clone, json!({"query":"audit-073"}));
        assert_eq!(clone.catalog_fingerprint(), version);
        assert_eq!(
            serde_json::to_string(&clone.wire_tool_specs()).unwrap(),
            compact_bytes
        );
    }
    assert_eq!(
        calls.load(Ordering::Relaxed),
        compiled_calls,
        "unchanged catalogs must not recompile"
    );
    let remount = fixture(true, &calls);
    assert_eq!(remount.catalog_fingerprint(), version);
    assert_eq!(
        serde_json::to_string(&remount.wire_tool_specs()).unwrap(),
        compact_bytes
    );
}

#[test]
fn discovery_intersects_filters_and_keeps_exact_name_order_missing_and_full_definitions() {
    let reg = fixture(false, &Arc::new(AtomicUsize::new(0)));
    let opaque = identity(73).0;
    let exact = loaded(
        &reg,
        json!({"names":[opaque,"not-registered","Read",opaque]}),
    );
    assert_eq!(names(&exact), [opaque.as_str(), "Read", opaque.as_str()]);
    assert_eq!(exact["missing"], json!(["not-registered"]));
    let full = &exact["tools"][0];
    assert_eq!(full["parameters"]["required"], json!(["record"]));
    assert!(full["description"].as_str().unwrap().contains("audit-073"));
    for selector in [
        json!({"name":opaque}),
        json!({"query":"  QUASAR  audit-073 "}),
        json!({"namespace":"docs_api/v2"}),
        json!({"namespace":"docs_api/v2","query":"lookup"}),
    ] {
        let found = loaded(&reg, selector);
        assert_eq!(found, json!({"tools":[full],"missing":[]}));
    }
    let docs = loaded(&reg, json!({"namespace":"docs"}));
    let expected: Vec<_> = (5..N).step_by(5).map(|i| identity(i).0).collect();
    assert_eq!(
        names(&docs),
        expected.iter().map(String::as_str).collect::<Vec<_>>()
    );
    for selector in [
        json!({"namespace":"docs","query":"quasar"}),
        json!({"namespace":"doc"}),
        json!({"query":"audit-200"}), // eager tool: exact lookups only
    ] {
        assert_eq!(loaded(&reg, selector), json!({"tools":[],"missing":[]}));
    }
    for invalid in [json!({}), json!({"query":"  "}), json!({"namespace":17})] {
        assert!(reg.handle_get_tool_spec(&invalid).is_error);
    }
}

#[test]
fn small_wire_is_unchanged_and_only_a_visible_handoff_invalidates_the_cache() {
    let calls = Arc::new(AtomicUsize::new(0));
    let reg = ToolRegistry::new();
    let active = ScopeId::new();
    let waiting = ScopeId::new();
    reg.register(
        active,
        Arc::new(FixtureTool::new("Local".into(), 7, &calls)),
    );
    let wire = reg.wire_tool_specs();
    assert_eq!(
        wire[0],
        legacy_bridge(&[format!("- Local: {}", FixtureTool::short(7))])
    );
    let version = reg.catalog_fingerprint();
    let replacement = || {
        let mut tool = FixtureTool::new("Local".into(), 7, &calls);
        tool.schema_revision = 2;
        Arc::new(tool) as Arc<dyn KernelTool>
    };
    reg.register(waiting, replacement());
    assert!(reg.try_register(ScopeId::new(), replacement()).is_err());
    assert_eq!(reg.catalog_fingerprint(), version);
    assert_eq!(reg.unregister_scope(waiting), 1);
    assert_eq!(reg.catalog_fingerprint(), version);
    reg.register(waiting, replacement());
    assert_eq!(reg.wire_tool_specs(), wire);
    assert_eq!(calls.load(Ordering::Relaxed), 1);

    assert_eq!(reg.unregister_scope(active), 1);
    // Only minLength changed. The small wire index is identical, but full schema
    // lookups and the content version must both move to the new active binding.
    assert_ne!(reg.catalog_fingerprint(), version);
    assert_eq!(reg.wire_tool_specs(), wire);
    assert_eq!(
        loaded(&reg, json!({"names":["Local"]}))["tools"][0]["parameters"]["properties"]["record"]
            ["minLength"],
        2
    );
    assert_eq!(reg.unregister_scope(waiting), 1);
    assert!(reg.wire_tool_specs().is_empty());
    assert_eq!(
        loaded(&reg, json!({"names":["Local"]}))["missing"],
        json!(["Local"])
    );
}

// Real request/response JSONL, including an ordinary tool result appended to the tail.
// Never use a lower token count as proof of compaction, a catalog change or system drift.
mod trace {
    use super::*;
    use flint_kernel::calltrace::{CachedRead, CallTrace, CallTraceReader, RequestChange::*};
    use flint_kernel::pricing::TurnUsage;

    #[test]
    fn first_divergence_separates_tools_model_instructions_compaction_and_plain_edits() {
        let tmp = tempfile::tempdir().unwrap();
        let mut trace = CallTrace::open(tmp.path().to_owned()).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let reg = fixture(false, &calls);
        let mut body = json!({"model":"model-a","instructions":"Use the workspace.",
            "tools":reg.wire_tool_specs(),"input":[{"role":"user","content":"one"},
            {"role":"assistant","content":"reply"},{"role":"user","content":"two"}]});
        let a = trace.record_request(&body, "input", 1, None);
        reg.register(
            ScopeId::new(),
            Arc::new(FixtureTool::new("NewDeferred".into(), N + 1, &calls)),
        );
        body["tools"] = json!(reg.wire_tool_specs());
        let b = trace.record_request(&body, "input", 2, None);
        body["model"] = json!("model-b");
        let c = trace.record_request(&body, "input", 3, None);
        body["instructions"] = json!("New system instructions.");
        let d = trace.record_request(&body, "input", 4, None);

        let original = body["input"].as_array().unwrap();
        let next = vec![
            json!({"role":"user","content":"Summary of one."}),
            original[2].clone(),
        ];
        trace.record_edit(5, "compaction", original, &next);
        body["input"] = Value::Array(next);
        let e = trace.record_request(&body, "input", 5, None);
        body["input"].as_array_mut().unwrap().truncate(1); // unannotated rewind
        let f = trace.record_request(&body, "input", 6, None);
        body["input"]
            .as_array_mut()
            .unwrap()
            .push(json!({"role":"user","content":"new task"}));
        let g = trace.record_request(&body, "input", 7, None);

        let reader = CallTraceReader::open(tmp.path());
        for (lo, hi, cause, item) in [
            (a, b, ToolCatalogChanged, None),
            (b, c, ModelChanged, None),
            (c, d, SystemDrift, None),
            (d, e, Compaction, Some(0)),
            (e, f, ItemsChanged, Some(1)),
        ] {
            let report = reader.first_divergence(lo, hi).unwrap();
            assert_eq!(report.changes, [cause], "requests {lo}..{hi}");
            assert_eq!(report.first_changed_item, item);
        }
        let append = reader.first_divergence(f, g).unwrap();
        assert!(append.changes.is_empty());
        assert_eq!(append.first_changed_item, None);
        assert!(reader.first_divergence(g, a).is_none());
    }

    #[test]
    fn system_drift_in_a_chat_message_is_not_a_generic_history_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let mut trace = CallTrace::open(tmp.path().to_owned()).unwrap();
        let mut body = json!({"model":"chat","messages":[{"role":"system","content":"first"},
            {"role":"developer","content":"Read only."},{"role":"user","content":"hello"}]});
        let n1 = trace.record_request(&body, "messages", 1, None);
        body["messages"][1]["content"] = json!("Updated instructions.");
        let n2 = trace.record_request(&body, "messages", 2, None);
        let reader = CallTraceReader::open(tmp.path());
        assert_eq!(reader.requests[&n1]["frame"], reader.requests[&n2]["frame"]);
        let report = reader.first_divergence(n1, n2).unwrap();
        assert_eq!(report.changes, [SystemDrift]);
        assert_eq!(report.first_changed_item, Some(1));
    }

    #[test]
    fn missing_provider_metric_reported_zero_and_no_receipt_are_different() {
        let tmp = tempfile::tempdir().unwrap();
        let mut trace = CallTrace::open(tmp.path().to_owned()).unwrap();
        let body = json!({"model":"chat","messages":[{"role":"user","content":"hi"}]});
        let ids: Vec<_> = (0..5)
            .map(|_| trace.record_request(&body, "messages", 1, None))
            .collect();
        let usage = |count, available| TurnUsage {
            input_tokens: 8192,
            cached_tokens: count,
            cached_tokens_available: available,
            ..Default::default()
        };
        // Deliberately out of order and all in one turn. Pair by send ID, not time.
        trace.record_response_with_usage(ids[2], &usage(0, true), Default::default());
        trace.record_response_with_usage(ids[0], &usage(4096, true), Default::default());
        trace.record_response_with_usage(ids[1], &usage(0, false), Default::default());
        trace.record_response(
            ids[3],
            true,
            json!({"usage":{"cached_tokens":0}})
                .as_object()
                .unwrap()
                .clone(),
        ); // old normalized zero lost the availability bit
        let r = CallTraceReader::open(tmp.path());
        let report = r.first_divergence(ids[0], ids[1]).unwrap();
        assert!(
            report.changes.is_empty(),
            "an absent counter did not break this prefix"
        );
        assert_eq!(report.previous_cached_read, CachedRead::Reported(4096));
        assert_eq!(report.cached_read, CachedRead::NotReported);
        assert_eq!(r.cached_read(ids[2]), CachedRead::Reported(0));
        assert_eq!(r.cached_read(ids[3]), CachedRead::Unknown);
        assert_eq!(r.cached_read(ids[4]), CachedRead::Unknown);
    }
}
