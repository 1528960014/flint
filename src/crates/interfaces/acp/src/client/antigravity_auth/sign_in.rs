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
use super::presence::{file_identity, file_token, Presence, APP_DATA, FORCE_FILE_STORE};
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
        intent: Intent,
        hint: Option<&str>,
    ) -> Result<SignInFlow, &'static str> {
        let mut slot = self.no_active_flow().await?;
        let program = Self::locate(config).ok_or("antigravity.cli_missing")?;
        let lease = self.acquire_lease().await?;
        let registry = self.read_registry().await?;
        let active_google = registry
            .account_id()
            .and_then(|id| registry.find(id))
            .filter(|account| matches!(account.credential, Credential::GoogleOauth));
        let existing = match intent {
            Intent::SignIn => active_google,
            Intent::AddAccount => None,
        };
        let id = existing
            .filter(|_| hint.is_none())
            .map(|account| account.id)
            .unwrap_or_else(Uuid::new_v4);
        let home = if let (Some(account), None) = (existing, hint) {
            self.verify_home(config, &account.gemini_dir).await?
        } else {
            let home = self.account_home(config, hint, id).await?;
            ensure_unshared_home(&registry, &home)?;
            super::ensure_empty_home(&home).await?;
            home
        };
        self.prepare_home(&home, super::LaunchMethod::Google)
            .await?;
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
        let child = command
            .spawn()
            .map_err(|_| "antigravity.cli_missing: could not start Antigravity CLI")?;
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
        tokio::spawn(async move {
            let account = SavedAccount {
                id,
                gemini_dir: home,
                credential: Credential::GoogleOauth,
                identity: GoogleIdentity::default(),
                last_verified_at: None,
            };
            service
                .run_flow(running, child, receiver, account, lease)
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

    async fn run_flow(
        &self,
        mut view: SignInFlow,
        mut child: Child,
        mut actions: mpsc::Receiver<Action>,
        mut account: SavedAccount,
        lease: ExclusiveFileLease,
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
        let result = if matches!(result, Ok(Phase::SignedIn)) {
            account.identity = file_identity(&account.gemini_dir).await;
            account.last_verified_at = Some(Utc::now());
            self.update_registry(|registry| {
                let id = account.id;
                if let Some(existing) = registry.accounts.iter_mut().find(|item| item.id == id) {
                    if existing.gemini_dir != account.gemini_dir
                        || !matches!(existing.credential, Credential::GoogleOauth)
                    {
                        return Err(super::SWITCH_UNVERIFIED);
                    }
                    *existing = account;
                } else {
                    ensure_unshared_home(registry, &account.gemini_dir)?;
                    registry.accounts.push(account);
                }
                registry.active_account_id = Some(id.to_string());
                Ok(())
            })
            .await
            .map(|()| Phase::SignedIn)
        } else {
            result
        };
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
}

pub(super) fn use_isolated_home(command: &mut Command, home: &Path) {
    command.env("GEMINI_HOME", home).env(FORCE_FILE_STORE, "1");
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
