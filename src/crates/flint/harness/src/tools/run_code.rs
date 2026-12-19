//! Programmatic Tool Calling (`RunCode`) powered by embedded `oxc` + `rquickjs` (Decision A1).
//!
//! Pipeline:
//! 1. Wrap user TypeScript/JavaScript snippet inside `async function __ptc_main() { ... }`.
//! 2. Strip TypeScript syntax into plain ES2022 JS via `oxc 0.138.0` (zero external Node/Bun).
//! 3. Execute inside a hardened `rquickjs 0.9` sandbox (32 MB memory cap, 512 KB stack cap,
//!    wall-clock + cancellation interrupt handler, zero ambient FS/network globals).
//! 4. Expose `tools.<ToolName>(args)` proxy that re-enters `flint_kernel::invoke_registered_tool`,
//!    preserving every `before_tool_call` / `PermissionPort` / `CheckpointPort` / `after_tool_call`
//!    and `KernelEvent` invariant. Individual calls and single-submission `tools.readBatch`
//!    share a bounded Tokio queue; QuickJS settles their Promises on its own thread.

use std::cell::{Cell, RefCell};
use std::path::Path;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::{future::LocalBoxFuture, stream::FuturesUnordered, FutureExt, StreamExt};
use oxc::allocator::Allocator;
use oxc::codegen::Codegen;
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use oxc::transformer::{TransformOptions, Transformer};
use rquickjs::promise::MaybePromise;
use rquickjs::{Array, Context, Ctx, Function, Runtime};
use serde_json::{json, Value};

use flint_kernel::{
    invoke_registered_tool, ApprovalDecision, ExtensionRuntime, KernelExtension, KernelTool,
    PermissionIntent, PermissionPort, PermissionRequest, ScopeId, ToolCallDecision, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolRegistry, ToolUpdateSink,
};
use tokio::sync::{oneshot, Semaphore};
use tokio_util::sync::CancellationToken;

pub const RUN_CODE_TOOL_NAME: &str = "RunCode";

const MIN_TIMEOUT_MS: u64 = 100;
const DEFAULT_TIMEOUT_MS: u64 = 60_000;
const MAX_TIMEOUT_MS: u64 = 300_000;
// Local shell cancellation allows up to 3s to reap its process tree. This grace
// is for already-started host cleanup, never extra time on the RunCode caller.
const CHILD_CLEANUP_GRACE: Duration = Duration::from_secs(5);
const SANDBOX_MEMORY_LIMIT_BYTES: usize = 32 * 1024 * 1024;
const SANDBOX_MAX_STACK_BYTES: usize = 512 * 1024;
const MAX_SUBTOOL_CALLS: usize = 64;
const MAX_PTC_PARALLEL_READS: usize = 8;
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

fn resolve_tool(registry: &ToolRegistry, requested: &str) -> Option<Arc<dyn KernelTool>> {
    if let Some(tool) = registry.get(requested) {
        return Some(tool);
    }
    let normalized = requested
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect::<String>();
    registry
        .list_names()
        .into_iter()
        .find(|candidate| {
            candidate
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .map(|c| c.to_ascii_lowercase())
                .collect::<String>()
                == normalized
        })
        .and_then(|name| registry.get(&name))
}

fn execution_timeout(input: &Value) -> Duration {
    Duration::from_millis(
        input
            .get("timeout_ms")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    )
}

fn timeout_message(timeout: Duration) -> String {
    let ms = timeout.as_millis();
    if ms < u128::from(MAX_TIMEOUT_MS) {
        format!("RunCode execution timed out after {ms}ms. Set a larger `timeout_ms` (up to {MAX_TIMEOUT_MS}), or use `ExecCommand` directly or `job_start` for long-running commands.")
    } else {
        format!("RunCode execution timed out after {ms}ms (maximum). Use `ExecCommand` directly or `job_start` for long-running commands.")
    }
}

// A deadline must be able to interrupt a pending approval or a future which doesn't
// watch ToolCtx.cancel. Interrupt *inside* the permission/execute stages, not by
// detaching the whole kernel call: it still produces its own hooks and terminal event.
struct PtcPermissions {
    inner: Arc<dyn PermissionPort>,
    cancel: CancellationToken,
}

#[async_trait]
impl PermissionPort for PtcPermissions {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => ApprovalDecision::Deny("RunCode interrupted".into()),
            decision = self.inner.authorize(req) => decision,
        }
    }
}

struct PtcChild {
    tool: Arc<dyn KernelTool>,
    // Keep the successor blocked until completion unless both the final read
    // classification and the real PermissionPort have admitted execution.
    next: Mutex<Option<Ticket>>,
    admitted_read: AtomicBool,
    deadline: Instant,
}

