//! Subagent concurrency permits and adjustable timeout deadlines.

use super::ConversationCoordinator;
use crate::service::config::global::GlobalConfigManager;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, info, warn};
use std::sync::Arc;
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const DEFAULT_SUBAGENT_MAX_CONCURRENCY: usize = 5;

const DEFAULT_SWARM_MAX_CONCURRENCY: usize = 16;

const MAX_SUBAGENT_MAX_CONCURRENCY: usize = 64;

#[derive(Clone)]
pub(super) struct SubagentConcurrencyLimiter {
    pub(super) semaphore: Arc<Semaphore>,
    pub(super) max_concurrency: usize,
}

pub(super) struct SubagentConcurrencyPermitGuard {
    permits: Vec<(OwnedSemaphorePermit, SubagentConcurrencyLimiter)>,
    agent_type: String,
}

impl SubagentConcurrencyPermitGuard {
    pub(super) fn new(
        permits: Vec<(OwnedSemaphorePermit, SubagentConcurrencyLimiter)>,
        agent_type: String,
    ) -> Self {
        Self {
            permits,
            agent_type,
        }
    }
}

impl Drop for SubagentConcurrencyPermitGuard {
    fn drop(&mut self) {
        for (permit, limiter) in std::mem::take(&mut self.permits) {
            drop(permit);

            let active_subagents = limiter
                .max_concurrency
                .saturating_sub(limiter.semaphore.available_permits());
            debug!(
                "Released subagent concurrency permit: agent_type={}, active_subagents={}, max_concurrency={}",
                self.agent_type, active_subagents, limiter.max_concurrency
            );
        }
    }
}

pub(super) fn normalize_subagent_max_concurrency(raw: usize) -> usize {
    raw.clamp(1, MAX_SUBAGENT_MAX_CONCURRENCY)
}

/// Actions for dynamically adjusting a subagent's timeout.
#[derive(Debug, Clone)]
pub enum SubagentTimeoutAction {
    /// Disable timeout (run without limit).
    Disable,
    /// Restore timeout using the remaining time captured at disable.
    Restore,
    /// Extend timeout by specified seconds from now.
    Extend { seconds: u64 },
}

/// Shared handle for dynamically adjusting a subagent's timeout deadline.
pub(crate) struct SubagentTimeoutHandle {
    /// watch sender: None = no timeout, Some(instant) = deadline.
    pub(super) deadline_tx: watch::Sender<Option<Instant>>,
    /// Session ID this handle belongs to.
    #[allow(dead_code)]
    pub(super) session_id: String,
    /// Original timeout in seconds (for restore calculations).
    pub(super) original_timeout_seconds: Option<u64>,
    /// Remaining seconds at the moment timeout was disabled.
    pub(super) remaining_at_pause: std::sync::Mutex<Option<u64>>,
}

impl SubagentTimeoutHandle {
    fn disable_timeout(&self) {
        let remaining = match *self.deadline_tx.borrow() {
            Some(deadline) => {
                let now = Instant::now();
                if deadline > now {
                    deadline.duration_since(now).as_secs()
                } else {
                    0
                }
            }
            None => self.original_timeout_seconds.unwrap_or(0),
        };
        let _ = self.remaining_at_pause.lock().map(|mut guard| {
            *guard = Some(remaining);
        });
        let _ = self.deadline_tx.send(None);
    }

    fn restore_timeout(&self) {
        let remaining = self
            .remaining_at_pause
            .lock()
            .ok()
            .and_then(|guard| *guard)
            .unwrap_or_else(|| self.original_timeout_seconds.unwrap_or(0));
        let new_deadline = Instant::now() + Duration::from_secs(remaining);
        let _ = self.deadline_tx.send(Some(new_deadline));
        let _ = self.remaining_at_pause.lock().map(|mut guard| {
            *guard = None;
        });
    }

    fn extend_timeout(&self, seconds: u64) {
        let new_deadline = Instant::now() + Duration::from_secs(seconds);
        let _ = self.deadline_tx.send(Some(new_deadline));
        let _ = self.remaining_at_pause.lock().map(|mut guard| {
            *guard = None;
        });
    }

