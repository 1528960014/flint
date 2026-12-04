//! Standalone CLI for Flint-Freehand (`run`, `acp`, `mcp`, `version`).

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use serde_json::Value;

use flint_freehand::acp::{EnvModelCatalog, FreehandAcpServer};
use flint_freehand::agent::{AgentEvent, AgentObserver, FreehandAgent, TurnOutcome};
use flint_freehand::config::{BashPermissionPolicy, FreehandConfig, ProviderKind, FREEHAND_VERSION};
use flint_freehand::mcp_cli::{
    format_tool_result, load_mcp_config, McpClient, DEFAULT_MCP_TIMEOUT_S,
};
use flint_freehand::providers::StreamEvent;

#[derive(Parser)]
#[command(
    name = "flint-freehand",
    version = FREEHAND_VERSION,
    about = "Flint-Freehand: Rust-native minimal high-autonomy agent harness"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run one headless task until completion (reads task.md or --prompt).
    Run {
        /// Session directory (contains config.json, prompt.md, transcript.json, log/, .state/).
        #[arg(long)]
        session: Option<PathBuf>,
        /// Working directory for bash commands.
        #[arg(long)]
        workdir: Option<PathBuf>,
        /// Task prompt text (written to task.md if not resuming).
        #[arg(long)]
        prompt: Option<String>,
        /// Model name (e.g. gpt-6.2-astra, claude-opus-5, deepseek-v4-pro).
        #[arg(long)]
        model: Option<String>,
        /// Provider wire format: openai-responses | anthropic | openai-chat.
        #[arg(long)]
        provider: Option<String>,
        /// API base URL.
        #[arg(long)]
        api_base: Option<String>,
        /// Reasoning effort (off | low | medium | high | xhigh).
        #[arg(long)]
        effort: Option<String>,
    },
    /// Serve the Agent Client Protocol (ACP) over stdio.
    Acp {
        /// Override sessions root directory.
        #[arg(long)]
        sessions_root: Option<PathBuf>,
        /// Default model name.
        #[arg(long)]
        model: Option<String>,
        /// Default provider wire format: openai-responses | anthropic | openai-chat.
        #[arg(long)]
        provider: Option<String>,
        /// Default API base URL.
        #[arg(long)]
        api_base: Option<String>,
    },
    /// Zero-context-tax MCP CLI bridge (tools / call).
    Mcp {
        /// Path to JSON file containing `mcp_servers` (or set FLINT_FREEHAND_MCP_CONFIG).
        #[arg(long)]
        config: Option<PathBuf>,
        #[command(subcommand)]
        action: McpCommands,
    },
    /// Print version info.
    Version,
}

#[derive(Subcommand)]
enum McpCommands {
    /// List tools exposed by a server, or inspect one tool's JSON schema.
    Tools {
        server: String,
        tool: Option<String>,
    },
    /// Invoke one MCP tool with JSON object arguments.
    Call {
        server: String,
        tool: String,
        #[arg(default_value = "{}")]
        arguments: String,
    },
}

struct StderrStreamObserver;
impl AgentObserver for StderrStreamObserver {
    fn on_event(&self, event: AgentEvent) {
        match event {
            AgentEvent::Stream(StreamEvent::TextDelta(t)) => {
                print!("{t}");
                let _ = std::io::Write::flush(&mut std::io::stdout());
            }
            AgentEvent::ToolStart {
                description,
                command,
                ..
            } => {
                eprintln!("\n[bash] {description}\n  $ {command}");
            }
            AgentEvent::ToolEnd {
                exit_code,
                duration_s,
                ..
            } => {
                eprintln!(
                    "[bash done: exit={:?}, {:.1}s]",
                    exit_code, duration_s
                );
            }
            AgentEvent::Log(msg) => {
                eprintln!("[freehand] {msg}");
            }
            _ => {}
        }
    }
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let code = match run(cli).await {
        Ok(c) => c,
        Err(err) => {
            eprintln!("flint-freehand: {err}");
            1
        }
    };
    std::process::exit(code);
}

