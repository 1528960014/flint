//! Programmatic Tool Calling (`RunCode`) powered by embedded `oxc` + `rquickjs` (Decision A1).
//!
//! Pipeline:
//! 1. Wrap user TypeScript/JavaScript snippet inside `async function __ptc_main() { ... }`.
//! 2. Strip TypeScript syntax into plain ES2022 JS via `oxc 0.138.0` (zero external Node/Bun).
//! 3. Execute inside a hardened `rquickjs 0.9` sandbox (32 MB memory cap, 512 KB stack cap,
//!    wall-clock + cancellation interrupt handler, zero ambient FS/network globals).
//! 4. Expose `tools.<ToolName>(args)` proxy that re-enters `flint_kernel::invoke_registered_tool`,
//!    preserving every `before_tool_call` / `PermissionPort` / `CheckpointPort` / `after_tool_call`
//!    and `KernelEvent` invariant.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use oxc::allocator::Allocator;
use oxc::codegen::Codegen;
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use oxc::transformer::{TransformOptions, Transformer};
use rquickjs::promise::MaybePromise;
use rquickjs::{Context, Function, Runtime};
use serde_json::{json, Value};

use flint_kernel::{
    invoke_registered_tool, ExtensionRuntime, KernelTool, ToolCtx, ToolError, ToolExposure,
    ToolOutput, ToolRegistry, ToolUpdateSink,
};

pub const RUN_CODE_TOOL_NAME: &str = "RunCode";

const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const MAX_TIMEOUT_MS: u64 = 60_000;
const SANDBOX_MEMORY_LIMIT_BYTES: usize = 32 * 1024 * 1024;
const SANDBOX_MAX_STACK_BYTES: usize = 512 * 1024;
const MAX_SUBTOOL_CALLS: usize = 64;
const MAX_CONSOLE_LINES: usize = 200;
const MAX_CONSOLE_BYTES: usize = 64 * 1024;
const MAX_OUTPUT_CHARS: usize = 32 * 1024;

/// Embedded TypeScript/JavaScript sandbox tool for Programmatic Tool Calling (PTC).
pub struct RunCodeTool {
    tools: ToolRegistry,
    extensions: ExtensionRuntime,
}

impl RunCodeTool {
    pub fn new(tools: ToolRegistry, extensions: ExtensionRuntime) -> Self {
        Self { tools, extensions }
    }
}

/// Strip TypeScript type annotations from a `RunCode` body and wrap it in `__ptc_main()`.
pub fn transpile_ptc_typescript(code: &str) -> Result<String, String> {
    let wrapped = format!("async function __ptc_main() {{\n{code}\n}}\n");
    let allocator = Allocator::default();
    let source_type = SourceType::ts();

    let parser_ret = Parser::new(&allocator, &wrapped, source_type).parse();
    if !parser_ret.diagnostics.is_empty() {
        let msgs: Vec<String> = parser_ret
            .diagnostics
            .iter()
            .take(5)
            .map(|e| e.to_string())
            .collect();
        return Err(format!("TypeScript parse error:\n{}", msgs.join("\n")));
    }

    let mut program = parser_ret.program;
    let semantic_ret = SemanticBuilder::new().build(&program);
    if !semantic_ret.diagnostics.is_empty() {
        let msgs: Vec<String> = semantic_ret
            .diagnostics
            .iter()
            .take(5)
            .map(|e| e.to_string())
            .collect();
        return Err(format!("TypeScript semantic error:\n{}", msgs.join("\n")));
    }

    let scoping = semantic_ret.semantic.into_scoping();
    let transform_opts = TransformOptions::default();
    let transform_ret = Transformer::new(&allocator, Path::new("ptc_script.ts"), &transform_opts)
        .build_with_scoping(scoping, &mut program);
    if transform_ret.diagnostics.has_errors() {
        let msgs: Vec<String> = transform_ret
            .diagnostics
            .iter()
            .take(5)
            .map(|e| e.to_string())
            .collect();
        return Err(format!("TypeScript transform error:\n{}", msgs.join("\n")));
    }

    Ok(Codegen::new().build(&program).code)
}