impl PtcChild {
    fn new(tool: Arc<dyn KernelTool>, next: Ticket, deadline: Instant) -> Self {
        Self {
            tool,
            next: Mutex::new(Some(next)),
            admitted_read: AtomicBool::new(false),
            deadline,
        }
    }
}

#[async_trait]
impl KernelTool for PtcChild {
    fn name(&self) -> &str {
        self.tool.name()
    }
    fn description(&self) -> String {
        self.tool.description()
    }
    fn input_schema(&self) -> Value {
        self.tool.input_schema()
    }
    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        self.tool.permission_intents(input, ctx)
    }
    fn display_description(&self, input: &Value) -> String {
        self.tool.display_description(input)
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        // Give in-flight commands time to reap processes and mutations time to
        // record checkpoints. Never hold a worker indefinitely for a child that
        // ignores cancellation; let the kernel emit its normal terminal event.
        let execution = async {
            // Check on the first poll, including if cancellation won the select
            // before the inner tool ever ran. Cleanup must not start a new write.
            if ctx.cancel.is_cancelled() || Instant::now() >= self.deadline {
                return Err(ToolError::Cancelled);
            }
            if self.admitted_read.load(Ordering::Acquire) {
                if let Some(ticket) = self.next.lock().unwrap().take() {
                    let _ = ticket.send(());
                }
            }
            self.tool.execute(input, ctx, update).await
        };
        tokio::pin!(execution);
        tokio::select! {
            biased;
            result = &mut execution => result,
            _ = ctx.cancel.cancelled() => tokio::time::timeout(CHILD_CLEANUP_GRACE, execution)
                .await
                .unwrap_or_else(|_| Err(ToolError::Execution(format!(
                    "RunCode interrupted: {} did not confirm cleanup within {}s",
                    self.name(), CHILD_CLEANUP_GRACE.as_secs()
                )))),
        }
    }
}

// concurrency_safe alone is not a read capability (shell and external tools may
// also report true). Use the resolved native name and the actual child context.
// ToolExposure is wire visibility, not authority: deferred tools stay callable by
// name through RunCode and direct invocation.
fn confirmed_read(tool: &dyn KernelTool, args: &Value, ctx: &ToolCtx) -> bool {
    matches!(
        tool.name(),
        "Read" | "Ls" | "FileStats" | "Glob" | "Grep" | "read_files"
    ) && tool.concurrency_safe(args)
        && tool
            .permission_intents(args, ctx)
            .iter()
            .all(|intent| matches!(intent, PermissionIntent::ReadPath { .. }))
}

struct PtcHost {
    tools: ToolRegistry,
    extensions: ExtensionRuntime,
    ctx: ToolCtx,
    names: Arc<Mutex<Vec<String>>>,
    slots: Semaphore,
    width: u32,
    timeout: Duration,
    deadline: Instant,
}

// Each submission owns the next FIFO ticket. Dropping it after the kernel
// terminal event admits its successor. ONLY a confirmed read can hand it off
// early; it still owns one global slot through its after-hook and completion.
type Ticket = oneshot::Sender<()>;
type Predecessor = Option<oneshot::Receiver<()>>;

struct PtcRequest {
    name: String,
    args_json: Result<String, String>,
    call_id: String,
    // A readBatch may narrow (never increase) the shared per-program limit.
    batch: Option<Arc<Semaphore>>,
}

// Invoke the real hooks exactly once, under the kernel's normal event/denial
// machinery. This is the last async gate before ToolStarted and permissions:
// a hook can turn an initially parallel read into an exclusive operation.
struct ReadAdmission {
    host: Arc<PtcHost>,
    child: Arc<PtcChild>,
    ctx: ToolCtx,
    batch_only: bool,
}

#[async_trait]
impl KernelExtension for ReadAdmission {
    fn id(&self) -> &str {
        "ptc-read-admission"
    }

    async fn before_tool_call(&self, name: &str, id: &str, input: &Value) -> ToolCallDecision {
        let admit = async {
            let args = self
                .host
                .extensions
                .run_before_tool_call(name, id, input.clone())
                .await?;
            self.host.check_live()?;
            if confirmed_read(self.child.tool.as_ref(), &args, &self.ctx) {
                self.child.admitted_read.store(true, Ordering::Release);
            } else if self.batch_only {
                return Err(format!("readBatch: `{name}` is not read-only after hooks"));
            } else {
                // We hold one slot and still own the next ticket. Once all
                // other slots are free no one can race the upgraded writer.
                let _drained = self
                    .host
                    .slots
                    .acquire_many(self.host.width - 1)
                    .await
                    .unwrap();
                self.host.check_live()?;
            }
            Ok(args)
        };
        match tokio::select! {
            biased;
            _ = self.ctx.cancel.cancelled() => Err("RunCode cancelled".into()),
            result = admit => result,
        } {
            Ok(args) => ToolCallDecision::RewriteArgs(args),
            Err(reason) => ToolCallDecision::Deny(reason),
        }
    }

