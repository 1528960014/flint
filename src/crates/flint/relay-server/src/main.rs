use std::time::Duration;

use clap::Parser;
use flint_collab_protocol::{DEFAULT_ROOM_SPOOL_MAX_BYTES, DEFAULT_ROOM_SPOOL_TTL_SECS};
use flint_mobile_protocol::{
    MAX_WS_MESSAGE_BYTES, RELAY_IDLE_TIMEOUT_SECS, RELAY_PING_INTERVAL_SECS,
};
use flint_relay_server::{serve_with_shutdown, RelayConfig, RelayState};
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

    /// Enable bounded encrypted ciphertext ring buffer on `/v2/room` (default: true).
    #[arg(
        long,
        default_value_t = true,
        action = clap::ArgAction::Set,
        env = "FLINT_RELAY_ROOM_SPOOL_ENABLED"
    )]
    room_spool_enabled: bool,

    /// Maximum buffered encrypted bytes per room when spool is enabled (default: 16 MiB).
    #[arg(
        long,
        default_value_t = DEFAULT_ROOM_SPOOL_MAX_BYTES,
        env = "FLINT_RELAY_ROOM_SPOOL_MAX_BYTES"
    )]
    room_spool_max_bytes: usize,

    /// TTL in seconds for buffered encrypted room envelopes (default: 72h).
    #[arg(
        long,
        default_value_t = DEFAULT_ROOM_SPOOL_TTL_SECS,
        env = "FLINT_RELAY_ROOM_SPOOL_TTL_SECS"
    )]
    room_spool_ttl_secs: u64,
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
        room_spool_enabled: args.room_spool_enabled,
        room_spool_max_bytes_per_room: args.room_spool_max_bytes,
        room_spool_ttl: Duration::from_secs(args.room_spool_ttl_secs),
        ..RelayConfig::default()
    };
    let state = RelayState::with_config(config);

    let listener = TcpListener::bind(&args.bind).await?;
    let local_addr = listener.local_addr()?;
    info!(bind = %local_addr, "flint-relay listening");

    serve_with_shutdown(listener, state, shutdown_signal()).await?;

    info!("flint-relay shut down cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