fn resolve_tool_name(registry: &ToolRegistry, requested: &str) -> Option<String> {
    if registry.get(requested).is_some() {
        return Some(requested.to_string());
    }
    let normalized = requested
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect::<String>();
    registry.list_names().into_iter().find(|candidate| {
        candidate
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase())
            .collect::<String>()
            == normalized
    })
}

struct PtcExecutionSummary {
    return_value: Value,
    logs: Vec<String>,
    subtool_calls: usize,
    subtool_names: Vec<String>,
}

fn run_ptc_in_sandbox(
    transpiled_js: String,
    timeout: Duration,
    tools: ToolRegistry,
    extensions: ExtensionRuntime,
    ctx: ToolCtx,
    rt_handle: tokio::runtime::Handle,
) -> Result<PtcExecutionSummary, String> {
    let started = Instant::now();
    let timed_out = Arc::new(AtomicBool::new(false));
    let cancelled_flag = Arc::new(AtomicBool::new(false));

    let runtime = Runtime::new().map_err(|e| format!("failed to create QuickJS runtime: {e}"))?;
    runtime.set_memory_limit(SANDBOX_MEMORY_LIMIT_BYTES);
    runtime.set_max_stack_size(SANDBOX_MAX_STACK_BYTES);

    let to_flag = Arc::clone(&timed_out);
    let cancel_flag = Arc::clone(&cancelled_flag);
    let cancel_token = ctx.cancel.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        if cancel_token.is_cancelled() {
            cancel_flag.store(true, Ordering::Relaxed);
            return true;
        }
        if started.elapsed() >= timeout {
            to_flag.store(true, Ordering::Relaxed);
            return true;
        }
        false
    })));

    let context =
        Context::full(&runtime).map_err(|e| format!("failed to create QuickJS context: {e}"))?;

    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let log_bytes = Arc::new(AtomicUsize::new(0));
    let subtool_calls = Arc::new(AtomicUsize::new(0));
    let subtool_names: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let result_json: String = context.with(|js_ctx| {
        let globals = js_ctx.globals();

        // Console capture bridge.
        let logs_sink = Arc::clone(&logs);
        let log_bytes_sink = Arc::clone(&log_bytes);
        let log_fn = Function::new(js_ctx.clone(), move |level: String, line: String| {
            let Ok(mut guard) = logs_sink.lock() else {
                return;
            };
            if guard.len() >= MAX_CONSOLE_LINES {
                return;
            }
            let entry = if level == "log" {
                line
            } else {
                format!("[{level}] {line}")
            };
            let next_bytes = log_bytes_sink.fetch_add(entry.len() + 1, Ordering::Relaxed);
            if next_bytes < MAX_CONSOLE_BYTES {
                guard.push(entry);
            }
        })
        .map_err(|e| format!("register console bridge: {e}"))?;
        globals
            .set("__ptc_log", log_fn)
            .map_err(|e| format!("bind __ptc_log: {e}"))?;

        // Available tool catalog helper (`tools.list()`).
        let tools_for_list = tools.clone();
        let list_fn = Function::new(js_ctx.clone(), move || -> String {
            let names: Vec<String> = tools_for_list
                .list_names()
                .into_iter()
                .filter(|n| n != RUN_CODE_TOOL_NAME)
                .collect();
            serde_json::to_string(&names).unwrap_or_else(|_| "[]".to_string())
        })
        .map_err(|e| format!("register tool list bridge: {e}"))?;
        globals
            .set("__ptc_list_tools", list_fn)
            .map_err(|e| format!("bind __ptc_list_tools: {e}"))?;

        // Re-entrant tool execution bridge (preserves hooks, PermissionPort, CheckpointPort).
        let tools_for_call = tools.clone();
        let exts_for_call = extensions.clone();
        let ctx_for_call = ctx.clone();
        let call_counter = Arc::clone(&subtool_calls);
        let call_names = Arc::clone(&subtool_names);
        let handle_for_call = rt_handle.clone();

        let call_fn = Function::new(
            js_ctx.clone(),
            move |tool_name: String, args_json: String| -> String {
                if ctx_for_call.cancel.is_cancelled() {
                    return json!({ "ok": false, "text": "execution cancelled" }).to_string();
                }
                if started.elapsed() >= timeout {
                    return json!({ "ok": false, "text": "RunCode timeout exceeded" }).to_string();
                }

                let seq = call_counter.fetch_add(1, Ordering::Relaxed) + 1;
                if seq > MAX_SUBTOOL_CALLS {
                    return json!({
                        "ok": false,
                        "text": format!("sub-tool call limit exceeded (max {MAX_SUBTOOL_CALLS} calls per RunCode invocation)")
                    })
                    .to_string();
                }

                let Some(resolved_name) = resolve_tool_name(&tools_for_call, &tool_name) else {
                    return json!({
                        "ok": false,
                        "text": format!("unknown tool `{tool_name}`")
                    })
                    .to_string();
                };
                if resolved_name == RUN_CODE_TOOL_NAME {
                    return json!({
                        "ok": false,
                        "text": "recursive RunCode invocation is forbidden"
                    })
                    .to_string();
                }

                let parsed_args: Value = match serde_json::from_str(&args_json) {
                    Ok(v) => v,
                    Err(e) => {
                        return json!({
                            "ok": false,
                            "text": format!("invalid arguments JSON for `{resolved_name}`: {e}")
                        })
                        .to_string();
                    }
                };

                if let Ok(mut names) = call_names.lock() {
                    names.push(resolved_name.clone());
                }

                let child_call_id = format!("{}:ptc:{seq}", ctx_for_call.call_id);
                let out = handle_for_call.block_on(invoke_registered_tool(
                    RUN_CODE_TOOL_NAME,
                    &resolved_name,
                    &child_call_id,
                    parsed_args,
                    &tools_for_call,
                    &exts_for_call,
                    &ctx_for_call.ports,
                    &ctx_for_call.config,
                    &ctx_for_call.session_id,
                    &ctx_for_call.session_dir,
                    &ctx_for_call.turn_id,
                    ctx_for_call.cancel.clone(),
                ));

                json!({
                    "ok": !out.is_error,
                    "text": out.content_for_llm,
                    "data": out.structured_result,
                })
                .to_string()
            },
        )
        .map_err(|e| format!("register tool call bridge: {e}"))?;
        globals
            .set("__ptc_call_tool", call_fn)
            .map_err(|e| format!("bind __ptc_call_tool: {e}"))?;

        // Bootstrap sandbox globals (`console`, `tools` Proxy, runner harness).
        js_ctx
            .eval::<(), _>(
                r#"
                (function() {
                  function formatArg(v) {
                    if (typeof v === "string") return v;
                    if (v instanceof Error) return v.stack || v.message || String(v);
                    try { return JSON.stringify(v); } catch (_) { return String(v); }
                  }
                  globalThis.console = {
                    log: (...a) => __ptc_log("log", a.map(formatArg).join(" ")),
                    info: (...a) => __ptc_log("info", a.map(formatArg).join(" ")),
                    warn: (...a) => __ptc_log("warn", a.map(formatArg).join(" ")),
                    error: (...a) => __ptc_log("error", a.map(formatArg).join(" ")),
                  };
                  function invokeTool(name, args) {
                    const payload = args === undefined ? "{}" : JSON.stringify(args);
                    const raw = __ptc_call_tool(String(name), payload);
                    const parsed = JSON.parse(raw);
                    if (!parsed.ok) {
                      const err = new Error(parsed.text || ("Tool failed: " + name));
                      err.toolName = name;
                      throw err;
                    }
                    return { ok: true, text: parsed.text || "", data: parsed.data ?? null };
                  }
                  globalThis.tools = new Proxy({
                    list() { return JSON.parse(__ptc_list_tools()); },
                    async call(name, args) { return invokeTool(name, args); },
                  }, {
                    get(target, prop) {
                      if (prop in target) return target[prop];
                      if (typeof prop !== "string") return undefined;
                      return async function(args) { return invokeTool(prop, args); };
                    }
                  });
                })();
                "#,
            )
            .map_err(|e| format!("bootstrap PTC runtime failed: {e}"))?;

        // Evaluate transpiled user `__ptc_main` definition.
        js_ctx.eval::<(), _>(transpiled_js).map_err(|e| {
            format_sandbox_error(&timed_out, &cancelled_flag, timeout, format!("eval: {e}"))
        })?;

        // Invoke `__ptc_main()` and serialize either its resolved value or any JS rejection cleanly
        // so the model receives the exact error message instead of opaque QuickJS exception wrappers.
        js_ctx
            .eval::<(), _>(
                r#"
                globalThis.__ptc_run = function() {
                  return Promise.resolve()
                    .then(() => __ptc_main())
                    .then(
                      (val) => {
                        try {
                          return JSON.stringify({ ok: true, value: val === undefined ? null : val });
                        } catch (_) {
                          return JSON.stringify({ ok: true, value: String(val) });
                        }
                      },
                      (err) => {
                        const msg = err && typeof err === "object"
                          ? (err.message || String(err))
                          : String(err);
                        return JSON.stringify({ ok: false, error: msg });
                      }
                    );
                };
                "#,
            )
            .map_err(|e| format!("bootstrap __ptc_run failed: {e}"))?;

        let run_fn: Function = globals
            .get("__ptc_run")
            .map_err(|e| format!("lookup __ptc_run: {e}"))?;
        let maybe: MaybePromise = run_fn.call(()).map_err(|e| {
            format_sandbox_error(&timed_out, &cancelled_flag, timeout, format!("call: {e}"))
        })?;

        loop {
            if ctx.cancel.is_cancelled() || cancelled_flag.load(Ordering::Relaxed) {
                return Err("RunCode cancelled".to_string());
            }
            if started.elapsed() >= timeout || timed_out.load(Ordering::Relaxed) {
                return Err(format!(
                    "RunCode execution timed out after {}ms",
                    timeout.as_millis()
                ));
            }
            match maybe.result::<String>() {
                Some(Ok(json_str)) => break Ok(json_str),
                Some(Err(e)) => {
                    break Err(format_sandbox_error(
                        &timed_out,
                        &cancelled_flag,
                        timeout,
                        format!("runtime error: {e}"),
                    ));
                }
                None => {
                    if !js_ctx.execute_pending_job() {
                        break Err(
                            "RunCode returned an unsettled Promise with no runnable jobs"
                                .to_string(),
                        );
                    }
                }
            }
        }
    })?;

    let envelope: Value = serde_json::from_str(&result_json)
        .unwrap_or_else(|_| json!({ "ok": true, "value": result_json }));
    if envelope.get("ok").and_then(Value::as_bool) == Some(false) {
        let msg = envelope
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("RunCode script failed")
            .to_string();
        return Err(msg);
    }
    let return_value = envelope.get("value").cloned().unwrap_or(Value::Null);
    let collected_logs = logs.lock().map(|g| g.clone()).unwrap_or_default();
    let called_names = subtool_names.lock().map(|g| g.clone()).unwrap_or_default();

    Ok(PtcExecutionSummary {
        return_value,
        logs: collected_logs,
        subtool_calls: subtool_calls.load(Ordering::Relaxed),
        subtool_names: called_names,
    })
}