    async fn after_tool_call(&self, name: &str, id: &str, args: &Value, out: &mut ToolOutput) {
        self.host
            .extensions
            .run_after_tool_call(name, id, args, out)
            .await;
    }
}

impl PtcHost {
    fn check_live(&self) -> Result<(), String> {
        if self.ctx.cancel.is_cancelled() {
            Err("RunCode cancelled".into())
        } else if Instant::now() >= self.deadline {
            Err(timeout_message(self.timeout))
        } else {
            Ok(())
        }
    }

    async fn dispatch(self: Arc<Self>, req: PtcRequest, prev: Predecessor, next: Ticket) -> String {
        let mut ctx = self.ctx.clone();
        ctx.call_id = req.call_id;
        let mut name = req.name;
        let run = async {
            let reserve = async {
                if let Some(prev) = prev {
                    let _ = prev.await;
                }
                self.check_live()?;
                // Resolve against the live catalog after preceding barriers.
                let tool = resolve_tool(&self.tools, &name);
                if let Some(tool) = &tool {
                    name = tool.name().to_owned();
                }
                let args: Value = serde_json::from_str(&req.args_json?)
                    .map_err(|e| format!("invalid arguments JSON for `{name}`: {e}"))?;
                let read = tool
                    .as_ref()
                    .is_some_and(|t| confirmed_read(t.as_ref(), &args, &ctx));
                let batch_slot = match &req.batch {
                    Some(group) => Some(group.acquire().await.unwrap()),
                    None => None,
                };
                let slots = self
                    .slots
                    .acquire_many(if read { 1 } else { self.width })
                    .await
                    .unwrap();
                self.check_live()?;
                let tool = tool.ok_or_else(|| format!("unknown tool `{name}`"))?;
                if name == RUN_CODE_TOOL_NAME {
                    return Err("recursive RunCode invocation is forbidden".into());
                }
                if req.batch.is_some() && !read {
                    return Err(format!(
                        "readBatch: `{name}` is not a confirmed read-only tool"
                    ));
                }
                Ok((tool, args, read, slots, batch_slot))
            };
            let (tool, args, read, _slots, _batch_slot) = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err("RunCode cancelled".into()),
                reserved = reserve => reserved?,
            };
            self.names.lock().unwrap().push(name.clone());
            let children = ToolRegistry::new();
            let child = Arc::new(PtcChild::new(tool, next, self.deadline));
            children.register(ScopeId::new(), child.clone());
            let extensions = if read {
                let hooks = ExtensionRuntime::new();
                hooks
                    .mount(
                        ScopeId::new(),
                        Arc::new(ReadAdmission {
                            host: self.clone(),
                            child,
                            ctx: ctx.clone(),
                            batch_only: req.batch.is_some(),
                        }),
                        &children,
                        &ctx.session_id,
                        &ctx.session_dir,
                        &ctx.config,
                        &ctx.ports,
                    )
                    .await?;
                hooks
            } else {
                self.extensions.clone()
            };
            self.check_live()?;
            Ok(invoke_registered_tool(
                &name,
                &name,
                &ctx.call_id,
                args,
                &children,
                &extensions,
                &ctx.ports,
                &ctx.config,
                &ctx.session_id,
                &ctx.session_dir,
                &ctx.turn_id,
                ctx.cancel.clone(),
            )
            .await)
        };
        let outcome: Result<ToolOutput, String> = run.await;
        child_reply(
            &name,
            &ctx.call_id,
            outcome.unwrap_or_else(ToolOutput::error),
        )
    }
}

fn child_reply(name: &str, id: &str, out: ToolOutput) -> String {
    json!({ "toolName": name, "callId": id, "ok": !out.is_error,
            "text": out.content_for_llm, "data": out.structured_result })
    .to_string()
}

