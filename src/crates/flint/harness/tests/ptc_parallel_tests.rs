//! Exercise the public RunCode tool, including oxc, QuickJS, the Tokio bridge,
//! and the real registered-tool lifecycle. No paused clock or direct scheduler calls.
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use flint_harness::{
    FileStatsTool, GlobTool, GrepTool, LsTool, ReadTool, RunCodeTool, WriteTool,
};
use flint_kernel::{
    invoke_registered_tool, ApprovalDecision, EventSinkPort, ExtensionRuntime, HostPorts,
    KernelConfig, KernelEvent, KernelExtension, KernelTool, PermissionIntent, PermissionPort,
    PermissionRequest, ScopeId, ToolCallDecision, ToolCtx, ToolError, ToolOutput, ToolRegistry,
    ToolUpdateSink,
};
use serde_json::{json, Value};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

const MCP: &str = "mcp__fixture__inspect";

#[derive(Default)]
struct Probe {
    active: AtomicUsize,
    peak: AtomicUsize,
    log: Mutex<Vec<String>>,
    first_done: Notify,
    second_done: Notify,
}

impl Probe {
    fn mark(&self, phase: &str, id: &str, name: &str) {
        self.log
            .lock()
            .unwrap()
            .push(format!("{phase} {id} {name}"));
    }

    fn index(&self, marker: &str) -> usize {
        let log = self.log.lock().unwrap();
        let mut hits = log.iter().enumerate().filter(|(_, x)| x.as_str() == marker);
        let first = hits
            .next()
            .unwrap_or_else(|| panic!("missing {marker} in {log:?}"))
            .0;
        assert!(hits.next().is_none(), "duplicate {marker} in {log:?}");
        first
    }

    fn before(&self, first: &str, second: &str) {
        assert!(
            self.index(first) < self.index(second),
            "{first} must precede {second}"
        );
    }
}

impl EventSinkPort for Probe {
    fn emit(&self, event: KernelEvent) {
        match event {
            KernelEvent::ToolStarted {
                call_id, tool_name, ..
            } => self.mark("start", &call_id, &tool_name),
            KernelEvent::ToolCompleted {
                call_id, tool_name, ..
            } => {
                self.mark("done", &call_id, &tool_name);
                if call_id == "p:ptc:1" {
                    self.first_done.notify_one();
                }
                if call_id == "p:ptc:2" {
                    self.second_done.notify_one();
                }
            }
            _ => {}
        }
    }
}

#[async_trait]
impl KernelExtension for Probe {
    fn id(&self) -> &str {
        "ptc-test-observer"
    }
    async fn before_tool_call(&self, name: &str, id: &str, args: &Value) -> ToolCallDecision {
        self.mark("before", id, name);
        if let Some(field) = args["rewrite"].as_str() {
            let mut args = args.clone();
            args[field] = json!(true);
            ToolCallDecision::RewriteArgs(args)
        } else if args["block"] == true {
            ToolCallDecision::Deny("hook blocked entry".into())
        } else {
            ToolCallDecision::Allow
        }
    }
    async fn after_tool_call(&self, name: &str, id: &str, _: &Value, _: &mut ToolOutput) {
        self.mark("after", id, name);
    }
}

#[async_trait]
impl PermissionPort for Probe {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
        self.mark("auth", &req.call_id, &req.tool_name);
        match req.intents.as_slice() {
            [PermissionIntent::ReadPath { path }] if path == "denied" => {
                ApprovalDecision::Deny("denied test path".into())
            }
            [PermissionIntent::WritePath { .. }] => {
                self.mark("write-auth", &req.call_id, &req.tool_name);
                ApprovalDecision::Allow
            }
            _ => ApprovalDecision::Allow,
        }
    }
}