    pub(super) fn apply_action(&self, action: SubagentTimeoutAction) {
        match action {
            SubagentTimeoutAction::Disable => self.disable_timeout(),
            SubagentTimeoutAction::Restore => self.restore_timeout(),
            SubagentTimeoutAction::Extend { seconds } => self.extend_timeout(seconds),
        }
    }
}

impl ConversationCoordinator {
    /// Dynamically adjust a running subagent's timeout.
    pub async fn set_subagent_timeout(
        &self,
        session_id: &str,
        action: SubagentTimeoutAction,
    ) -> OpenBitFunResult<()> {
        if let SubagentTimeoutAction::Extend { seconds } = &action {
            crate::service::config::types::validate_tool_execution_timeout_seconds(*seconds)
                .map_err(OpenBitFunError::validation)?;
        }
        let registry = self.subagent_timeout_registry.read().await;
        let handle = registry.get(session_id).cloned().ok_or_else(|| {
            OpenBitFunError::tool(format!(
                "No active subagent timeout handle for session {}",
                session_id
            ))
        })?;
        drop(registry);
        handle.apply_action(action.clone());
        info!(
            "Subagent timeout adjusted: session_id={}, action={:?}",
            session_id,
            std::mem::discriminant(&action)
        );
        Ok(())
    }

