use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use openbitfun_services_core::exclusive_file_lease::{ExclusiveFileLease, ExclusiveFileLeaseError};
use openbitfun_services_core::process_manager::create_tokio_command;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, MutexGuard};
use tokio::time::{self, Instant};
use url::Url;
use uuid::Uuid;

use super::identity::GoogleIdentity;
use super::presence::{file_identity, file_token, Presence, APP_DATA, FORCE_FILE_STORE, TOKEN_FILE};
use super::{
    antigravity, ensure_unshared_home, AcpClientConfig, AntigravityAuth, Credential, SavedAccount,
    SECRET_STORE,
};
use crate::client::requirements::apply_command_environment;

const DEADLINE: Duration = Duration::from_secs(300);
const MAX_LINE: usize = 16_384;
const CALLBACK: &str = "https://antigravity.google/oauth-callback";
const REJECTED: &str = "antigravity.code_rejected";
const IN_PROGRESS: &str = "antigravity.flow_in_progress";
const NOT_FOUND: &str = "antigravity.flow_not_found";

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Intent {
    SignIn,
    AddAccount,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SignInRequest {
    Start {
        intent: Intent,
        gemini_dir: Option<String>,
    },
    Complete {
        flow_id: Uuid,
        code: String,
    },
    Cancel {
        flow_id: Uuid,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Starting,
    Waiting,
    Verifying,
    SignedIn,
    Failed,
    Cancelled,
    Expired,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInFlow {
    flow_id: Uuid,
    phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    verification_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

impl SignInFlow {
    pub fn is_signed_in(&self) -> bool {
        self.phase == Phase::SignedIn
    }

    fn is_running(&self) -> bool {
        matches!(
            self.phase,
            Phase::Starting | Phase::Waiting | Phase::Verifying
        )
    }

    fn receive_link(&mut self, url: String) -> Result<(), &'static str> {
        if let Some(previous) = &self.verification_url {
            return if previous == &url {
                Ok(())
            } else {
                Err("antigravity.code_rejected: CLI returned two different authorization URLs")
            };
        }
        self.verification_url = Some(url);
        self.phase = Phase::Waiting;
        Ok(())
    }
}

pub(super) struct RunningFlow {
    pub(super) view: SignInFlow,
    actions: mpsc::Sender<Action>,
}

enum Action {
    Complete(String, oneshot::Sender<Result<SignInFlow, &'static str>>),
    Cancel(oneshot::Sender<Result<SignInFlow, &'static str>>),
}

impl AntigravityAuth {
    pub async fn sign_in(
        self: &Arc<Self>,
        config: &AcpClientConfig,
        request: SignInRequest,
    ) -> Result<SignInFlow, &'static str> {
        match request {
            SignInRequest::Start { intent, gemini_dir } => {
                self.start(config, intent, gemini_dir.as_deref()).await
            }
            SignInRequest::Complete { flow_id, code } => {
                let code = validate_answer(&code).ok_or(REJECTED)?;
                self.send_action(flow_id, |reply| Action::Complete(code.to_owned(), reply))
                    .await
            }
            SignInRequest::Cancel { flow_id } => self.send_action(flow_id, Action::Cancel).await,
        }
    }

    async fn send_action(
        &self,
        id: Uuid,
        action: impl FnOnce(oneshot::Sender<Result<SignInFlow, &'static str>>) -> Action,
    ) -> Result<SignInFlow, &'static str> {
        let actions = self
            .flow
            .lock()
            .await
            .as_ref()
            .filter(|flow| flow.view.flow_id == id && flow.view.is_running())
            .map(|flow| flow.actions.clone())
            .ok_or(NOT_FOUND)?;
        let (reply, result) = oneshot::channel();
        actions.send(action(reply)).await.map_err(|_| NOT_FOUND)?;
        result.await.map_err(|_| NOT_FOUND)?
    }

    async fn no_active_flow(&self) -> Result<MutexGuard<'_, Option<RunningFlow>>, &'static str> {
        let flow = self.flow.lock().await;
        if flow.as_ref().is_some_and(|flow| flow.view.is_running()) {
            Err(IN_PROGRESS)
        } else {
            Ok(flow)
        }
    }

    pub(super) async fn account_mutation(&self) -> Result<ExclusiveFileLease, &'static str> {
        let _slot = self.no_active_flow().await?;
        self.acquire_lease().await
    }

    async fn acquire_lease(&self) -> Result<ExclusiveFileLease, &'static str> {
        let lease_path = self.root.join("sign-in.lock");
        tokio::task::spawn_blocking(move || ExclusiveFileLease::try_acquire(&lease_path))
            .await
            .map_err(|_| SECRET_STORE)?
            .map_err(|error| match error {
                ExclusiveFileLeaseError::InUse => IN_PROGRESS,
                _ => SECRET_STORE,
            })
    }

    async fn start(
        self: &Arc<Self>,
        config: &AcpClientConfig,
        _intent: Intent,
        hint: Option<&str>,
    ) -> Result<SignInFlow, &'static str> {
        let mut slot = self.no_active_flow().await?;
        let program = Self::locate(config).ok_or("antigravity.cli_missing")?;
        let lease = self.acquire_lease().await?;
        let registry = self.read_registry().await?;
        // Always stage every OAuth sign-in in a brand-new isolated home directory.
        // This guarantees adding a new account can never overwrite an existing
        // active account slot; if the completed login matches an already-saved
        // email, `run_flow` merges the refreshed token into that account cleanly.
        let id = Uuid::new_v4();
        let cleanup_home_on_abort = hint.is_none();
        let home = self.account_home(config, hint, id).await?;
        if let Err(error) = ensure_unshared_home(&registry, &home) {
            if cleanup_home_on_abort {
                let _ = tokio::fs::remove_dir_all(&home).await;
            }
            return Err(error);
        }
        if let Err(error) = super::ensure_empty_home(&home).await {
            if cleanup_home_on_abort {
                let _ = tokio::fs::remove_dir_all(&home).await;
            }
            return Err(error);
        }
        if let Err(error) = self.prepare_home(&home, super::LaunchMethod::Google).await {
            if cleanup_home_on_abort {
                let _ = tokio::fs::remove_dir_all(&home).await;
            }
            return Err(error);
        }
        let mut command = create_tokio_command(program);
        command
            .args(["acp", "--login", "--gemini-dir"])
            .arg(&home)
            .current_dir(&home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        apply_command_environment(&mut command, Some(&config.env));
        antigravity::isolate_environment(&mut command, Some(&config.env));
        use_isolated_home(&mut command, &home);
        command.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        let ssh_conn = config
            .env
            .get("SSH_CONNECTION")
            .cloned()
            .or_else(|| std::env::var("SSH_CONNECTION").ok())
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "127.0.0.1 0 127.0.0.1 0".into());
        command.env("SSH_CONNECTION", ssh_conn);
        let child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                if cleanup_home_on_abort {
                    let _ = tokio::fs::remove_dir_all(&home).await;
                }
                return Err("antigravity.cli_missing: could not start Antigravity CLI");
            }
        };
        let (actions, receiver) = mpsc::channel(2);
        let view = SignInFlow {
            flow_id: Uuid::new_v4(),
            phase: Phase::Starting,
            verification_url: None,
            error: None,
        };
        *slot = Some(RunningFlow {
            view: view.clone(),
            actions,
        });
        let service = self.clone();
        let running = view.clone();
        let config_clone = config.clone();
        tokio::spawn(async move {
            let account = SavedAccount {
                id,
                gemini_dir: home,
                credential: Credential::GoogleOauth,
                identity: GoogleIdentity::default(),
                last_verified_at: None,
            };
            service
                .run_flow(
                    running,
                    child,
                    receiver,
                    account,
                    lease,
                    config_clone,
                    cleanup_home_on_abort,
                )
                .await;
        });
        Ok(view)
    }

    async fn publish(&self, view: &SignInFlow) {
        if let Some(flow) = self
            .flow
            .lock()
            .await
            .as_mut()
            .filter(|flow| flow.view.flow_id == view.flow_id)
        {
            flow.view = view.clone();
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_flow(
        &self,
        mut view: SignInFlow,
        mut child: Child,
        mut actions: mpsc::Receiver<Action>,
        mut account: SavedAccount,
        lease: ExclusiveFileLease,
        config: AcpClientConfig,
        cleanup_home_on_abort: bool,
    ) {
        let deadline = Instant::now() + DEADLINE;
        let (links, mut urls) = mpsc::channel(4);
        let stdout = tokio::spawn(read_links(
            child.stdout.take().expect("piped stdout"),
            links.clone(),
        ));
        let stderr = tokio::spawn(read_links(
            child.stderr.take().expect("piped stderr"),
            links,
        ));
        let mut stdin = child.stdin.take();
        let mut cancel = None;
        let mut exited = false;
        let mut streams_closed = false;
        let result = loop {
            tokio::select! {
                biased;
                _ = time::sleep_until(deadline) => break Ok(Phase::Expired),
                url = urls.recv(), if !streams_closed => match url {
                    Some(url) => {
                        if let Err(error) = view.receive_link(url) { break Err(error); }
                        self.publish(&view).await;
                    }
                    None => streams_closed = true,
                },
                Some(action) = actions.recv() => match action {
                    Action::Complete(code, reply) => {
                        if view.phase != Phase::Waiting {
                            let _ = reply.send(Err(REJECTED));
                            continue;
                        }
                        let mut input = stdin.take().expect("piped stdin while waiting");
                        let write = async {
                            input.write_all(code.as_bytes()).await?;
                            input.write_all(b"\n").await?;
                            input.shutdown().await
                        };
                        match time::timeout_at(deadline, write).await {
                            Ok(Ok(())) => {},
                            Ok(Err(_)) => { let _ = reply.send(Err(REJECTED)); break Err(REJECTED); }
                            Err(_) => { let _ = reply.send(Err("antigravity.expired")); break Ok(Phase::Expired); }
                        }
                        view.phase = Phase::Verifying;
                        self.publish(&view).await;
                        let _ = reply.send(Ok(view.clone()));
                    }
                    Action::Cancel(reply) => { cancel = Some(reply); break Ok(Phase::Cancelled); }
                },
                outcome = child.wait(), if !exited => {
                    exited = true;
                    if view.phase != Phase::Verifying || !outcome.is_ok_and(|status| status.success()) { break Err(REJECTED); }
                }
            }
            // Drain both streams even if wait() returned first: a second URL
            // emitted just before exit must still fail verification.
            if exited && streams_closed {
                break if file_token(&account.gemini_dir).await == Presence::Present {
                    Ok(Phase::SignedIn)
                } else {
                    Err(REJECTED)
                };
            }
        };
        stdout.abort();
        stderr.abort();
        if !exited {
            drop(stdin);
            let _ = child.kill().await;
        }
        let staged_home = account.gemini_dir.clone();
        let mut cleanup_staged_home = false;
        let result = if matches!(result, Ok(Phase::SignedIn)) {
            account.identity = file_identity(&account.gemini_dir).await;
            account.last_verified_at = Some(Utc::now());
            let duplicate_target = self
                .find_duplicate_google_account(&config, account.identity.email.as_deref())
                .await;
            if let Some((existing_id, existing_home)) = duplicate_target {
                let src_token = staged_home.join(APP_DATA).join(TOKEN_FILE);
                let dst_token = existing_home.join(APP_DATA).join(TOKEN_FILE);
                let copy_result = copy_token_atomically(&src_token, &dst_token).await;
                if copy_result.is_ok() {
                    let merged_identity = account.identity.clone();
                    let verified_at = account.last_verified_at;
                    let update_res = self
                        .update_registry(|registry| {
                            let existing = registry
                                .accounts
                                .iter_mut()
                                .find(|item| item.id == existing_id)
                                .ok_or(super::NOT_FOUND)?;
                            existing.identity = merged_identity;
                            existing.last_verified_at = verified_at;
                            registry.active_account_id = Some(existing_id.to_string());
                            Ok(())
                        })
                        .await
                        .map(|()| Phase::SignedIn);
                    if update_res.is_ok() {
                        self.invalidate_account_usage_cache(&existing_id.to_string())
                            .await;
                        cleanup_staged_home = cleanup_home_on_abort;
                    }
                    update_res
                } else {
                    Err(SECRET_STORE)
                }
            } else {
                let new_id = account.id;
                let update_res = self
                    .update_registry(|registry| {
                        ensure_unshared_home(registry, &account.gemini_dir)?;
                        registry.accounts.push(account);
                        registry.active_account_id = Some(new_id.to_string());
                        Ok(())
                    })
                    .await
                    .map(|()| Phase::SignedIn);
                if update_res.is_ok() {
                    self.invalidate_account_usage_cache(&new_id.to_string())
                        .await;
                } else {
                    cleanup_staged_home = cleanup_home_on_abort;
                }
                update_res
            }
        } else {
            cleanup_staged_home = cleanup_home_on_abort;
            result
        };
        if cleanup_staged_home {
            let _ = tokio::fs::remove_dir_all(&staged_home).await;
        }
        view.phase = result.unwrap_or(Phase::Failed);
        view.error = result
            .err()
            .or_else(|| (view.phase == Phase::Expired).then_some("antigravity.expired"));
        view.verification_url = None;
        drop(lease);
        self.publish(&view).await;
        if let Some(reply) = cancel {
            let _ = reply.send(Ok(view));
        }
    }
    async fn find_duplicate_google_account(
        &self,
        config: &AcpClientConfig,
        email: Option<&str>,
    ) -> Option<(Uuid, std::path::PathBuf)> {
        let target_email = email?.trim();
        if target_email.is_empty() {
            return None;
        }
        let registry = self.read_registry().await.ok()?;
        for item in &registry.accounts {
            if !matches!(item.credential, Credential::GoogleOauth) {
                continue;
            }
            let item_email = match item.identity.email.as_deref() {
                Some(known) if !known.trim().is_empty() => Some(known.to_owned()),
                _ => file_identity(&item.gemini_dir).await.email,
            };
            if item_email
                .as_deref()
                .is_some_and(|known| known.eq_ignore_ascii_case(target_email))
            {
                if let Ok(home) = self.verify_home(config, &item.gemini_dir).await {
                    return Some((item.id, home));
                }
            }
        }
        None
    }
}

async fn copy_token_atomically(src: &Path, dst: &Path) -> Result<(), std::io::Error> {
    if let Some(parent) = dst.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let tmp = dst.with_extension(format!("tmp-{}", Uuid::new_v4()));
    tokio::fs::copy(src, &tmp).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).await;
    }
    if let Err(err) = tokio::fs::rename(&tmp, dst).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(err);
    }
    Ok(())
}