type Completions<'js> = FuturesUnordered<LocalBoxFuture<'js, (Function<'js>, String)>>;

// All QuickJS handles stay on the sandbox thread. Only owned Rust input and
// a Tokio JoinHandle cross the boundary. A weak back-reference prevents the
// native function from keeping its JS context alive on an interrupted pump.
fn submission_bridge<'js>(
    js: &Ctx<'js>,
    host: Arc<PtcHost>,
    rt: tokio::runtime::Handle,
    pending: &Rc<RefCell<Completions<'js>>>,
    calls: Rc<Cell<usize>>,
) -> rquickjs::Result<Function<'js>> {
    let pending = Rc::downgrade(pending);
    let tail = Cell::new(None);
    Function::new(
        js.clone(),
        move |js: Ctx<'js>, entries: Array<'js>, batch: bool, limit: u32| {
            if entries.len() > MAX_SUBTOOL_CALLS {
                return Err(rquickjs::Exception::throw_message(
                    &js,
                    &format!("readBatch exceeds the sub-tool call limit ({MAX_SUBTOOL_CALLS})"),
                ));
            }
            let pending = pending
                .upgrade()
                .ok_or_else(|| rquickjs::Exception::throw_message(&js, "PTC pump closed"))?;
            let group =
                batch.then(|| Arc::new(Semaphore::new(limit.clamp(1, host.width) as usize)));
            let mut promises = Vec::with_capacity(entries.len());
            for entry in entries.iter::<Array>() {
                let entry = entry?;
                let name: String = entry.get(0)?;
                let args_json = match entry.get::<Option<String>>(1)? {
                    Some(payload) => Ok(payload),
                    None => Err(entry.get::<String>(2)?),
                };
                let seq = calls.get() + 1;
                calls.set(seq);
                let call_id = format!("{}:ptc:{seq}", host.ctx.call_id);
                let (promise, resolve, _) = js.promise()?;
                if seq > MAX_SUBTOOL_CALLS {
                    let raw = child_reply(&name, &call_id, ToolOutput::error(format!(
                        "sub-tool call limit exceeded (max {MAX_SUBTOOL_CALLS} calls per RunCode invocation)"
                    )));
                    resolve.call::<_, ()>((raw,))?;
                } else {
                    let (next, wait) = oneshot::channel();
                    let req = PtcRequest {
                        name: name.clone(),
                        args_json,
                        call_id: call_id.clone(),
                        batch: group.clone(),
                    };
                    let task = rt.spawn(host.clone().dispatch(req, tail.replace(Some(wait)), next));
                    let completion = async move {
                        let raw = task.await.unwrap_or_else(|e| {
                            child_reply(
                                &name,
                                &call_id,
                                ToolOutput::error(format!("PTC child task failed: {e}")),
                            )
                        });
                        (resolve, raw)
                    };
                    pending.borrow_mut().push(completion.boxed_local());
                }
                promises.push(promise);
            }
            Ok(promises)
        },
    )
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
    deadline: Instant,
    tools: ToolRegistry,
    extensions: ExtensionRuntime,
    ctx: ToolCtx,
    rt_handle: tokio::runtime::Handle,
) -> Result<PtcExecutionSummary, String> {
    // An already-cancelled call must not be reported as a QuickJS bootstrap failure.
    if ctx.cancel.is_cancelled() {
        return Err("RunCode cancelled".to_string());
    }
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
        if Instant::now() >= deadline {
            to_flag.store(true, Ordering::Relaxed);
            return true;
        }
        false
    })));

    let context =
        Context::full(&runtime).map_err(|e| format!("failed to create QuickJS context: {e}"))?;

    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let log_bytes = Arc::new(AtomicUsize::new(0));
    let subtool_calls = Rc::new(Cell::new(0));
    let subtool_names: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    // Wake queued work on an abnormal VM exit. Once all submissions have
    // drained, successful background jobs retain their original lifetime.
    let stop_pending = ctx.cancel.clone().drop_guard();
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

        let width = ctx.config.max_concurrent_tools.clamp(1, MAX_PTC_PARALLEL_READS) as u32;
        let host = Arc::new(PtcHost {
            tools, extensions, ctx: ctx.clone(), names: subtool_names.clone(), slots: Semaphore::new(width as usize),
            width, deadline, timeout,
        });
        let pending = Rc::new(RefCell::new(Completions::new()));
        let submit = submission_bridge(&js_ctx, host, rt_handle.clone(), &pending, subtool_calls.clone())
            .map_err(|e| format!("register PTC submission bridge: {e}"))?;
        globals.set("__ptc_submit", submit).map_err(|e| format!("bind PTC submission bridge: {e}"))?;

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
                  const submit = globalThis.__ptc_submit;
                  delete globalThis.__ptc_submit;
                  function encode(name, args) {
                    const payload = JSON.stringify(args === undefined ? {} : args);
                    if (payload === undefined) throw new TypeError("tool args must be JSON-serializable");
                    return [String(name), payload];
                  }
                  async function invokeTool(name, args) {
                    const [reply] = submit([encode(name, args)], false, 1);
                    const parsed = JSON.parse(await reply);
                    if (!parsed.ok) {
                      const err = new Error(parsed.text || ("Tool failed: " + name));
                      err.toolName = name;
                      throw err;
                    }
                    return { ok: true, text: parsed.text || "", data: parsed.data ?? null };
                  }
                  globalThis.tools = new Proxy({
                    list() { return JSON.parse(__ptc_list_tools()); },
                    call: invokeTool,
                    async readBatch(calls, opts = {}) {
                      if (!Array.isArray(calls)) throw new TypeError("readBatch expects an array of {name, args}");
                      const n = opts.concurrency ?? 8;
                      if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("concurrency must be a positive integer");
                      const entries = Array.from(calls, call => {
                        let name;
                        try {
                          name = call?.name ?? call?.tool;
                          if (typeof name !== "string" || !name) throw new TypeError("readBatch entry needs a tool name");
                          return encode(name, call.args);
                        } catch (err) {
                          // A malformed entry does not discard its siblings.
                          return [typeof name === "string" ? name : "", null, String(err)];
                        }
                      });
                      const replies = submit(entries, true, Math.min(n, 0xffffffff));
                      return (await Promise.all(replies)).map(raw => JSON.parse(raw));
                    },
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
            if Instant::now() >= deadline || timed_out.load(Ordering::Relaxed) {
                return Err(timeout_message(timeout));
            }
            // Service host completions even if JS keeps posting microtasks.
            let ready = pending.borrow_mut().next().now_or_never().flatten();
            let (resolve, raw) = if let Some(completion) = ready {
                completion
            } else if js_ctx.execute_pending_job() {
                continue;
            } else if pending.borrow().is_empty() {
                // Drain issued calls AND their JS continuations. Returning
                // a value early must not orphan a queued write or its events.
                match maybe.result::<String>() {
                    Some(result) => break result.map_err(|e| format_sandbox_error(
                        &timed_out, &cancelled_flag, timeout, format!("runtime error: {e}"),
                    )),
                    None => break Err("RunCode returned an unsettled Promise with no runnable jobs".into()),
                }
            } else {
                // No runnable JS does not imply deadlock. Nobody can reenter JS
                // while this synchronous pump is parked; release the queue
                // borrow before calling the resolver on this same thread.
                let mut queue = pending.borrow_mut();
                rt_handle.block_on(async {
                    tokio::select! {
                        biased;
                        _ = ctx.cancel.cancelled() => Err("RunCode cancelled".to_string()),
                        _ = tokio::time::sleep_until(deadline.into()) => Err(timeout_message(timeout)),
                        result = queue.next() => Ok(result.expect("nonempty PTC completion queue")),
                    }
                })?
            };
            resolve.call::<_, ()>((raw,)).map_err(|e| format!("settle PTC child: {e}"))?;
        }
    })?;

    stop_pending.disarm();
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
        subtool_calls: subtool_calls.get(),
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
        timeout_message(timeout)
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
        concat!(
            "Execute a sandboxed TypeScript/JavaScript snippet with top-level await and return (Programmatic Tool Calling). ",
            "Use `await tools.<ToolName>(args)` for {ok:true,text,data} or an Error, and `tools.list()` for available names. ",
            "Promise.all overlaps confirmed native reads (Read, Ls, FileStats, Glob, Grep, read_files); other tools are FIFO barriers. ",
            "For ordered per-item results, including failures, use ",
            "`await tools.readBatch([{name:'Read',args:{path:'a.txt'}}], {concurrency:4})` → [{ok,text,data,toolName,callId}]. ",
            "The optional concurrency narrows the host limit (up to 8); all APIs share the 64-call budget, hooks, permissions and checkpoints. ",
            "Filter or aggregate results in JS to avoid flooding context."
        ).to_string()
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
                    "minimum": MIN_TIMEOUT_MS, "maximum": MAX_TIMEOUT_MS, "default": DEFAULT_TIMEOUT_MS,
                    "description": format!("Execution timeout in milliseconds (default {DEFAULT_TIMEOUT_MS}, max {MAX_TIMEOUT_MS}). For longer commands use ExecCommand directly or job_start.")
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

        let timeout = execution_timeout(&input);

        if ctx.cancel.is_cancelled() {
            return Ok(ToolOutput::error("RunCode cancelled"));
        }
        let deadline = Instant::now() + timeout;
        let code = code.to_owned();
        let tools = self.tools.clone();
        let extensions = self.extensions.clone();
        let mut worker_ctx = ctx.clone();
        // A timeout stops this program and its children, not the turn. Dropping the
        // caller also wakes pending children and interrupts QuickJS.
        worker_ctx.cancel = ctx.cancel.child_token();
        let stop_on_exit = worker_ctx.cancel.clone().drop_guard();
        worker_ctx.ports.permissions = Arc::new(PtcPermissions {
            inner: worker_ctx.ports.permissions,
            cancel: worker_ctx.cancel.clone(),
        });
        let rt_handle = tokio::runtime::Handle::current();
        let worker = tokio::task::spawn_blocking(move || {
            if worker_ctx.cancel.is_cancelled() {
                return Err("RunCode cancelled".into());
            }
            let transpiled = transpile_ptc_typescript(&code)?;
            run_ptc_in_sandbox(
                transpiled, timeout, deadline, tools, extensions, worker_ctx, rt_handle,
            )
        });
        // The caller's wall clock includes preparation, the blocking pool queue and
        // native waits. Don't hold it past the deadline for host-owned cleanup.
        let outcome = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => Err("RunCode cancelled".into()),
            _ = tokio::time::sleep_until(deadline.into()) => Err(timeout_message(timeout)),
            result = worker => {
                let result = result.map_err(|e| ToolError::Execution(format!("RunCode worker panicked: {e}")))?;
                if ctx.cancel.is_cancelled() {
                    Err("RunCode cancelled".into())
                } else if Instant::now() >= deadline {
                    Err(timeout_message(timeout))
                } else {
                    // Finishing normally must not cancel work launched by the script.
                    stop_on_exit.disarm();
                    result
                }
            }
        };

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
    use crate::tools::{EditTool, GrepTool, ReadTool, WriteTool};
    use flint_kernel::{
        noop_update_sink, ApprovalDecision, CheckpointBoundary, CheckpointPort, EventSinkPort,
        HostPorts, KernelConfig, KernelEvent, PermissionPort, PermissionRequest, ScopeId,
    };
    use tokio_util::sync::CancellationToken;

    struct DenyAllPermissions;

    #[async_trait]
    impl PermissionPort for DenyAllPermissions {
        async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
            ApprovalDecision::Deny(format!("blocked {}", req.tool_name))
        }
    }

    #[test]
    fn timeout_policy_matches_schema_and_preserves_short_overrides() {
        let tool = RunCodeTool::new(ToolRegistry::new(), ExtensionRuntime::new());
        let spec = &tool.input_schema()["properties"]["timeout_ms"];
        assert_eq!(spec["default"], 60_000);
        assert_eq!(spec["maximum"], 300_000);
        for (input, ms) in [
            (json!({}), 60_000),
            (json!({"timeout_ms": 150}), 150),
            (json!({"timeout_ms": 120_000}), 120_000),
            (json!({"timeout_ms": u64::MAX}), 300_000),
        ] {
            assert_eq!(execution_timeout(&input), Duration::from_millis(ms));
        }
        let at_max = timeout_message(Duration::from_millis(300_000));
        assert!(at_max.contains("maximum") && !at_max.contains("larger"));
        assert!(at_max.contains("ExecCommand") && at_max.contains("job_start"));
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
        tools.register(
            scope,
            Arc::new(RunCodeTool::new(tools.clone(), ExtensionRuntime::new())),
        );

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
    async fn nested_tools_keep_checkpoints_and_emit_only_one_run_code_failure() {
        #[derive(Default)]
        struct Probe {
            events: Mutex<Vec<KernelEvent>>,
            mutations: AtomicUsize,
        }

        impl EventSinkPort for Probe {
            fn emit(&self, event: KernelEvent) {
                self.events.lock().unwrap().push(event);
            }
        }

        #[async_trait]
        impl CheckpointPort for Probe {
            async fn capture_boundary(
                &self,
                _: &str,
                _: &str,
                _: u64,
                _: CheckpointBoundary,
            ) -> Option<String> {
                None
            }

            async fn record_file_mutation(
                &self,
                session: &str,
                turn: &str,
                path: &Path,
                before: Option<&str>,
                after: Option<&str>,
            ) {
                assert_eq!(
                    (session, turn, path),
                    ("session", "turn", Path::new("note.txt"))
                );
                assert!(before.is_none() && after.is_some());
                self.mutations.fetch_add(1, Ordering::Relaxed);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let tools = ToolRegistry::new();
        let scope = ScopeId::new();
        let extensions = ExtensionRuntime::new();
        tools.register(scope, Arc::new(WriteTool));
        tools.register(scope, Arc::new(EditTool));
        tools.register(
            scope,
            Arc::new(RunCodeTool::new(tools.clone(), extensions.clone())),
        );
        let mut ports = HostPorts::local_default(dir.path());
        let probe = Arc::new(Probe::default());
        ports.events = probe.clone();
        ports.checkpoints = probe.clone();

        let out = invoke_registered_tool(
            RUN_CODE_TOOL_NAME,
            RUN_CODE_TOOL_NAME,
            "program",
            json!({ "code": r#"
                await tools.write({path: "note.txt", content: "hello"});
                await tools.edit({path: "note.txt", old_string: "missing", new_string: "new"});
            "# }),
            &tools,
            &extensions,
            &ports,
            &Arc::new(KernelConfig::default()),
            "session",
            dir.path(),
            "turn",
            CancellationToken::new(),
        )
        .await;
        assert!(out.is_error && out.content_for_llm.contains("not found"));
        assert_eq!(probe.mutations.load(Ordering::Relaxed), 1);

        let events = probe.events.lock().unwrap();
        let lifecycle: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                KernelEvent::ToolStarted {
                    call_id, tool_name, ..
                } => Some((call_id.as_str(), tool_name.as_str(), None)),
                KernelEvent::ToolCompleted {
                    call_id,
                    tool_name,
                    is_error,
                    ..
                } => Some((call_id.as_str(), tool_name.as_str(), Some(*is_error))),
                _ => None,
            })
            .collect();
        assert_eq!(
            lifecycle,
            [
                ("program", "RunCode", None),
                ("program:ptc:1", "Write", None),
                ("program:ptc:1", "Write", Some(false)),
                ("program:ptc:2", "Edit", None),
                ("program:ptc:2", "Edit", Some(true)),
                ("program", "RunCode", Some(true)),
            ]
        );
    }

    fn test_context(root: &Path) -> ToolCtx {
        ToolCtx {
            session_id: "session".into(),
            session_dir: root.into(),
            turn_id: "turn".into(),
            call_id: "program".into(),
            config: Arc::new(KernelConfig::default()),
            ports: HostPorts::local_default(root),
            cancel: CancellationToken::new(),
        }
    }

    // Wait for the real child terminal event, not merely a fast return from the parent.
    #[derive(Default)]
    struct ChildCompletion(tokio::sync::Notify);

    impl EventSinkPort for ChildCompletion {
        fn emit(&self, event: KernelEvent) {
            if let KernelEvent::ToolCompleted {
                call_id,
                tool_name,
                is_error,
                ..
            } = event
            {
                assert_eq!(call_id, "program:ptc:1");
                assert_ne!(tool_name, RUN_CODE_TOOL_NAME);
                assert!(is_error);
                self.0.notify_one();
            }
        }
    }

    #[tokio::test]
    async fn run_code_interrupts_waiting_commands_without_cancelling_the_turn() {
        #[derive(Default)]
        struct WaitForCancel {
            started: tokio::sync::Notify,
            saw_cancel: AtomicBool,
            release: tokio::sync::Notify,
        }
        #[async_trait]
        impl KernelTool for WaitForCancel {
            fn name(&self) -> &str {
                "WaitForCancel"
            }
            fn description(&self) -> String {
                self.name().into()
            }
            fn input_schema(&self) -> Value {
                json!({"type": "object"})
            }
            fn permission_intents(&self, input: &Value, _: &ToolCtx) -> Vec<PermissionIntent> {
                if input["cooperative"] == true {
                    // Match the production command's cancellation/cleanup contract.
                    vec![PermissionIntent::ExecShell {
                        command: "fixture".into(),
                        workdir: ".".into(),
                    }]
                } else {
                    vec![]
                }
            }
            async fn execute(
                &self,
                input: Value,
                ctx: &ToolCtx,
                _: ToolUpdateSink,
            ) -> Result<ToolOutput, ToolError> {
                self.started.notify_one();
                if input["cooperative"] == true {
                    tokio::time::timeout(Duration::from_secs(5), ctx.cancel.cancelled())
                        .await
                        .expect("command never received cancellation");
                    self.saw_cancel.store(true, Ordering::Relaxed);
                } else {
                    // Stand in for an async tool which doesn't poll the token.
                    self.release.notified().await;
                }
                Err(ToolError::Cancelled)
            }
        }
        for (user_cancel, cooperative) in [(true, true), (false, true), (false, false)] {
            let dir = tempfile::tempdir().unwrap();
            let waiter = Arc::new(WaitForCancel::default());
            let mut ctx = test_context(dir.path());
            let completion = Arc::new(ChildCompletion::default());
            ctx.ports.events = completion.clone();
            let tools = ToolRegistry::new();
            tools.register(ScopeId::new(), waiter.clone());
            let program = RunCodeTool::new(tools, ExtensionRuntime::new());
            let script = format!("try {{ await tools.WaitForCancel({{cooperative:{cooperative}}}); }} catch (_) {{}} return 'continued';");
            let input = json!({"code": script, "timeout_ms": if user_cancel { MAX_TIMEOUT_MS } else { 150 }});
            tokio::time::timeout(Duration::from_secs(3), async {
                let (result, ()) =
                    tokio::join!(program.execute(input, &ctx, noop_update_sink()), async {
                        waiter.started.notified().await;
                        if user_cancel {
                            ctx.cancel.cancel();
                        }
                    });
                let out = result.unwrap();
                assert!(out.is_error);
                if user_cancel {
                    assert_eq!(out.content_for_llm, "RunCode cancelled");
                } else {
                    assert!(out.content_for_llm.contains("timed out after 150ms"));
                    assert!(
                        !ctx.cancel.is_cancelled(),
                        "the timeout must be scoped to RunCode"
                    );
                }
                waiter.release.notify_one(); // an uncooperative wait did not hold the caller
                completion.0.notified().await;
                assert_eq!(waiter.saw_cancel.load(Ordering::Relaxed), cooperative);
            })
            .await
            .expect("RunCode or its child remained blocked");
        }

        // A permanently pending child also releases its worker, even if the host
        // never acknowledges the stop. Test the grace without a real five-second wait.
        tokio::time::pause();
        let dir = tempfile::tempdir().unwrap();
        let ctx = test_context(dir.path());
        let (ticket, _wait) = oneshot::channel();
        let child = PtcChild::new(
            Arc::new(WaitForCancel::default()),
            ticket,
            Instant::now() + CHILD_CLEANUP_GRACE,
        );
        let execution = child.execute(json!({"cooperative":false}), &ctx, noop_update_sink());
        tokio::pin!(execution);
        assert!(futures_util::poll!(&mut execution).is_pending());
        ctx.cancel.cancel();
        assert!(futures_util::poll!(&mut execution).is_pending());
        tokio::time::advance(CHILD_CLEANUP_GRACE).await;
        assert!(execution
            .await
            .unwrap_err()
            .to_string()
            .contains("did not confirm cleanup"));
    }

    #[tokio::test]
    async fn cancelling_during_approval_cannot_start_a_late_write() {
        #[derive(Default)]
        struct Gate {
            requested: tokio::sync::Notify,
            approve: tokio::sync::Notify,
        }
        #[async_trait]
        impl PermissionPort for Gate {
            async fn authorize(&self, _: PermissionRequest) -> ApprovalDecision {
                self.requested.notify_one();
                self.approve.notified().await;
                ApprovalDecision::Allow
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let gate = Arc::new(Gate::default());
        let completed = Arc::new(ChildCompletion::default());
        let mut ctx = test_context(dir.path());
        ctx.ports.permissions = gate.clone();
        ctx.ports.events = completed.clone();
        let tools = ToolRegistry::new();
        tools.register(ScopeId::new(), Arc::new(WriteTool));
        let program = RunCodeTool::new(tools, ExtensionRuntime::new());
        let input = json!({"code": "await tools.Write({path:'late.txt', content:'late'});"});
        tokio::time::timeout(Duration::from_secs(3), async {
            let (out, ()) = tokio::join!(program.execute(input, &ctx, noop_update_sink()), async {
                gate.requested.notified().await;
                ctx.cancel.cancel();
            });
            assert_eq!(out.unwrap().content_for_llm, "RunCode cancelled");
            gate.approve.notify_one();
            completed.0.notified().await;
            assert!(!dir.path().join("late.txt").exists());
        })
        .await
        .expect("a stopped RunCode must not wait for a user decision");
    }

    #[tokio::test]
    async fn run_code_keeps_the_subtool_limit_and_honors_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("note.txt"), "hello").unwrap();
        let tools = ToolRegistry::new();
        tools.register(ScopeId::new(), Arc::new(ReadTool));
        let run_code = RunCodeTool::new(tools, ExtensionRuntime::new());
        let ctx = ToolCtx {
            session_id: "session".into(),
            session_dir: dir.path().into(),
            turn_id: "turn".into(),
            call_id: "program".into(),
            config: Arc::new(KernelConfig::default()),
            ports: HostPorts::local_default(dir.path()),
            cancel: CancellationToken::new(),
        };
        let code = format!("for (let i = 0; i <= {MAX_SUBTOOL_CALLS}; i++) await tools.Read({{path: 'note.txt'}});");
        let capped = run_code
            .execute(json!({ "code": code }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(capped.is_error && capped.content_for_llm.contains("sub-tool call limit"));

        ctx.cancel.cancel();
        let cancelled = run_code
            .execute(
                json!({ "code": "await tools.Read({path: 'note.txt'});" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(cancelled.is_error && cancelled.content_for_llm.contains("cancelled"));
    }

    #[tokio::test]
    async fn run_code_enforces_permission_port_and_timeout_and_recursion_guard() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolRegistry::new();
        let scope = ScopeId::new();
        tools.register(scope, Arc::new(WriteTool));
        let exts = ExtensionRuntime::new();
        let run_code = RunCodeTool::new(tools.clone(), exts);
        tools.register(
            scope,
            Arc::new(RunCodeTool::new(tools.clone(), ExtensionRuntime::new())),
        );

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
        assert!(timed.content_for_llm.contains("timed out after 150ms"));
        for hint in ["timeout_ms", "300000", "ExecCommand", "job_start"] {
            assert!(timed.content_for_llm.contains(hint));
        }
    }
}
