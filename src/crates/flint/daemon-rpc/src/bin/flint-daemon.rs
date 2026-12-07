//! Standalone Flint Rust Daemon (`flint-daemon --stdio`) for the Electron
//! desktop shell.

use flint_daemon_rpc::{
    register_default_commands, run_stdio_server, DaemonEventBus, DaemonRouter,
};
use std::sync::Arc;

#[tokio::main]
async fn main() {
    let mut router = DaemonRouter::new();
    register_default_commands(&mut router, env!("CARGO_PKG_VERSION"));

    let events = DaemonEventBus::new(1024);
    if let Err(error) = run_stdio_server(Arc::new(router), events).await {
        eprintln!("[flint-daemon] fatal stdio server error: {error}");
        std::process::exit(1);
    }
}