pub(super) fn use_isolated_home(command: &mut Command, home: &Path) {
    let scope = home
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.trim().is_empty())
        .map(|name| format!("flint-{name}"))
        .unwrap_or_else(|| "flint-isolated".to_string());
    command
        .env("GEMINI_HOME", home)
        .env(FORCE_FILE_STORE, "1")
        .env("ANTIGRAVITY_CREDENTIAL_SCOPE", scope)
        .env_remove("AGY_ACCOUNT");
    command.args(["--app-data-dir", APP_DATA]);
}

async fn read_links(output: impl AsyncRead + Unpin, sender: mpsc::Sender<String>) {
    let mut output = BufReader::new(output);
    let mut line = Vec::new();
    let mut too_long = false;
    loop {
        let Ok(bytes) = output.fill_buf().await else {
            break;
        };
        if bytes.is_empty() {
            break;
        }
        let newline = bytes.iter().position(|byte| *byte == b'\n');
        let end = newline.unwrap_or(bytes.len());
        if end > MAX_LINE.saturating_sub(line.len()) {
            too_long = true;
        }
        if !too_long {
            line.extend_from_slice(&bytes[..end]);
        }
        output.consume(end + usize::from(newline.is_some()));
        if newline.is_some() {
            if !too_long && send_link(&line, &sender).await.is_err() {
                return;
            }
            line.clear();
            too_long = false;
        }
    }
    if !too_long {
        let _ = send_link(&line, &sender).await;
    }
}