fn format_sandbox_error(
    timed_out: &AtomicBool,
    cancelled: &AtomicBool,
    timeout: Duration,
    fallback: String,
) -> String {
    if cancelled.load(Ordering::Relaxed) {
        "RunCode cancelled".to_string()
    } else if timed_out.load(Ordering::Relaxed) {
        format!(
            "RunCode execution timed out after {}ms",
            timeout.as_millis()
        )
    } else {
        fallback
    }
}

#[async_trait]
impl KernelTool for RunCodeTool {
    fn name(&self) -> &str {
        RUN_CODE_TOOL_NAME
    }

    fn description(&self) -> String {
        "Execute a sandboxed TypeScript/JavaScript snippet (Programmatic Tool Calling) with access to `await tools.<ToolName>(args)` (e.g., `tools.Read`, `tools.Grep`, `tools.Glob`, `tools.Edit`, `tools.ExecCommand`, or `tools.list()`). Every `tools.*` call returns `{ ok: true, text: string, data: any }` (or throws an Error on failure) and goes through standard workspace permissions & checkpoints. Use this to batch multi-file reads, filter/aggregate large outputs in JS memory, or orchestrate structured multi-step edits without flooding context. Top-level `await` and `return` are supported.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": "TypeScript or JavaScript body executed inside an async function. Use `await tools.<ToolName>(args)`, `console.log(...)`, and `return <result>`."
                },
                "timeout_ms": {
                    "type": "integer",
                    "description": "Execution timeout in milliseconds (default 15000, max 60000)."
                },
                "description": {
                    "type": "string",
                    "description": "Short human-readable summary of what this script computes or modifies."
                }
            },
            "required": ["code"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn display_description(&self, input: &Value) -> String {
        if let Some(desc) = input
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return format!("RunCode: {desc}");
        }
        let lines = input
            .get("code")
            .and_then(Value::as_str)
            .map(|c| c.lines().count())
            .unwrap_or(0);
        format!("RunCode ({lines} lines)")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let code = input
            .get("code")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("missing `code` string".into()))?;
        if code.trim().is_empty() {
            return Err(ToolError::InvalidInput("`code` must not be empty".into()));
        }

        let timeout_ms = input
            .get("timeout_ms")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(100, MAX_TIMEOUT_MS);
        let timeout = Duration::from_millis(timeout_ms);

        let transpiled = match transpile_ptc_typescript(code) {
            Ok(js) => js,
            Err(err) => return Ok(ToolOutput::error(err)),
        };

        let tools = self.tools.clone();
        let extensions = self.extensions.clone();
        let ctx_cloned = ctx.clone();
        let rt_handle = tokio::runtime::Handle::current();

        let outcome = tokio::task::spawn_blocking(move || {
            run_ptc_in_sandbox(transpiled, timeout, tools, extensions, ctx_cloned, rt_handle)
        })
        .await
        .map_err(|e| ToolError::Execution(format!("RunCode worker panicked: {e}")))?;

        match outcome {
            Ok(summary) => {
                let mut sections = Vec::new();
                if !summary.logs.is_empty() {
                    sections.push(format!("Console:\n{}", summary.logs.join("\n")));
                }
                if !summary.return_value.is_null() {
                    let rendered = match &summary.return_value {
                        Value::String(s) => s.clone(),
                        other => serde_json::to_string_pretty(other).unwrap_or_default(),
                    };
                    sections.push(format!("Result:\n{rendered}"));
                }
                if sections.is_empty() {
                    sections.push(format!(
                        "(completed with no return value; {} sub-tool calls)",
                        summary.subtool_calls
                    ));
                }
                let mut text = sections.join("\n\n");
                if text.chars().count() > MAX_OUTPUT_CHARS {
                    let truncated: String = text.chars().take(MAX_OUTPUT_CHARS).collect();
                    text = format!(
                        "{truncated}\n\n[RunCode output truncated at {MAX_OUTPUT_CHARS} chars]"
                    );
                }
                Ok(ToolOutput {
                    content_for_llm: text,
                    structured_result: Some(json!({
                        "returnValue": summary.return_value,
                        "logs": summary.logs,
                        "subtoolCalls": summary.subtool_calls,
                        "subtoolNames": summary.subtool_names,
                    })),
                    images: Vec::new(),
                    output_path: None,
                    is_error: false,
                })
            }
            Err(err) => Ok(ToolOutput::error(err)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{GrepTool, ReadTool, WriteTool};
    use flint_kernel::{
        noop_update_sink, ApprovalDecision, HostPorts, KernelConfig, PermissionPort,
        PermissionRequest, ScopeId,
    };
    use tokio_util::sync::CancellationToken;

    struct DenyAllPermissions;

    #[async_trait]
    impl PermissionPort for DenyAllPermissions {
        async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
            ApprovalDecision::Deny(format!("blocked {}", req.tool_name))
        }
    }

    #[tokio::test]
    async fn run_code_strips_typescript_and_composes_tools() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "hello world\nneedle=42\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "other\nneedle=99\n").unwrap();

        let tools = ToolRegistry::new();
        let scope = ScopeId::new();
        tools.register(scope, Arc::new(ReadTool));
        tools.register(scope, Arc::new(GrepTool));
        let exts = ExtensionRuntime::new();
        let run_code = RunCodeTool::new(tools.clone(), exts);
        tools.register(scope, Arc::new(RunCodeTool::new(tools.clone(), ExtensionRuntime::new())));

        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let ctx = ToolCtx {
            session_id: "s1".into(),
            session_dir: dir.path().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        let ts_code = r#"
            interface HitSummary { count: number; lines: string[]; }
            const grepRes = await tools.Grep({ pattern: "needle=" });
            const lines: string[] = grepRes.text.split("\n").filter((l: string) => l.includes("needle="));
            const aRes = await tools.read({ path: "a.txt" });
            console.log("checked a.txt len=" + aRes.text.length);
            const summary: HitSummary = { count: lines.length, lines };
            return summary;
        "#;

        let out = run_code
            .execute(json!({ "code": ts_code }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(!out.is_error, "unexpected error: {}", out.content_for_llm);
        assert!(out.content_for_llm.contains("\"count\": 2"));
        assert!(out.content_for_llm.contains("checked a.txt len="));
        let structured = out.structured_result.unwrap();
        assert_eq!(structured["subtoolCalls"], 2);
    }

    #[tokio::test]
    async fn run_code_enforces_permission_port_and_timeout_and_recursion_guard() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolRegistry::new();
        let scope = ScopeId::new();
        tools.register(scope, Arc::new(WriteTool));
        let exts = ExtensionRuntime::new();
        let run_code = RunCodeTool::new(tools.clone(), exts);
        tools.register(scope, Arc::new(RunCodeTool::new(tools.clone(), ExtensionRuntime::new())));

        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let mut ports = HostPorts::local_default(dir.path());
        ports.permissions = Arc::new(DenyAllPermissions);
        let ctx = ToolCtx {
            session_id: "s1".into(),
            session_dir: dir.path().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        // 1. PermissionPort denial must propagate (cannot bypass permissions!).
        let denied = run_code
            .execute(
                json!({ "code": r#"await tools.Write({ path: "evil.txt", content: "nope" });"# }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(denied.is_error);
        assert!(denied.content_for_llm.contains("permission denied"));
        assert!(!dir.path().join("evil.txt").exists());

        // 2. Recursion guard rejects `tools.RunCode(...)`.
        let recursive = run_code
            .execute(
                json!({ "code": r#"await tools.RunCode({ code: "return 1;" });"# }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(recursive.is_error);
        assert!(recursive.content_for_llm.contains("recursive"));

        // 3. Infinite loop is cleanly interrupted by timeout.
        let timed = run_code
            .execute(
                json!({ "code": "while (true) {}", "timeout_ms": 150 }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(timed.is_error);
        assert!(timed.content_for_llm.contains("timed out"));
    }
}