    pub(super) async fn get_subagent_concurrency_limiter(&self) -> SubagentConcurrencyLimiter {
        let configured = match GlobalConfigManager::get_service().await {
            Ok(config_service) => match config_service
                .get_config::<usize>(Some("ai.subagent_max_concurrency"))
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    warn!(
                        "Failed to read ai.subagent_max_concurrency, using default {}: {}",
                        DEFAULT_SUBAGENT_MAX_CONCURRENCY, error
                    );
                    DEFAULT_SUBAGENT_MAX_CONCURRENCY
                }
            },
            Err(error) => {
                warn!(
                    "Config service unavailable while reading ai.subagent_max_concurrency, using default {}: {}",
                    DEFAULT_SUBAGENT_MAX_CONCURRENCY, error
                );
                DEFAULT_SUBAGENT_MAX_CONCURRENCY
            }
        };

        let normalized = normalize_subagent_max_concurrency(configured);
        if normalized != configured {
            warn!(
                "Normalized ai.subagent_max_concurrency from {} to {}",
                configured, normalized
            );
        }

        {
            let limiter_guard = self.subagent_concurrency_limiter.read().await;
            if let Some(limiter) = limiter_guard.as_ref() {
                if limiter.max_concurrency == normalized {
                    return limiter.clone();
                }
            }
        }

        let mut limiter_guard = self.subagent_concurrency_limiter.write().await;
        if let Some(limiter) = limiter_guard.as_ref() {
            if limiter.max_concurrency == normalized {
                return limiter.clone();
            }
        }

        let limiter = SubagentConcurrencyLimiter {
            semaphore: Arc::new(Semaphore::new(normalized)),
            max_concurrency: normalized,
        };
        *limiter_guard = Some(limiter.clone());
        limiter
    }

    async fn get_swarm_concurrency_limiter(&self) -> SubagentConcurrencyLimiter {
        let configured = match GlobalConfigManager::get_service().await {
            Ok(config_service) => match config_service
                .get_config::<usize>(Some("ai.swarm_max_concurrency"))
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    warn!(
                        "Failed to read ai.swarm_max_concurrency, using default {}: {}",
                        DEFAULT_SWARM_MAX_CONCURRENCY, error
                    );
                    DEFAULT_SWARM_MAX_CONCURRENCY
                }
            },
            Err(error) => {
                warn!(
                    "Config service unavailable while reading ai.swarm_max_concurrency, using default {}: {}",
                    DEFAULT_SWARM_MAX_CONCURRENCY, error
                );
                DEFAULT_SWARM_MAX_CONCURRENCY
            }
        };
        let normalized = normalize_subagent_max_concurrency(configured);
        {
            let guard = self.swarm_concurrency_limiter.read().await;
            if let Some(limiter) = guard.as_ref() {
                if limiter.max_concurrency == normalized {
                    return limiter.clone();
                }
            }
        }
        let mut guard = self.swarm_concurrency_limiter.write().await;
        if let Some(limiter) = guard.as_ref() {
            if limiter.max_concurrency == normalized {
                return limiter.clone();
            }
        }
        let limiter = SubagentConcurrencyLimiter {
            semaphore: Arc::new(Semaphore::new(normalized)),
            max_concurrency: normalized,
        };
        *guard = Some(limiter.clone());
        limiter
    }

    async fn acquire_permit_from_limiter(
        &self,
        limiter: &SubagentConcurrencyLimiter,
        agent_type: &str,
        cancel_token: Option<&CancellationToken>,
        deadline: Option<Instant>,
        label: &str,
    ) -> OpenBitFunResult<OwnedSemaphorePermit> {
        let semaphore = limiter.semaphore.clone();
        let permit = match (cancel_token, deadline) {
            (Some(token), Some(deadline)) => {
                tokio::select! {
                    result = semaphore.acquire_owned() => result
                        .map_err(|error| OpenBitFunError::Semaphore(error.to_string()))?,
                    _ = token.cancelled() => {
                        return Err(OpenBitFunError::Cancelled(
                            "Subagent task was cancelled while waiting for a concurrency slot".to_string(),
                        ));
                    }
                    _ = tokio::time::sleep_until(deadline) => {
                        return Err(OpenBitFunError::Timeout(format!(
                            "Timed out while waiting for a {} concurrency slot for subagent '{}'",
                            label, agent_type
                        )));
                    }
                }
            }
            (Some(token), None) => {
                tokio::select! {
                    result = semaphore.acquire_owned() => result
                        .map_err(|error| OpenBitFunError::Semaphore(error.to_string()))?,
                    _ = token.cancelled() => {
                        return Err(OpenBitFunError::Cancelled(
                            "Subagent task was cancelled while waiting for a concurrency slot".to_string(),
                        ));
                    }
                }
            }
            (None, Some(deadline)) => {
                tokio::select! {
                    result = semaphore.acquire_owned() => result
                        .map_err(|error| OpenBitFunError::Semaphore(error.to_string()))?,
                    _ = tokio::time::sleep_until(deadline) => {
                        return Err(OpenBitFunError::Timeout(format!(
                            "Timed out while waiting for a {} concurrency slot for subagent '{}'",
                            label, agent_type
                        )));
                    }
                }
            }
            (None, None) => semaphore
                .acquire_owned()
                .await
                .map_err(|error| OpenBitFunError::Semaphore(error.to_string()))?,
        };

        let active_subagents = limiter
            .max_concurrency
            .saturating_sub(limiter.semaphore.available_permits());
        debug!(
            "Acquired subagent {} concurrency permit: agent_type={}, active_subagents={}, max_concurrency={}",
            label, agent_type, active_subagents, limiter.max_concurrency
        );

        Ok(permit)
    }

    pub(super) async fn acquire_subagent_concurrency_permit(
        &self,
        agent_type: &str,
        cancel_token: Option<&CancellationToken>,
        deadline: Option<Instant>,
    ) -> OpenBitFunResult<(
        Vec<(OwnedSemaphorePermit, SubagentConcurrencyLimiter)>,
        u128,
    )> {
        let started_waiting = Instant::now();

        if agent_type == "SwarmPlanner" {
            return Ok((Vec::new(), 0));
        }
        if matches!(agent_type, "SwarmWorker" | "SwarmReviewer") {
            let limiter = self.get_swarm_concurrency_limiter().await;
            let permit = self
                .acquire_permit_from_limiter(&limiter, agent_type, cancel_token, deadline, "swarm")
                .await?;
            return Ok((
                vec![(permit, limiter)],
                started_waiting.elapsed().as_millis(),
            ));
        }

        let global_limiter = self.get_subagent_concurrency_limiter().await;
        let global_permit = self
            .acquire_permit_from_limiter(
                &global_limiter,
                agent_type,
                cancel_token,
                deadline,
                "global",
            )
            .await?;

        let wait_ms = started_waiting.elapsed().as_millis();
        debug!(
            "Acquired subagent concurrency permit: agent_type={}, wait_ms={}, max_concurrency={}",
            agent_type, wait_ms, global_limiter.max_concurrency
        );

        Ok((vec![(global_permit, global_limiter)], wait_ms))
    }
}