async fn send_link(
    line: &[u8],
    sender: &mpsc::Sender<String>,
) -> Result<(), mpsc::error::SendError<String>> {
    if let Some(link) = std::str::from_utf8(line).ok().and_then(validate_link) {
        sender.send(link.to_owned()).await?;
    }
    Ok(())
}

fn exact_https(url: &Url, host: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn unique_param(url: &Url, name: &str, valid: impl FnOnce(&str) -> bool) -> bool {
    let mut matches = url.query_pairs().filter(|(key, _)| key == name);
    matches.next().is_some_and(|(_, value)| valid(&value)) && matches.next().is_none()
}

pub(super) fn validate_link(line: &str) -> Option<&str> {
    let link = line.trim_matches([' ', '\t', '\r']);
    if link.len() > MAX_LINE
        || !link.starts_with("https://accounts.google.com/")
        || link
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return None;
    }
    let url = Url::parse(link).ok()?;
    (exact_https(&url, "accounts.google.com")
        && matches!(url.path(), "/o/oauth2/auth" | "/o/oauth2/v2/auth")
        && unique_param(&url, "response_type", |value| value == "code")
        && unique_param(&url, "redirect_uri", |value| value == CALLBACK)
        && unique_param(&url, "state", |value| token(value) && value.len() <= 512))
    .then_some(link)
}

fn token(value: &str) -> bool {
    !value.is_empty()
        && !value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
}

pub(super) fn validate_answer(input: &str) -> Option<&str> {
    if input.len() > MAX_LINE || input.chars().any(char::is_control) {
        return None;
    }
    let answer = input.trim();
    if !token(answer) {
        return None;
    }
    match Url::parse(answer) {
        Ok(url) => (answer.starts_with("https://antigravity.google/oauth-callback?")
            && !answer.contains('\\')
            && exact_https(&url, "antigravity.google")
            && url.path() == "/oauth-callback"
            && unique_param(&url, "code", token))
        .then_some(answer),
        Err(_) => answer
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~/+=".contains(&byte))
            .then_some(answer),
    }
}

#[cfg(test)]
mod tests;