struct ObservedTool(&'static str, Arc<Probe>);

#[async_trait]
impl KernelTool for ObservedTool {
    fn name(&self) -> &str {
        self.0
    }
    fn description(&self) -> String {
        self.0.into()
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object"})
    }
    // Even MCP and interactive fixtures claim safety: neither is a native read.
    fn concurrency_safe(&self, input: &Value) -> bool {
        input["exclusive"] != true
    }
    fn permission_intents(&self, input: &Value, _: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input["path"].as_str().unwrap_or("fixture").into();
        if self.0 == "Write" || input["mutate"] == true {
            vec![PermissionIntent::WritePath { path }]
        } else {
            vec![PermissionIntent::ReadPath { path }]
        }
    }
    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let probe = &self.1;
        probe.mark("exec", &ctx.call_id, self.0);
        let active = probe.active.fetch_add(1, SeqCst) + 1;
        probe.peak.fetch_max(active, SeqCst);
        tokio::time::sleep(Duration::from_millis(input["ms"].as_u64().unwrap_or(2))).await;
        if input["waitForSecond"] == true {
            // Force out-of-order host completion without another wall-clock delay.
            probe.second_done.notified().await;
        }
        probe.active.fetch_sub(1, SeqCst);
        if input["fail"] == true {
            return Err(ToolError::Execution("child failed".into()));
        }
        Ok(ToolOutput {
            structured_result: Some(input["i"].clone()),
            ..ToolOutput::text("read result")
        })
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    ctx: ToolCtx,
    children: ToolRegistry,
    hooks: ExtensionRuntime,
    probe: Arc<Probe>,
}

impl Fixture {
    async fn new(width: usize) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let children = ToolRegistry::new();
        let scope = ScopeId::new();
        let probe = Arc::new(Probe::default());
        for name in ["Read", "Write", MCP, "AskUserQuestion"] {
            children.register(scope, Arc::new(ObservedTool(name, probe.clone())));
        }
        let mut ports = HostPorts::local_default(dir.path());
        ports.permissions = probe.clone();
        ports.events = probe.clone();
        let ctx = ToolCtx {
            session_id: "session".into(),
            session_dir: dir.path().into(),
            turn_id: "turn".into(),
            call_id: "p".into(),
            config: Arc::new(KernelConfig {
                workdir: dir.path().into(),
                max_concurrent_tools: width,
                ..Default::default()
            }),
            cancel: CancellationToken::new(),
            ports,
        };
        let hooks = ExtensionRuntime::new();
        hooks
            .mount(
                scope,
                probe.clone(),
                &children,
                &ctx.session_id,
                &ctx.session_dir,
                &ctx.config,
                &ctx.ports,
            )
            .await
            .unwrap();
        Self {
            dir,
            ctx,
            children,
            hooks,
            probe,
        }
    }

    async fn run(&self, code: &str) -> ToolOutput {
        let parent = ToolRegistry::new();
        parent.register(
            ScopeId::new(),
            Arc::new(RunCodeTool::new(self.children.clone(), self.hooks.clone())),
        );
        invoke_registered_tool(
            "RunCode",
            "RunCode",
            &self.ctx.call_id,
            json!({"code":code, "timeout_ms":2000}),
            &parent,
            &self.hooks,
            &self.ctx.ports,
            &self.ctx.config,
            &self.ctx.session_id,
            &self.ctx.session_dir,
            &self.ctx.turn_id,
            self.ctx.cancel.clone(),
        )
        .await
    }

    async fn value(&self, code: &str) -> Value {
        let out = self.run(code).await;
        assert!(!out.is_error, "{}", out.content_for_llm);
        out.structured_result.unwrap()["returnValue"].take()
    }
}

