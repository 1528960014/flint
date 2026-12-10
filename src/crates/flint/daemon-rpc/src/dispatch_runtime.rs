//! Detached dispatch over the daemon's *active* SSH or authenticated account
//! channel. Only a target receipt enters the observer index. The private
//! preparation receipt is not a running job: it pins the target and Git worktree
//! across a lost submit response so the caller can retry the same intent.

use super::{
    build_remote_ssh_probe_script, decode_device_dispatch_response, encode_device_dispatch_command,
    now_rfc3339, parse_kv_lines, run_active_ssh_command_with_stdin, save_json_struct,
    shell_quote_posix, ActiveSshTransport, DaemonEventBus, DaemonRelayBridge,
    DispatchSubmitRequest, DispatchTarget, DispatchTargetRequest, OutboundDispatchRecord,
    RemoteSparkVoiceStore, DISPATCH_JOB_UPDATED_EVENT,
};
use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use flint_memory2::sha256_hex;
use openbitfun_core::service::git::{execute_git_command, GitService};
use openbitfun_core::service::remote_ssh::dispatch_ssh::validate_dispatch_protocol;
use openbitfun_core::service::worktree::{WorktreeCreateRequest, WorktreeService};
use openbitfun_core_types::agent_identity_wire::{
    translate_agent_identity_command, translate_agent_identity_response, AgentIdentityDialect,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

#[async_trait]
trait TargetRpc: Sync {
    /// Verbs are constants selected by the controller, never shell input.
    async fn call(&self, verb: &'static str, args: Value) -> Result<Value>;
}

enum LiveTarget {
    Ssh {
        connection_id: String,
        name: String,
        transport: ActiveSshTransport,
        cli: String,
    },
    Device {
        device_id: String,
        name: String,
        relay: Arc<DaemonRelayBridge>,
    },
}

impl LiveTarget {
    async fn connect(
        store: &RemoteSparkVoiceStore,
        target: &DispatchTargetRequest,
        submitting: bool,
    ) -> Result<Self> {
        match target {
            DispatchTargetRequest::Local => {
                bail!("Select an SSH or account-device dispatch target")
            }
            DispatchTargetRequest::Ssh { connection_id, .. } => {
                let conn = store.ssh_active.lock().await.get(connection_id).cloned().ok_or_else(||
                    anyhow!("SSH connection '{connection_id}' is not connected; connect it before dispatching"))?;
                if conn.config.container.is_some()
                    || !matches!(
                        conn.transport,
                        ActiveSshTransport::OpenSsh { .. } | ActiveSshTransport::Wsl { .. }
                    )
                {
                    bail!("Dispatch requires a plain SSH target with a detached CLI runner; select a non-container remote connection");
                }
                let (out, err, code) = run_active_ssh_command_with_stdin(
                    &conn.transport,
                    &build_remote_ssh_probe_script(""),
                    &[],
                    Duration::from_secs(30),
                )
                .await
                .map_err(anyhow::Error::msg)
                .with_context(|| format!("Check the SSH client and reconnect '{connection_id}'"))?;
                if code != 0 {
                    bail!(
                        "Cannot reach SSH target '{connection_id}'; reconnect and retry: {}",
                        detail(&err)
                    );
                }
                let cli = parse_kv_lines(&out).remove("cli").filter(|p| !p.trim().is_empty())
                    .ok_or_else(|| anyhow!("Install the Flint dispatch CLI on SSH target '{connection_id}' and retry"))?;
                Ok(Self::Ssh {
                    connection_id: connection_id.clone(),
                    name: conn.config.name,
                    transport: conn.transport,
                    cli,
                })
            }
            DispatchTargetRequest::Device { device_id, .. } => {
                let relay = &store.relay_bridge;
                let snapshot = relay.snapshot().await;
                if !snapshot.authenticated {
                    bail!("Sign in to the account relay before dispatching to '{device_id}'");
                }
                if snapshot.authenticated_device_id.as_deref() == Some(device_id) {
                    bail!("Select another online account device, not this controller");
                }
                let name = if submitting {
                    let list = relay
                        .list_devices_if_live()
                        .await
                        .map_err(anyhow::Error::msg)
                        .context("Cannot confirm target presence; check the account relay and refresh devices")?
                        .ok_or_else(|| anyhow!("Account session ended; sign in and retry"))?;
                    let device = list.into_iter().find(|dev| &dev.device_id == device_id)
                        .ok_or_else(|| anyhow!("Device '{device_id}' is not registered on this account; refresh targets"))?;
                    if !device.online {
                        bail!("Device '{device_id}' is offline; bring it online and retry");
                    }
                    if device.compatible == Some(false) {
                        bail!("Update the dispatch runner on device '{device_id}'");
                    }
                    device.device_alias.unwrap_or(device.device_name)
                } else {
                    device_id.clone()
                };
                Ok(Self::Device {
                    device_id: device_id.clone(),
                    name,
                    relay: relay.clone(),
                })
            }
        }
    }

    fn record_target(&self, workspace_path: String) -> DispatchTarget {
        match self {
            Self::Ssh {
                connection_id,
                name,
                ..
            } => DispatchTarget::Ssh {
                connection_id: connection_id.clone(),
                workspace_path,
                display_name: name.clone(),
            },
            Self::Device {
                device_id, name, ..
            } => DispatchTarget::Device {
                device_id: device_id.clone(),
                workspace_path,
                display_name: name.clone(),
            },
        }
    }
}

fn detail(raw: &str) -> String {
    raw.trim().chars().take(600).collect()
}

#[async_trait]
impl TargetRpc for LiveTarget {
    async fn call(&self, verb: &'static str, args: Value) -> Result<Value> {
        let (command, response) = match self {
            Self::Device {
                device_id, relay, ..
            } => {
                let command = format!("dispatch_target_{}", verb.trim_start_matches('_'));
                let args =
                    translate_agent_identity_command(&command, args, AgentIdentityDialect::Legacy)
                        .map_err(anyhow::Error::msg)?;
                let frame =
                    encode_device_dispatch_command(&command, args).map_err(anyhow::Error::msg)?;
                let raw = relay.device_rpc_if_live(device_id, &frame, Some(110_000)).await
                    .map_err(anyhow::Error::msg).with_context(|| format!("Cannot deliver {verb} to '{device_id}'; check the device and relay connection"))?
                    .ok_or_else(|| anyhow!("Account relay is not connected; sign in and retry"))?;
                let value = decode_device_dispatch_response(&raw).map_err(anyhow::Error::msg)?;
                (command, value)
            }
            Self::Ssh {
                connection_id,
                transport,
                cli,
                ..
            } => {
                let args =
                    translate_agent_identity_command(verb, args, AgentIdentityDialect::Legacy)
                        .map_err(anyhow::Error::msg)?;
                let cmd = format!(
                    "{} dispatch {}",
                    shell_quote_posix(cli),
                    shell_quote_posix(verb)
                );
                let bytes = serde_json::to_vec(&args)?;
                let (out, err, code) = run_active_ssh_command_with_stdin(transport, &cmd, &bytes, Duration::from_secs(110))
                    .await.map_err(anyhow::Error::msg).with_context(|| format!("Cannot deliver dispatch {verb} on SSH '{connection_id}'; reconnect and retry"))?;
                if code != 0 {
                    let parsed = serde_json::from_str::<Value>(&out).ok();
                    let reason = parsed
                        .as_ref()
                        .and_then(|v| v["error"].as_str())
                        .unwrap_or(&err);
                    bail!(
                        "SSH target '{connection_id}' rejected dispatch {verb} (exit {code}): {}",
                        detail(reason)
                    );
                }
                (
                    verb.to_owned(),
                    serde_json::from_str(out.trim())
                        .context("Target did not return a JSON receipt; check the installed CLI")?,
                )
            }
        };
        translate_agent_identity_response(
            &command,
            response,
            &Value::Null,
            AgentIdentityDialect::Canonical,
        )
        .map_err(anyhow::Error::msg)
    }
}

fn check_id(id: &str, field: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 128
        || id == "."
        || id == ".."
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        bail!("Invalid dispatch {field}: expected 1-128 identifier bytes");
    }
    Ok(())
}

fn validate_images(images: &[Value], device: bool) -> Result<()> {
    let mut total = 0;
    for image in images {
        let data = image["dataUrl"].as_str().unwrap_or_default();
        if !data.starts_with("data:image/")
            || data.len() > 8 * 1024 * 1024
            || image["mimeType"].as_str().is_none()
            || image["id"]
                .as_str()
                .is_none_or(|id| id.trim().is_empty() || id.len() > 128)
        {
            bail!("Invalid dispatch image attachment");
        }
        total += data.len();
    }
    if images.len() > 8 || total > 16 * 1024 * 1024 || (device && total > 192 * 1024) {
        bail!(
            "Dispatch attachments exceed the target transport budget; reduce the images or use SSH"
        );
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct Prepared {
    intent_hash: String,
    record: OutboundDispatchRecord,
}

async fn operation(rpc: &dyn TargetRpc, verb: &'static str, args: &Value) -> Result<Value> {
    tokio::time::timeout(Duration::from_secs(30 * 60), async {
        loop {
            let reply = rpc.call(verb, args.clone()).await?;
            if reply["pending"] != true {
                return Ok(reply);
            }
            tokio::time::sleep(Duration::from_millis(750)).await;
        }
    })
    .await
    .context("Target workspace operation timed out; retry with the same jobId")?
}

struct BundleDirectory(PathBuf);
impl Drop for BundleDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// When the target's clone cannot reach the pinned commit, use the same
// start/chunk/commit mailbox as the device controller. Works over either
// JSON transport without placing repository data on a command line.
async fn deliver_bundle(
    rpc: &dyn TargetRpc,
    req: &DispatchSubmitRequest,
    version: u64,
    checkout: &str,
    branch: &str,
) -> Result<()> {
    use sha2::{Digest, Sha256};
    let dir = std::env::temp_dir().join(format!("flint-dispatch-{}", uuid::Uuid::new_v4()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
    }
    #[cfg(not(unix))]
    fs::create_dir(&dir)?;
    let dir = BundleDirectory(dir);
    let path = dir.0.join("base.bundle");
    execute_git_command(
        checkout,
        &[
            "bundle",
            "create",
            path.to_str().context("Invalid bundle path")?,
            &format!("refs/heads/{branch}"),
        ],
    )
    .await?;
    let mut file = tokio::fs::File::open(&path).await?;
    let size = file.metadata().await?.len();
    let mut hash = Sha256::new();
    let mut buf = vec![0; 96 * 1024];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    let begin = rpc.call("__workspace_bundle_begin", json!({
        "protocolVersion": version, "jobId": req.job_id, "sha256": format!("{:x}", hash.finalize()), "size": size,
    })).await?;
    if begin["committed"] == true {
        return Ok(());
    }
    let mut offset = begin["offset"]
        .as_u64()
        .filter(|n| *n <= size && begin["accepted"] == true)
        .context("Target refused the Git bundle or returned an invalid offset")?;
    file.seek(std::io::SeekFrom::Start(offset)).await?;
    while offset < size {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            bail!("Git bundle ended before its declared size");
        }
        let reply = rpc.call("__workspace_bundle_chunk", json!({
            "jobId": req.job_id, "offset": offset, "dataBase64": super::base64_encode(&buf[..n]),
        })).await?;
        offset += n as u64;
        if reply["accepted"] != true || reply["offset"] != offset {
            bail!("Target returned a mismatched Git bundle receipt");
        }
    }
    let reply = operation(
        rpc,
        "__workspace_bundle_commit",
        &json!({ "jobId": req.job_id }),
    )
    .await?;
    if reply["committed"] != true {
        bail!("Target failed to import the dispatch Git bundle");
    }
    Ok(())
}

fn shareable_remote(remote: &str) -> bool {
    // A local Git credential or controller filesystem path is not a delivery
    // input. Use the bundle path instead of sending either to another device.
    if let Ok(url) = url::Url::parse(remote) {
        return url.host().is_some()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && (url.scheme() == "ssh" || (url.scheme() == "https" && url.username().is_empty()));
    }
    remote.split_once('@').is_some_and(|(user, address)| {
        user.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            && address.split_once(':').is_some_and(|(host, path)| {
                !host.is_empty() && !host.contains('/') && !path.is_empty()
            })
    })
}

async fn prepare(
    target: &LiveTarget,
    req: &DispatchSubmitRequest,
    version: u64,
    fingerprint: &str,
    journal: &Path,
) -> Result<OutboundDispatchRecord> {
    let source = req
        .source_workspace_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .context("Select a local Git workspace for the dispatch baseline")?;
    let claim = format!("dispatch:{}", req.job_id);
    let created = WorktreeService::create(WorktreeCreateRequest {
        request_id: req.job_id.clone(),
        project_workspace_id: req.source_workspace_id.clone(),
        project_workspace_path: source.into(),
        source_workspace_path: Some(source.into()),
        base_ref: req.base_ref.clone(),
        copy_local_changes: req.include_uncommitted,
        claimed_by: Some(claim.clone()),
        task_slug: Some(format!(
            "dispatch-{}",
            &sha256_hex(req.job_id.as_bytes())[..16]
        )),
    })
    .await
    .context("Could not prepare the controller's managed dispatch worktree")?
    .worktree;
    let prepared = async {
        let checkout = &created.path;
        let branch = created.branch.as_deref().context("Managed dispatch worktree has no branch")?;
        if req.include_uncommitted {
            // Never stage the user's checkout: only Git-visible changes copied
            // by WorktreeService into this job's separate baseline are eligible.
            execute_git_command(checkout, &["add", "-A"]).await?;
            if !execute_git_command(checkout, &["diff", "--cached", "--name-only"]).await?.trim().is_empty() {
                execute_git_command(checkout, &["-c", "commit.gpgsign=false", "-c", "user.name=Flint Dispatch",
                    "-c", "user.email=dispatch@flint.invalid", "commit", "--no-verify", "-m", "Dispatch baseline"]).await?;
            }
        }
        let commit = GitService::resolve_revision(checkout, "HEAD").await?;
        let remote = execute_git_command(checkout, &["remote", "get-url", "origin"]).await.ok()
            .map(|s| s.trim().to_owned()).filter(|s| shareable_remote(s));
        let project = &created.project_workspace_path;
        let repo_key = sha256_hex(format!("openbitfun-dispatch-repo{}", remote.as_ref()
            .map(|s| format!("remote:{s}")).unwrap_or_else(|| format!("local:{project}"))).as_bytes());
        let config = json!({ "protocolVersion": version, "jobId": req.job_id, "repoKey": &repo_key[..16],
            "projectLabel": Path::new(project).file_name().and_then(|s| s.to_str()).unwrap_or("project"),
            "remoteUrl": remote, "baseCommit": commit, "branch": branch });
        let mut response = operation(target, "__workspace_provision", &config).await?;
        if response["needsBundle"] == true && response["provisioned"] != true {
            deliver_bundle(target, req, version, checkout, branch).await?;
            response = operation(target, "__workspace_provision", &config).await?;
        }
        let workspace = response["workspacePath"].as_str().filter(|s| !s.trim().is_empty() && response["provisioned"] == true)
            .context("Target did not provision a managed worktree; check target disk and Git access")?.to_owned();
        let now = now_rfc3339();
        let record = OutboundDispatchRecord {
            job_id: req.job_id.clone(), session_id: req.session_id.clone(), target: target.record_target(workspace.clone()),
            workspace_path: workspace, source_workspace_id: req.source_workspace_id.clone(),
            source_workspace_path: req.source_workspace_path.clone(), baseline_worktree_id: Some(created.worktree_id.clone()),
            baseline_worktree_path: Some(checkout.clone()), baseline_project_workspace_path: Some(project.clone()),
            base_commit: Some(commit), branch: Some(branch.to_owned()), remote_url: remote, synced_head_commit: None,
            prompt_preview: req.prompt.chars().take(160).collect(), title: req.title.clone(), agent_type: Some(req.agent_type.clone()),
            approval_policy: Some(req.approval_policy.clone()), model: req.model.clone(), reasoning_preset: req.reasoning_preset.clone(),
            last_cursor: 0, last_state: "prepared".into(), created_at: now.clone(), updated_at: now,
            submit_fingerprint: Some(fingerprint.to_owned()),
        };
        let prep = Prepared { intent_hash: fingerprint.to_owned(), record: record.clone() };
        let path = journal.to_owned();
        tokio::task::spawn_blocking(move || save_json_struct(&path, &prep)).await?.map_err(anyhow::Error::msg)?;
        Ok(record)
    }.await;
    if prepared.is_err() {
        WorktreeService::release_claim_for_worktree(
            &created.project_workspace_path,
            &created.worktree_id,
            &claim,
        )
        .await
        .context("Dispatch preparation failed and the worktree claim could not be released")?;
    }
    prepared
}

fn request_target(target: &DispatchTarget) -> DispatchTargetRequest {
    match target {
        DispatchTarget::Local => DispatchTargetRequest::Local,
        DispatchTarget::Ssh {
            connection_id,
            workspace_path,
            ..
        } => DispatchTargetRequest::Ssh {
            connection_id: connection_id.clone(),
            workspace_path: workspace_path.clone(),
        },
        DispatchTarget::Device {
            device_id,
            workspace_path,
            ..
        } => DispatchTargetRequest::Device {
            device_id: device_id.clone(),
            workspace_path: workspace_path.clone(),
        },
    }
}

fn same_owner(a: &DispatchTarget, b: &DispatchTargetRequest) -> bool {
    match (a, b) {
        (
            DispatchTarget::Ssh {
                connection_id: a, ..
            },
            DispatchTargetRequest::Ssh {
                connection_id: b, ..
            },
        ) => a == b,
        (
            DispatchTarget::Device { device_id: a, .. },
            DispatchTargetRequest::Device { device_id: b, .. },
        ) => a == b,
        (DispatchTarget::Local, DispatchTargetRequest::Local) => true,
        _ => false,
    }
}

pub(super) async fn bound_record(
    store: &RemoteSparkVoiceStore,
    req: &DispatchSubmitRequest,
) -> Result<Option<OutboundDispatchRecord>> {
    let record = store
        .dispatch_jobs
        .lock()
        .await
        .iter()
        .find(|r| r.job_id == req.job_id)
        .cloned();
    if record
        .as_ref()
        .is_some_and(|r| r.session_id != req.session_id || !same_owner(&r.target, &req.target))
    {
        bail!("Dispatch jobId already belongs to another session or target; use a new jobId");
    }
    // Only remote submissions have a preparation. An ambiguous submit may
    // already be running there even though the observer has no ACK yet.
    if matches!(req.target, DispatchTargetRequest::Local)
        && tokio::fs::try_exists(journal_path(store, &req.job_id)).await?
    {
        bail!("Dispatch jobId is reserved for a remote submission; retry on the original target or use a new jobId");
    }
    Ok(record)
}

fn journal_path(store: &RemoteSparkVoiceStore, id: &str) -> PathBuf {
    store
        .base_dir
        .join("dispatch_preparations")
        .join(format!("{}.json", sha256_hex(id.as_bytes())))
}

fn submit_fingerprint(req: &DispatchSubmitRequest) -> Result<String> {
    // A picker leaves workspacePath empty; an observer can fill it from the
    // receipt. The target, not the controller, owns this execution path.
    let mut intent = serde_json::to_value(req)?;
    intent["target"]
        .as_object_mut()
        .context("Invalid dispatch target")?
        .remove("workspacePath");
    Ok(sha256_hex(&serde_json::to_vec(&intent)?))
}

pub(super) async fn submit_remote(
    store: &RemoteSparkVoiceStore,
    req: DispatchSubmitRequest,
    existing: Option<OutboundDispatchRecord>,
    events: &DaemonEventBus,
) -> Result<Value> {
    check_id(&req.job_id, "jobId")?;
    check_id(&req.session_id, "sessionId")?;
    if req.prompt.trim().is_empty()
        || req.prompt.len() > 32 * 1024
        || req.agent_type.trim().is_empty()
    {
        bail!("Provide an agent and a nonempty dispatch prompt of at most 32 KiB");
    }
    validate_images(
        &req.attachments,
        matches!(req.target, DispatchTargetRequest::Device { .. }),
    )?;
    let target = LiveTarget::connect(store, &req.target, true).await?;
    let protocol = target.call("probe", json!({})).await?;
    validate_dispatch_protocol(&protocol, Some(&req.approval_policy))
        .context("Incompatible dispatch target; update the target CLI")?;
    let version = protocol["protocolVersion"]
        .as_u64()
        .context("Target did not negotiate a dispatch version")?;
    let fingerprint = submit_fingerprint(&req)?;
    let journal = journal_path(store, &req.job_id);
    // A pre-fix queued row has no receipt/fingerprint. It cannot serve as
    // proof of delivery or authorize a path on the target.
    let record = if let Some(old) = existing.filter(|r| r.submit_fingerprint.is_some()) {
        if old.submit_fingerprint.as_deref() != Some(&fingerprint) {
            bail!("Dispatch jobId conflicts with the original submission");
        }
        old
    } else {
        match tokio::fs::read(&journal).await {
            Ok(bytes) => {
                let prep: Prepared = serde_json::from_slice(&bytes)
                    .context("Invalid dispatch preparation; not resubmitting")?;
                if prep.intent_hash != fingerprint
                    || !same_owner(&prep.record.target, &req.target)
                    || prep.record.job_id != req.job_id
                    || prep.record.session_id != req.session_id
                {
                    bail!("Dispatch jobId is already bound to another preparation");
                }
                prep.record
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                prepare(&target, &req, version, &fingerprint, &journal).await?
            }
            Err(e) => return Err(e.into()),
        }
    };
    let ack = deliver_submit(store, &target, version, &req, record, events).await?;
    // The durable observer now owns the baseline. A redundant preparation
    // after a crash is harmless and cannot turn a confirmed ACK into failure.
    let _ = tokio::fs::remove_file(journal).await;
    Ok(ack)
}

async fn deliver_submit(
    store: &RemoteSparkVoiceStore,
    rpc: &dyn TargetRpc,
    version: u64,
    req: &DispatchSubmitRequest,
    mut record: OutboundDispatchRecord,
    events: &DaemonEventBus,
) -> Result<Value> {
    let mut payload = json!({
        "protocolVersion": version, "jobId": req.job_id, "sessionId": req.session_id,
        "workspacePath": record.workspace_path, "agentType": req.agent_type, "prompt": req.prompt,
        "approvalPolicy": req.approval_policy,
    });
    for (name, value) in [
        ("model", &req.model),
        ("reasoningPreset", &req.reasoning_preset),
        ("title", &req.title),
    ] {
        if let Some(value) = value {
            payload[name] = json!(value);
        }
    }
    if !req.attachments.is_empty() {
        payload["attachments"] = json!(req.attachments);
    }

    let ack = rpc
        .call("submit", payload)
        .await
        .context("No confirmed target receipt; retry with the same jobId and sessionId")?;
    if ack["accepted"] != true || ack["jobId"] != req.job_id || ack["sessionId"] != req.session_id {
        bail!("Dispatch target did not acknowledge the requested jobId and sessionId; verify the target and retry with the same IDs");
    }
    record.last_state = ack["state"]
        .as_str()
        .filter(|s| !s.is_empty())
        .context("Dispatch receipt is missing target state")?
        .to_owned();
    record.updated_at = now_rfc3339();
    {
        let mut jobs = store.dispatch_jobs.lock().await;
        if let Some(old) = jobs.iter_mut().find(|r| r.job_id == req.job_id) {
            *old = record;
        } else {
            jobs.push(record);
        }
    }
    store
        .persist_dispatch_jobs()
        .await
        .map_err(anyhow::Error::msg)
        .context(
            "Target accepted the job but the observer could not be saved; retry with the same IDs",
        )?;
    events.emit(
        DISPATCH_JOB_UPDATED_EVENT,
        json!({"jobId": req.job_id, "state": ack["state"]}),
    );
    Ok(ack)
}

async fn deliver_append(rpc: &dyn TargetRpc, req: &Value, device: bool) -> Result<Value> {
    let message = req["messageId"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 128)
        .context("Supply a stable messageId for remote dispatch append and reuse it on retries")?;
    let images = match req.get("attachments") {
        None | Some(Value::Null) => &[][..],
        Some(v) => v
            .as_array()
            .context("Invalid dispatch attachments")?
            .as_slice(),
    };
    validate_images(images, device)?;
    let content = req["content"]
        .as_str()
        .context("Provide dispatch message content")?;
    if (content.trim().is_empty() && images.is_empty())
        || content.len() + req["displayContent"].as_str().map_or(0, str::len) > 32 * 1024
    {
        bail!("Append requires text or an attachment, with at most 32 KiB of text");
    }
    let ack = rpc
        .call("append", req.clone())
        .await
        .context("Append not confirmed; retry with the same messageId")?;
    if ack["messageId"] != message || !ack["accepted"].is_boolean() {
        bail!("Dispatch target returned a mismatched append receipt; verify the target and retry with the same messageId");
    }
    // Preserve a negative target receipt, never synthesize accepted:true.
    Ok(ack)
}

// Existing remote records must never fall through to the local simulation
// (notably dispatch_query, which accesses the controller's filesystem).
pub(super) async fn forward_remote(
    store: &RemoteSparkVoiceStore,
    id: &str,
    verb: &'static str,
    req: &Value,
) -> Result<Option<Value>> {
    let target = store
        .dispatch_jobs
        .lock()
        .await
        .iter()
        .find(|r| r.job_id == id)
        .map(|r| r.target.clone());
    // Do not infer Local from a missing observer, even transiently while a
    // remote ACK is in flight. Only a positively local row may use that path.
    let target = match target {
        Some(DispatchTarget::Local) => return Ok(None),
        Some(target) => target,
        None if verb == "cancel" => return Ok(Some(json!({ "cancelled": false }))),
        None => bail!("Dispatch job '{id}' not found; confirm the submission before retrying"),
    };
    if verb == "sync_result" {
        bail!(
            "Remote result sync is not supported by this daemon; inspect the result on the target"
        );
    }
    let device = matches!(target, DispatchTarget::Device { .. });
    let rpc = LiveTarget::connect(store, &request_target(&target), false).await?;
    let result = match verb {
        "append" => deliver_append(&rpc, req, device).await?,
        "continue" => {
            let protocol = rpc.call("probe", json!({})).await?;
            validate_dispatch_protocol(&protocol, req["approvalPolicy"].as_str())?;
            let mut args = req.clone();
            args["protocolVersion"] = protocol["protocolVersion"].clone();
            rpc.call(verb, args).await?
        }
        _ => rpc.call(verb, req.clone()).await?,
    };
    let state = match verb {
        "status" | "continue" => result["state"].as_str(),
        "cancel" if result["cancelled"] == true => Some("cancelled"),
        _ => None,
    };
    if let Some(state) = state {
        let changed = {
            let mut jobs = store.dispatch_jobs.lock().await;
            jobs.iter_mut()
                .find(|r| r.job_id == id && r.last_state != state)
                .is_some_and(|r| {
                    r.last_state = state.to_owned();
                    r.updated_at = now_rfc3339();
                    true
                })
        };
        if changed {
            store
                .persist_dispatch_jobs()
                .await
                .map_err(anyhow::Error::msg)?;
        }
    }
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_spark_voice::{run_transport_child, tests::setup_router};
    use openbitfun_core::util::process_manager;

    // Independent, stateful stdin receiver: a repeat must be byte-identical to
    // what the target originally received. The ACK comes from the subprocess,
    // not from the controller; no provider, remote credentials or sshd needed.
    struct FixtureTarget(PathBuf);
    #[async_trait]
    impl TargetRpc for FixtureTarget {
        async fn call(&self, verb: &'static str, body: Value) -> Result<Value> {
            #[cfg(windows)]
            let mut cmd = {
                let mut cmd = process_manager::create_tokio_command("powershell.exe");
                cmd.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    r#"
                    $ErrorActionPreference = 'Stop'
                    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
                    $body = [Console]::In.ReadToEnd()
                    $p = Join-Path $env:FIXTURE_TARGET ($env:FIXTURE_VERB + '.received')
                    if ([IO.File]::Exists($p) -and [IO.File]::ReadAllText($p) -cne $body) { exit 7 }
                    [IO.File]::WriteAllText($p, $body)
                    [Console]::Write([IO.File]::ReadAllText($p + '.ack'))
                "#,
                ]);
                cmd
            };
            #[cfg(not(windows))]
            let mut cmd = {
                let mut cmd = process_manager::create_tokio_command("sh");
                cmd.args([
                    "-c",
                    r#"set -eu
                    p="$FIXTURE_TARGET/$FIXTURE_VERB.received"
                    cat > "$p.in"
                    if test -f "$p" && ! cmp -s "$p.in" "$p"; then exit 7; fi
                    mv "$p.in" "$p"
                    cat "$p.ack"
                "#,
                ]);
                cmd
            };
            cmd.env("FIXTURE_TARGET", &self.0).env("FIXTURE_VERB", verb);
            let (out, _, code) =
                run_transport_child(cmd, &serde_json::to_vec(&body)?, Duration::from_secs(10))
                    .await
                    .map_err(anyhow::Error::msg)?;
            if code != 0 {
                bail!("Target rejected reused ID or is unavailable (exit {code})");
            }
            Ok(serde_json::from_str(out.trim())?)
        }
    }

    fn task(target: Value) -> DispatchSubmitRequest {
        serde_json::from_value(json!({
            "target": target, "jobId":"job-1", "sessionId":"session-1", "sourceWorkspacePath":"/controller/work",
            "agentType":"Standard", "prompt":"Review the full plan: ".to_owned() + &"example ".repeat(150),
            "model":"fixture-model", "reasoningPreset":"high", "title":"Review", "approvalPolicy":"reject-and-report",
            "attachments":[{"id":"img","mimeType":"image/png","dataUrl":"data:image/png;base64,AA=="}],
        })).unwrap()
    }

    #[tokio::test]
    async fn dispatch_delivers_complete_task_and_append_and_records_only_matched_receipts() {
        let (dir, store, _, events) = setup_router("ack-target");
        let target = FixtureTarget(dir.clone());
        let request = task(json!({"kind":"ssh","connectionId":"ssh-test","workspacePath":""}));
        let record: OutboundDispatchRecord = serde_json::from_value(json!({
            "jobId":"job-1", "sessionId":"session-1", "workspacePath":"/target/worktree", "promptPreview":"Review",
            "lastState":"prepared", "lastCursor":0, "createdAt":"test", "updatedAt":"test",
            "target":{"kind":"ssh","connectionId":"ssh-test","workspacePath":"/target/worktree","displayName":"test"}
        })).unwrap();
        let ack_file = dir.join("submit.received.ack");
        fs::write(
            &ack_file,
            br#"{"accepted":true,"jobId":"wrong","sessionId":"session-1","state":"queued"}"#,
        )
        .unwrap();
        let mut updates = events.subscribe();
        assert!(
            deliver_submit(&store, &target, 6, &request, record.clone(), &events)
                .await
                .is_err()
        );
        assert!(store.dispatch_jobs.lock().await.is_empty());
        assert!(!store.dispatch_jobs_path().exists());
        assert!(updates.try_recv().is_err());

        let ack =
            json!({"accepted":true, "jobId":"job-1","sessionId":"session-1","state":"running"});
        fs::write(&ack_file, ack.to_string()).unwrap();
        for _ in 0..2 {
            assert_eq!(
                deliver_submit(&store, &target, 6, &request, record.clone(), &events)
                    .await
                    .unwrap(),
                ack
            );
            assert_eq!(updates.try_recv().unwrap().payload["state"], "running");
        }
        let received: Value =
            serde_json::from_slice(&fs::read(dir.join("submit.received")).unwrap()).unwrap();
        assert_eq!(
            received,
            json!({"protocolVersion":6,"jobId":"job-1","sessionId":"session-1",
            "workspacePath":"/target/worktree","agentType":"Standard","prompt":request.prompt,
            "title":"Review","approvalPolicy":"reject-and-report","model":"fixture-model","reasoningPreset":"high","attachments":request.attachments})
        );
        let saved: Vec<OutboundDispatchRecord> =
            serde_json::from_slice(&fs::read(store.dispatch_jobs_path()).unwrap()).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].last_state, "running");
        assert!(!store.dispatch_events_path("job-1").exists());

        let message = json!({"jobId":"job-1","messageId":"stable","content":" keep whitespace ","displayContent":"note","attachments":request.attachments});
        let ack_file = dir.join("append.received.ack");
        fs::write(&ack_file, br#"{"accepted":true,"messageId":"unrelated"}"#).unwrap();
        assert!(deliver_append(&target, &message, false).await.is_err());
        let declined = json!({"accepted":false,"messageId":"stable"});
        fs::write(&ack_file, declined.to_string()).unwrap();
        assert_eq!(
            deliver_append(&target, &message, false).await.unwrap(),
            declined
        );
        let ack = json!({"accepted":true,"messageId":"stable"});
        fs::write(&ack_file, ack.to_string()).unwrap();
        for _ in 0..2 {
            assert_eq!(deliver_append(&target, &message, false).await.unwrap(), ack);
        }
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(dir.join("append.received")).unwrap())
                .unwrap(),
            message
        );
        let mut conflicting = message;
        conflicting["content"] = json!("new content with reused id");
        assert!(deliver_append(&target, &conflicting, false).await.is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn dispatch_preparation_reserves_identity_before_a_confirmed_receipt() {
        let (dir, store, router, events) = setup_router("pending-dispatch");
        let request = task(json!({"kind":"ssh","connectionId":"owner","workspacePath":""}));
        let fingerprint = submit_fingerprint(&request).unwrap();
        let mut retry = serde_json::to_value(&request).unwrap();
        retry["target"]["workspacePath"] = json!("/target/provisioned");
        let hash =
            |wire: Value| submit_fingerprint(&serde_json::from_value(wire).unwrap()).unwrap();
        assert_eq!(hash(retry.clone()), fingerprint);
        for (field, value) in [
            ("sessionId", json!("other-session")),
            (
                "target",
                json!({"kind":"ssh","connectionId":"other","workspacePath":""}),
            ),
            (
                "target",
                json!({"kind":"device","deviceId":"owner","workspacePath":""}),
            ),
            ("prompt", json!("different prompt")),
            ("attachments", json!([])),
            ("approvalPolicy", json!("auto")),
            ("model", json!("other-model")),
        ] {
            let mut changed = retry.clone();
            changed[field] = value;
            assert_ne!(hash(changed), fingerprint, "{field}");
        }

        let record = serde_json::from_value(json!({
            "jobId":"job-1", "sessionId":"session-1", "workspacePath":"/target/provisioned",
            "promptPreview":"Review", "lastState":"prepared", "lastCursor":0,
            "createdAt":"fixture", "updatedAt":"fixture", "submitFingerprint": fingerprint,
            "target":{"kind":"ssh","connectionId":"owner","workspacePath":"/target/provisioned","displayName":"owner"}
        })).unwrap();
        let journal = journal_path(&store, &request.job_id);
        save_json_struct(
            &journal,
            &Prepared {
                intent_hash: fingerprint,
                record,
            },
        )
        .unwrap();
        let local = task(json!({"kind":"local"}));
        let result = router
            .dispatch("dispatch_submit", json!({"request":local}), events.clone())
            .await;
        assert!(result.error.unwrap().message.contains("original target"));
        for (verb, req) in [
            (
                "dispatch_append",
                json!({"jobId":"job-1","messageId":"m","content":"pending"}),
            ),
            (
                "dispatch_answer",
                json!({"jobId":"job-1","requestId":"p","reply":"reject"}),
            ),
        ] {
            let result = router
                .dispatch(verb, json!({"request":req}), events.clone())
                .await;
            assert!(
                result.error.unwrap().message.contains("not found"),
                "{verb}"
            );
        }
        assert!(journal.is_file());
        assert!(store.dispatch_jobs.lock().await.is_empty());
        assert!(!store.dispatch_events_path("job-1").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn dispatch_unreachable_targets_never_create_an_observer_job() {
        let (dir, store, router, events) = setup_router("unreachable-targets");
        for (target, remedy) in [
            (
                json!({"kind":"ssh","connectionId":"missing","workspacePath":""}),
                "connect",
            ),
            (
                json!({"kind":"device","deviceId":"missing","workspacePath":""}),
                "Sign in",
            ),
        ] {
            let response = router
                .dispatch(
                    "dispatch_submit",
                    json!({"request": task(target)}),
                    events.clone(),
                )
                .await;
            let error = response.error.unwrap();
            assert!(format!("{error:?}").contains(remedy), "{error:?}");
            assert!(store.dispatch_jobs.lock().await.is_empty());
            assert!(!store.dispatch_jobs_path().exists());
            assert!(!store.dispatch_events_path("job-1").exists());
        }
        let legacy: OutboundDispatchRecord = serde_json::from_value(json!({
            "jobId":"legacy", "sessionId":"legacy-session", "workspacePath":"/target/ws",
            "promptPreview":"old", "lastState":"queued", "lastCursor":1, "createdAt":"old", "updatedAt":"old",
            "target":{"kind":"ssh","connectionId":"missing","workspacePath":"/target/ws","displayName":"old"}
        })).unwrap();
        store.dispatch_jobs.lock().await.push(legacy);
        store.persist_dispatch_jobs().await.unwrap();
        let before = fs::read(store.dispatch_jobs_path()).unwrap();
        let reply = router
            .dispatch(
                "dispatch_append",
                json!({"request":{
                    "jobId":"legacy", "messageId":"m", "content":"not delivered"
                }}),
                events,
            )
            .await;
        assert!(reply.error.unwrap().message.contains("not connected"));
        assert_eq!(fs::read(store.dispatch_jobs_path()).unwrap(), before);
        assert!(!store.dispatch_events_path("legacy").exists());
        let _ = fs::remove_dir_all(dir);
    }
}