async fn run(cli: Cli) -> Result<i32, Box<dyn std::error::Error>> {
    match cli.command {
        Commands::Version => {
            println!("flint-freehand {FREEHAND_VERSION}");
            Ok(0)
        }
        Commands::Run {
            session,
            workdir,
            prompt,
            model,
            provider,
            api_base,
            effort,
        } => {
            let session_dir = session
                .or_else(|| std::env::var_os("FREEHAND_SESSION").map(PathBuf::from))
                .unwrap_or_else(|| {
                    std::env::temp_dir().join(format!(
                        "flint-freehand-{}",
                        uuid::Uuid::new_v4().simple()
                    ))
                });
            std::fs::create_dir_all(&session_dir)?;

            let mut cfg = FreehandConfig {
                permission_policy: BashPermissionPolicy::AutoApprove,
                ..Default::default()
            };
            if let Some(wd) = workdir {
                cfg.workdir = wd;
            }
            if let Some(m) = model {
                cfg.model = m;
            }
            if let Some(p) = provider {
                cfg.provider = ProviderKind::parse_flexible(&p)
                    .ok_or_else(|| format!("unknown provider '{p}'"))?;
                if api_base.is_none() {
                    cfg.api_base = cfg.provider.default_api_base().to_string();
                }
                cfg.api_key_env = Some(cfg.provider.default_api_key_env().to_string());
            }
            if let Some(base) = api_base {
                cfg.api_base = base;
            }
            if let Some(eff) = effort {
                cfg.reasoning_effort = Some(eff);
            }
            if let Some(task_text) = prompt {
                std::fs::write(session_dir.join("task.md"), task_text)?;
            }

            let mut agent = FreehandAgent::open(session_dir, Some(cfg))?;
            agent.set_observer(Arc::new(StderrStreamObserver));
            let outcome = agent.run_headless().await?;
            println!();
            match outcome {
                TurnOutcome::Done(_) | TurnOutcome::Replied(_) => Ok(0),
                _ => Ok(1),
            }
        }
        Commands::Acp {
            sessions_root,
            model,
            provider,
            api_base,
        } => {
            let mut default_cfg = FreehandConfig::default();
            if let Some(m) = model {
                default_cfg.model = m;
            }
            if let Some(p) = provider {
                default_cfg.provider = ProviderKind::parse_flexible(&p)
                    .ok_or_else(|| format!("unknown provider '{p}'"))?;
                if api_base.is_none() {
                    default_cfg.api_base = default_cfg.provider.default_api_base().to_string();
                }
                default_cfg.api_key_env = Some(default_cfg.provider.default_api_key_env().to_string());
            }
            if let Some(base) = api_base {
                default_cfg.api_base = base;
            }

            let root = sessions_root.unwrap_or_else(FreehandAcpServer::default_sessions_root);
            let catalog = Arc::new(EnvModelCatalog { default_cfg });
            let server = Arc::new(FreehandAcpServer::new(root, catalog));
            server.serve_stdio().await?;
            Ok(0)
        }
        Commands::Mcp { config, action } => {
            let servers = load_mcp_config(config.as_deref())?;
            match action {
                McpCommands::Tools { server, tool } => {
                    let spec = servers
                        .get(&server)
                        .ok_or_else(|| format!("unknown MCP server '{server}'"))?;
                    let mut client = McpClient::connect(spec, DEFAULT_MCP_TIMEOUT_S).await?;
                    let tools = client.list_tools().await?;
                    client.close().await;
                    if let Some(target) = tool {
                        let found = tools
                            .iter()
                            .find(|t| t.get("name").and_then(Value::as_str) == Some(&target))
                            .ok_or_else(|| format!("tool '{target}' not found on '{server}'"))?;
                        println!("{}", serde_json::to_string_pretty(found)?);
                    } else {
                        for t in tools {
                            let name = t.get("name").and_then(Value::as_str).unwrap_or("");
                            let desc = t
                                .get("description")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .lines()
                                .next()
                                .unwrap_or("");
                            if desc.is_empty() {
                                println!("{name}");
                            } else {
                                println!("{name}: {desc}");
                            }
                        }
                    }
                    Ok(0)
                }
                McpCommands::Call {
                    server,
                    tool,
                    arguments,
                } => {
                    let spec = servers
                        .get(&server)
                        .ok_or_else(|| format!("unknown MCP server '{server}'"))?;
                    let args: Value = serde_json::from_str(&arguments)?;
                    if !args.is_object() {
                        return Err("MCP arguments must be a JSON object".into());
                    }
                    let mut client = McpClient::connect(spec, DEFAULT_MCP_TIMEOUT_S).await?;
                    let res = client.call_tool(&tool, args).await?;
                    client.close().await;
                    let is_err = res.get("isError").and_then(Value::as_bool).unwrap_or(false);
                    println!("{}", format_tool_result(&res, None));
                    Ok(if is_err { 1 } else { 0 })
                }
            }
        }
    }
}
