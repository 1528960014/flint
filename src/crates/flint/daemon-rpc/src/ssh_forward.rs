//! Own a daemon SSH forward until stop/disconnect. OpenSSH sessions carry
//! each accepted stream via direct-tcpip (-W), never a remote shell command.
use super::{
    build_ssh_base_args, process_manager, valid_ssh_host, ActiveSshTransport, PortForward,
    PortForwardRequest,
};
use std::{
    io,
    process::Stdio,
    sync::{Arc, Mutex},
};
use tokio::{
    io::AsyncWriteExt,
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
};
use tokio_util::sync::CancellationToken;

pub(super) struct LiveForward {
    pub(super) connection_id: String,
    state: Arc<Mutex<PortForward>>,
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl Drop for LiveForward {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl LiveForward {
    pub(super) fn snapshot(&self) -> PortForward {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    pub(super) fn running(&self) -> bool {
        self.task.as_ref().is_some_and(|t| !t.is_finished())
    }
    pub(super) async fn stop(mut self) {
        self.cancel.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
    pub(super) async fn start(
        transport: ActiveSshTransport,
        req: PortForwardRequest,
    ) -> Result<Self, String> {
        if !matches!(
            transport,
            ActiveSshTransport::Local | ActiveSshTransport::OpenSsh { .. }
        ) {
            return Err("This transport does not support SSH port forwarding".into());
        }
        let remote_host = req
            .remote_host
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "127.0.0.1".into());
        if !valid_ssh_host(&remote_host) {
            return Err("Invalid forwarding host".into());
        }
        let host = if req.expose_on_lan {
            "0.0.0.0"
        } else {
            "127.0.0.1"
        };
        let preferred = req.local_port.unwrap_or(0);
        let listener = match TcpListener::bind((host, preferred)).await {
            Err(e) if preferred != 0 && e.kind() == io::ErrorKind::AddrInUse => {
                TcpListener::bind((host, 0)).await
            }
            other => other,
        }
        .map_err(|e| format!("Cannot bind forward: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let connection_id = req.connection_id;
        let state = Arc::new(Mutex::new(PortForward {
            id: format!("pf-{}", uuid::Uuid::new_v4().simple()),
            connection_id: connection_id.clone(),
            direction: "local".into(),
            label: req.label,
            local_host: host.into(),
            local_port: port,
            requested_local_port: (preferred != 0 && preferred != port).then_some(preferred),
            remote_host: remote_host.clone(),
            remote_port: req.remote_port,
            active_connections: 0,
            total_connections: 0,
            last_error: None,
        }));
        let cancel = CancellationToken::new();
        let end = cancel.clone();
        let stats = state.clone();
        let task = tokio::spawn(async move {
            let mut streams = JoinSet::new();
            loop {
                tokio::select! {
                    biased;
                    _ = end.cancelled() => break,
                    Some(done) = streams.join_next(), if !streams.is_empty() => {
                        let mut s = stats.lock().unwrap_or_else(|e| e.into_inner());
                        s.active_connections -= 1;
                        if let Ok(Err(error)) = done { s.last_error = Some(format!("{error}")); }
                    }
                    accepted = listener.accept(), if streams.len() < 128 => {
                        let (socket, _) = match accepted { Ok(v) => v, Err(_) => break };
                        let dest = remote_host.clone();
                        let transport = transport.clone();
                        streams.spawn(async move { carry(socket, transport, &dest, req.remote_port).await });
                        let mut s = stats.lock().unwrap_or_else(|e| e.into_inner());
                        s.active_connections += 1;
                        s.total_connections += 1;
                    }
                }
            }
            drop(listener);
            streams.shutdown().await;
        });
        Ok(Self {
            connection_id,
            state,
            cancel,
            task: Some(task),
        })
    }
}

async fn carry(
    mut socket: TcpStream,
    transport: ActiveSshTransport,
    dest: &str,
    port: u16,
) -> io::Result<()> {
    let dest = dest.trim_start_matches('[').trim_end_matches(']');
    match transport {
        ActiveSshTransport::Local => {
            let mut target = TcpStream::connect((dest, port)).await?;
            tokio::io::copy_bidirectional(&mut socket, &mut target).await?;
        }
        ActiveSshTransport::OpenSsh {
            host,
            port: ssh_port,
            username,
            identity_file,
            proxy_jump,
        } => {
            let args = build_ssh_base_args(
                &host,
                ssh_port,
                &username,
                identity_file.as_deref(),
                proxy_jump.as_deref(),
            )?;
            let target = if dest.contains(':') {
                format!("[{dest}]:{port}")
            } else {
                format!("{dest}:{port}")
            };
            let mut child = process_manager::create_tokio_command("ssh")
                .args(["-T", "-W", &target])
                .args(args)
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?;
            let mut input = child
                .stdin
                .take()
                .ok_or_else(|| io::Error::other("SSH input unavailable"))?;
            let mut output = child
                .stdout
                .take()
                .ok_or_else(|| io::Error::other("SSH output unavailable"))?;
            let (mut read, mut write) = socket.split();
            // Drop ChildStdin as soon as this direction reaches EOF; an
            // upstream waiting for EOF must be able to send its final reply.
            let upload = async move {
                tokio::io::copy(&mut read, &mut input).await?;
                input.shutdown().await
            };
            let download = async {
                tokio::io::copy(&mut output, &mut write).await?;
                write.shutdown().await
            };
            tokio::try_join!(upload, download)?;
            if !child.wait().await?.success() {
                return Err(io::Error::other("SSH forward failed"));
            }
        }
        _ => return Err(io::Error::other("Unsupported SSH transport")),
    }
    Ok(())
}
