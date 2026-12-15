use std::time::Duration;

use clap::Parser;
use flint_mobile_protocol::{
    MAX_WS_MESSAGE_BYTES, RELAY_IDLE_TIMEOUT_SECS, RELAY_PING_INTERVAL_SECS,
};
use flint_relay_server::{build_router, RelayConfig, RelayState};
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "flint-relay",
    version,
    about = "Stateless zero-database blind WebSocket relay for Flint Mobile v1"
)]
struct Args {
    /// Socket address to bind the HTTP/WebSocket relay listener.
    #[arg(long, default_value = "0.0.0.0:18791", env = "FLINT_RELAY_BIND")]
    bind: String,

    /// Maximum WebSocket frame/message size in bytes.
    #[arg(long, default_value_t = MAX_WS_MESSAGE_BYTES)]
    max_message_bytes: usize,

    /// Server-initiated WebSocket ping interval in seconds.
    #[arg(long, default_value_t = RELAY_PING_INTERVAL_SECS)]
    ping_interval_secs: u64,

    /// Idle timeout in seconds before closing unresponsive sockets.
    #[arg(long, default_value_t = RELAY_IDLE_TIMEOUT_SECS)]
    idle_timeout_secs: u64,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();

    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(env_filter).init();

    let config = RelayConfig {
        max_message_bytes: args.max_message_bytes,
        ping_interval: Duration::from_secs(args.ping_interval_secs),
        idle_timeout: Duration::from_secs(args.idle_timeout_secs),
        ..RelayConfig::default()
    };
    let state = RelayState::with_config(config);
    let app = build_router(state);

    let listener = TcpListener::bind(&args.bind).await?;
    let local_addr = listener.local_addr()?;
    info!(bind = %local_addr, "flint-relay listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    info!("flint-relay shut down cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