async fn timed_reads(api: &str, width: usize, expression: &str) {
    let f = Fixture::new(width).await;
    let script = format!("const calls = Array.from({{length:8}}, (_,i)=>({{name:'rEad',args:{{i,ms:100,waitForSecond:i===0}}}})); return (await {expression}).map(r=>r.data);");
    let start = Instant::now();
    let out = f.run(&script).await;
    let duration = start.elapsed();
    assert!(!out.is_error, "{}", out.content_for_llm);
    let result = out.structured_result.unwrap();
    let peak = f.probe.peak.load(SeqCst);
    eprintln!(
        "{api}: 8 x 100ms, peak={peak}, end-to-end={:.2}ms",
        duration.as_secs_f64() * 1000.0
    );
    assert_eq!(peak, 4);
    assert!(
        duration <= Duration::from_millis(300),
        "{api}: {duration:?}"
    );
    assert_eq!(result["returnValue"], json!([0, 1, 2, 3, 4, 5, 6, 7]));
    assert_eq!(result["subtoolCalls"], 8);
    assert_eq!(result["subtoolNames"], json!(vec!["Read"; 8]));
    f.probe.before("done p:ptc:2 Read", "done p:ptc:1 Read");
    for i in 1..=8 {
        for stage in ["before", "start", "auth", "exec", "after", "done"] {
            f.probe.index(&format!("{stage} p:ptc:{i} Read"));
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_batch_is_bounded_ordered_and_parallel() {
    timed_reads("readBatch", 8, "tools.readBatch(calls,{concurrency:4})").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn promise_all_is_bounded_ordered_and_parallel() {
    timed_reads(
        "Promise.all",
        4,
        "Promise.all(calls.map(c=>tools.Read(c.args)))",
    )
    .await;
}

#[tokio::test]
async fn writes_unknown_mcp_and_interaction_are_fifo_barriers_across_apis() {
    let f = Fixture::new(4).await;
    f.value(
        r#"
        await Promise.all([
          tools.readBatch([{name:"Read", args:{ms:30}},{name:"Read"}]),
          tools.Write({}), tools.Read({}), tools.mcp__fixture__inspect({}),
          tools.mcp__fixture__inspect({}), tools.AskUserQuestion({}), tools.Read({}),
        ]);
    "#,
    )
    .await;
    for (earlier, later) in [(1, 3), (2, 3), (3, 4), (4, 5), (5, 6), (6, 7), (7, 8)] {
        let names = [
            "",
            "Read",
            "Read",
            "Write",
            "Read",
            MCP,
            MCP,
            "AskUserQuestion",
            "Read",
        ];
        f.probe.before(
            &format!("done p:ptc:{earlier} {}", names[earlier]),
            &format!("before p:ptc:{later} {}", names[later]),
        );
    }
    assert_eq!(f.probe.peak.load(SeqCst), 2);
}

#[tokio::test]
async fn run_code_batches_real_reads_around_a_filesystem_write() {
    let f = Fixture::new(4).await;
    std::fs::write(f.dir.path().join("note.txt"), "before").unwrap();
    let ctx = &f.ctx;
    let sdir = f.dir.path().join("session");
    let session = flint_kernel::KernelSession::open(
        &sdir,
        "standard",
        "",
        (*ctx.config).clone(),
        ctx.ports.clone(),
    )
    .unwrap();
    let scope = ScopeId::new();
    // Former `code` preset surface: RunCode orchestrates the real engineering tools by name.
    session.tools().register(
        scope,
        Arc::new(RunCodeTool::new(session.tools().clone(), session.extensions().clone())),
    );
    for tool in [
        Arc::new(ReadTool) as Arc<dyn KernelTool>,
        Arc::new(LsTool),
        Arc::new(FileStatsTool),
        Arc::new(GlobTool),
        Arc::new(GrepTool),
        Arc::new(WriteTool),
    ] {
        session.tools().register(scope, tool);
    }
    let code = r#"
        const [batch, , final] = await Promise.all([
          tools.readBatch([{name:"Read",args:{path:"note.txt"}}, {name:"Ls",args:{path:"."}},
            {name:"FileStats",args:{path:"note.txt"}}, {name:"Glob",args:{pattern:"*.txt"}},
            {name:"Grep",args:{pattern:"before"}}]),
          tools.Write({path:"note.txt",content:"after"}), tools.Read({path:"note.txt"}),
        ]);
        return {accepted:batch.map(r=>r.ok ? r.toolName : r.text), first:batch[0].text, last:final.text};
    "#;
    let output = invoke_registered_tool(
        "RunCode",
        "RunCode",
        "p",
        json!({"code":code}),
        session.tools(),
        session.extensions(),
        &ctx.ports,
        &ctx.config,
        session.session_id(),
        &sdir,
        &ctx.turn_id,
        ctx.cancel.clone(),
    )
    .await;
    session.tools().unregister_scope(scope);
    assert!(!output.is_error, "{}", output.content_for_llm);
    let result = output.structured_result.unwrap()["returnValue"].take();
    assert_eq!(
        result["accepted"],
        json!(["Read", "Ls", "FileStats", "Glob", "Grep"])
    );
    assert!(result["first"].as_str().unwrap().contains("before"));
    assert!(result["last"].as_str().unwrap().contains("after"));
}

#[tokio::test]
async fn a_hook_upgrade_is_exclusive_before_permissions_and_later_calls() {
    for field in ["mutate", "exclusive"] {
        let f = Fixture::new(4).await;
        f.value(&format!("await Promise.all([tools.Read({{ms:25}}),tools.Read({{rewrite:'{field}'}}),tools.Read({{}})]);")).await;
        f.probe.before("done p:ptc:1 Read", "start p:ptc:2 Read");
        f.probe.before("done p:ptc:2 Read", "before p:ptc:3 Read");
        if field == "mutate" {
            f.probe
                .before("write-auth p:ptc:2 Read", "exec p:ptc:2 Read");
        }
        assert_eq!(f.probe.peak.load(SeqCst), 1);
    }
}

#[tokio::test]
async fn batch_errors_are_per_item_and_never_execute_a_non_read() {
    let f = Fixture::new(4).await;
    let result = f.value(r#"
        const cyclic={}; cyclic.self=cyclic;
        return await tools.readBatch([
            {name:"read",args:{i:0}}, {name:"Write"}, {name:"Missing"}, {name:"mcp__fixture__inspect"},
            {name:"Read",args:{path:"denied"}}, {name:"Read",args:{fail:true}},
            {name:"Read",args:{rewrite:"mutate"}}, {name:"Read",args:{block:true}},
            {name:"Read",args:cyclic}, {name:"AskUserQuestion"}, {name:"Read",args:{i:10}},
        ]);
    "#).await;
    let rows = result.as_array().unwrap();
    assert_eq!(rows.len(), 11);
    assert_eq!(rows[0]["data"], 0);
    assert_eq!(rows[0]["toolName"], "Read");
    assert_eq!(rows[8]["toolName"], "Read"); // serialization error retains identity
    assert_eq!(rows[10]["data"], 10);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row["ok"], i == 0 || i == 10);
        assert_eq!(row["callId"], format!("p:ptc:{}", i + 1));
    }
    for (i, reason) in [
        (1, "read-only"),
        (2, "unknown tool"),
        (3, "read-only"),
        (4, "permission denied"),
        (5, "child failed"),
        (6, "after hooks"),
        (7, "blocked by hook"),
        (9, "read-only"),
    ] {
        assert!(
            rows[i]["text"].as_str().unwrap().contains(reason),
            "{:?}",
            rows[i]
        );
    }
    assert_eq!(
        f.probe
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l.starts_with("exec "))
            .cloned()
            .collect::<Vec<_>>(),
        [
            "exec p:ptc:1 Read",
            "exec p:ptc:6 Read",
            "exec p:ptc:11 Read"
        ]
    );
}

struct ApprovalGate {
    at: &'static str,
    asked: Notify,
    allow: Notify,
    drained: Arc<Notify>,
}

impl Drop for ApprovalGate {
    fn drop(&mut self) {
        self.drained.notify_one();
    }
}

#[async_trait]
impl PermissionPort for ApprovalGate {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
        if req.tool_name == self.at {
            self.asked.notify_one();
            self.allow.notified().await;
        }
        ApprovalDecision::Allow
    }
}

async fn cancel_at_approval(wait_on: &'static str) {
    let mut f = Fixture::new(4).await;
    let drained = Arc::new(Notify::new());
    let gate = Arc::new(ApprovalGate {
        drained: drained.clone(),
        at: wait_on,
        asked: Notify::new(),
        allow: Notify::new(),
    });
    f.ctx.ports.permissions = gate.clone();
    f.children = ToolRegistry::new();
    f.children.register(
        ScopeId::new(),
        Arc::new(ObservedTool("Read", f.probe.clone())),
    );
    f.children.register(ScopeId::new(), Arc::new(WriteTool));
    let script = if wait_on == "Read" {
        r#"await Promise.all([tools.Read({}), tools.Read({}), tools.Write({path:"first",content:"no"}), tools.Write({path:"later",content:"no"})]);"#
    } else {
        r#"await Promise.all([tools.Read({}), tools.Write({path:"first",content:"no"}), tools.Write({path:"later",content:"no"}), tools.Read({})]);"#
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        let (out, ()) = tokio::join!(f.run(script), async {
            gate.asked.notified().await;
            f.ctx.cancel.cancel();
        });
        assert!(
            out.is_error && out.content_for_llm.contains("cancelled"),
            "{}",
            out.content_for_llm
        );
        gate.allow.notify_one(); // a late Allow must not resurrect the write
        if wait_on == "Write" {
            f.probe.second_done.notified().await;
        } else {
            f.probe.first_done.notified().await;
        }
        // Wait for every child/VM owner of these ports to leave, not a
        // guessed delay between a terminal event and a potential late write.
        f.ctx.ports.permissions = f.probe.clone();
        drop(gate);
        drained.notified().await;
        assert!(!f.dir.path().join("first").exists());
        assert!(!f.dir.path().join("later").exists());
        let log = f.probe.log.lock().unwrap();
        assert!(
            !log.iter()
                .any(|s| s.contains("p:ptc:3") || s.contains("p:ptc:4")),
            "{log:?}"
        );
        if wait_on == "Read" {
            assert!(!log.iter().any(|s| s.contains("p:ptc:2")), "{log:?}");
        }
    })
    .await
    .expect("approval or child cleanup stayed blocked");
}

#[tokio::test]
async fn cancel_pending_read_does_not_dispatch_queued_writes() {
    cancel_at_approval("Read").await;
}

#[tokio::test]
async fn cancel_pending_write_does_not_write_after_late_approval() {
    cancel_at_approval("Write").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn overlapping_batches_and_individual_calls_share_one_host_limit() {
    let f = Fixture::new(2).await;
    let result = f
        .value(
            r#"
        const wave = () => tools.readBatch([{name:"Read",args:{i:1}},{name:"Read",args:{i:2}}],
                                           {concurrency:1000});
        const [a,b,c] = await Promise.all([wave(), wave(), tools.call('rEad',{i:3})]);
        return [a.map(x=>x.data), b.map(x=>x.data), c.data];
    "#,
        )
        .await;
    assert_eq!(result, json!([[1, 2], [1, 2], 3]));
    assert_eq!(f.probe.peak.load(SeqCst), 2);
}

#[tokio::test]
async fn one_host_slot_preserves_the_serial_baseline() {
    let f = Fixture::new(1).await;
    let start = Instant::now();
    let rows = f.value("return (await Promise.all(Array.from({length:8}, (_,i)=>tools.Read({i,ms:100})))).map(r=>r.data);").await;
    let elapsed = start.elapsed();
    eprintln!(
        "serial control: 8 x 100ms, peak=1, end-to-end={:.2}ms",
        elapsed.as_secs_f64() * 1000.0
    );
    assert_eq!(f.probe.peak.load(SeqCst), 1);
    assert_eq!(rows, json!([0, 1, 2, 3, 4, 5, 6, 7]));
    assert!(elapsed >= Duration::from_millis(800));
}

#[tokio::test]
async fn parent_completion_drains_unawaited_calls_and_their_continuations() {
    let f = Fixture::new(4).await;
    let value = f
        .value("void tools.Read({}).then(() => tools.Write({})); return 'done';")
        .await;
    assert_eq!(value, "done");
    f.probe.before("done p:ptc:1 Read", "before p:ptc:2 Write");
    f.probe.before("done p:ptc:2 Write", "done p RunCode");
}

#[tokio::test]
async fn idle_promise_without_host_work_still_fails_and_output_is_still_bounded() {
    let f = Fixture::new(4).await;
    let out = f.run("return await new Promise(()=>{});").await;
    assert!(out.is_error && out.content_for_llm.contains("no runnable jobs"));
    let out = f
        .run("await tools.Read({}); return 'x'.repeat(40000);")
        .await;
    assert!(
        !out.is_error
            && out
                .content_for_llm
                .contains("[RunCode output truncated at 32768 chars]")
    );
    assert_eq!(
        out.structured_result.unwrap()["returnValue"]
            .as_str()
            .unwrap()
            .len(),
        40000
    );
}
