//! Electron host adapter for the one-shot Memory 2.0 operations. No process
//! globals or UI state: the catalog, model config, paths and bus are the same
//! instances as those used by the live RPC handlers.
use std::collections::{btree_map::Entry, BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use flint_kernel::providers::{Provider, ResponseStatus, SendContext, StreamEvent};
use flint_kernel::KernelConfig;
use flint_memory2::maintenance::{self, DigestModel, MaintenanceWorkspace};
use flint_memory2::{MemoryError, MemoryResult, MemoryScope};
use serde_json::json;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::config::{ConfigStore, FlintStorageRoots};
use crate::kernel::DaemonModelCatalog;
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};

const SWEEP_INTERVAL: Duration = Duration::from_secs(75);
const CLEANUP_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const BACKFILL_ENTRIES_PER_TICK: usize = 64;
const UPDATED: &str = "flint-memory2://updated";

struct ConfiguredDigestModel {
    catalog: DaemonModelCatalog,
    stop: CancellationToken,
}

#[async_trait]
impl DigestModel for ConfiguredDigestModel {
    async fn complete(&self, system: &str, transcript: &str) -> MemoryResult<String> {
        let model = self
            .catalog
            .maintenance_model()
            .await
            .ok_or_else(|| MemoryError::Unavailable("no configured digest model".into()))?;
        let mut cfg = KernelConfig::default();
        model.apply_to(&mut cfg);
        cfg.max_output_tokens = Some(cfg.max_output_tokens.unwrap_or(1024).min(1024));
        cfg.parallel_tool_calls = false;
        cfg.stream = true;
        let provider = Provider::new(cfg.provider);
        let items = [provider.user_message(&[json!({"type":"input_text","text":transcript})])];
        let mut text = String::new();
        let tag = format!("memory-digest-{}", uuid::Uuid::new_v4());
        let response = {
            let mut ctx = SendContext {
                cfg: &cfg,
                prompt: system,
                items: &items,
                tools: &[],
                session_id: &tag,
                api_key: cfg.api_key.as_deref(),
                request_ends: &mut Vec::new(),
                no_stream_options: &mut false,
                unsupported_reasoning_fields: &mut HashSet::new(),
                cancel: self.stop.clone(),
                before_send: &mut |_| {},
                on_stream: &mut |event| {
                    if let StreamEvent::TextDelta(delta) = event {
                        text.push_str(&delta);
                    }
                },
            };
            tokio::select! {
                biased;
                _ = self.stop.cancelled() => return Err(MemoryError::Unavailable("daemon stopping".into())),
                // Provider errors may include raw response bodies; never log a transcript.
                result = provider.send(&mut ctx) => result.map_err(|_| MemoryError::Unavailable("digest provider failed".into()))?,
            }
        };
        if response.status != ResponseStatus::Completed || response.refusal.is_some() {
            return Err(MemoryError::Unavailable(
                "incomplete digest response".into(),
            ));
        }
        if text.trim().is_empty() {
            text = provider.digest(&response, false).2;
        }
        Ok(text)
    }
}

async fn workspace_views(
    roots: &FlintStorageRoots,
    catalog: &WorkspaceStore,
) -> MemoryResult<Vec<MaintenanceWorkspace>> {
    let registered = catalog
        .local_memory_workspaces()
        .await
        .map_err(MemoryError::Unavailable)?;
    // Keep the registered path's historical buckets AND the session owner's
    // buckets: older opens of a non-main worktree may have written to either.
    let mut main_repos = Vec::new();
    for ws in registered.iter().filter(|ws| ws.worktree.is_some()) {
        if let Some(owner) = catalog.resolve_project_storage_info(&ws.id).await {
            if ws.root_path != owner.root_path {
                main_repos.push(owner);
            }
        }
    }
    let roots = roots.clone();
    tokio::task::spawn_blocking(move || {
        let mut views = BTreeMap::new();
        for owner in registered.into_iter().chain(main_repos) {
            let path = Path::new(&owner.root_path);
            if owner.has_remote_identity() || !path.is_absolute() {
                continue;
            }
            let primary = roots.local_workspace_sessions_dir(path);
            let legacy = roots.legacy_local_workspace_sessions_dir(path);
            if !path.is_dir() {
                // Offline registration still owns its history. In particular a
                // colliding legacy bucket must not pass to the remaining project.
                views.insert(primary, None);
                views.insert(legacy, None);
                continue;
            }
            let assistant = owner.workspace_kind == "assistant";
            let view = flint_memory2::MemoryEngine::resolve_workspace_roots(
                &roots,
                Some(path),
                assistant,
                None,
                assistant.then_some(path),
                None,
            )?;
            let scope = if assistant {
                MemoryScope::Assistant
            } else {
                MemoryScope::Project
            };
            for bucket in [primary.clone(), legacy] {
                match views.entry(bucket.clone()) {
                    Entry::Vacant(slot) => {
                        slot.insert(Some((
                            primary.clone(),
                            MaintenanceWorkspace {
                                sessions_dir: bucket,
                                roots: view.clone(),
                                default_scope: scope,
                            },
                        )));
                    }
                    Entry::Occupied(mut slot) => {
                        // Legacy slugs collapse punctuation and case. Never
                        // distill a shared legacy bucket into a random owner's scope.
                        if slot
                            .get()
                            .as_ref()
                            .is_some_and(|(key, ws)| key != &primary || ws.default_scope != scope)
                        {
                            if bucket.is_dir() {
                                log::warn!(
                                    "Skipping ambiguous memory session bucket {}",
                                    bucket.display()
                                );
                            }
                            slot.insert(None);
                        }
                    }
                }
            }
        }
        Ok(views.into_values().flatten().map(|(_, ws)| ws).collect())
    })
    .await
    .map_err(|e| MemoryError::Other(format!("read maintenance workspace views: {e}")))?
}

async fn sweep(
    roots: &FlintStorageRoots,
    catalog: &WorkspaceStore,
    model: &dyn DigestModel,
    events: &DaemonEventBus,
    now: SystemTime,
    cleanup_due: bool,
    stop: &CancellationToken,
) -> MemoryResult<()> {
    let views = workspace_views(roots, catalog).await?;
    let global = roots.global_memory_roots();
    let now_ms = now
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    match maintenance::run_digest_sweep(&global, &views, model, now_ms).await {
        Ok(report) => {
            if report.written > 0 {
                events.emit(
                    UPDATED,
                    json!({"operation":"auto-digest","written":report.written}),
                );
            }
            for (session, stage) in report.failures {
                log::warn!("Memory digest failed for session {session} at {stage}; will retry");
            }
        }
        Err(e) => log::warn!("Memory digest sweep failed: {e}"),
    }
    if stop.is_cancelled() {
        return Ok(());
    }
    // Index and backfill missing embeddings newest-first on every tick,
    // decoupled from the six-hour Git consolidation cycle so newly digested
    // memories become semantically searchable within seconds and historical
    // gaps drain steadily even if a scope's Git snapshot is unhealthy.
    match maintenance::run_embedding_backfill(&global, &views, BACKFILL_ENTRIES_PER_TICK).await {
        Ok(embedded) if embedded > 0 => events.emit(
            UPDATED,
            json!({"operation":"embedding-backfill","embedded":embedded}),
        ),
        Ok(_) => {}
        Err(e) => log::warn!("Memory embedding backfill failed: {e}"),
    }
    if stop.is_cancelled() {
        return Ok(());
    }
    // The six-hour consolidation clock is persisted by Memory 2.0. Check it
    // each tick so a restart neither resets nor postpones an already due run.
    match maintenance::run_consolidation_if_due(&global, &views, now_ms).await {
        Ok(changed) if changed > 0 => events.emit(
            UPDATED,
            json!({"operation":"consolidate","changed":changed}),
        ),
        Ok(_) => {}
        Err(e) => log::warn!("Memory consolidation failed: {e}"),
    }
    if cleanup_due {
        let removed = tokio::task::spawn_blocking(move || {
            maintenance::cleanup_empty_session_dirs(&global, now)
        })
        .await
        .map_err(|e| MemoryError::Other(format!("memory cleanup task: {e}")))??;
        if removed > 0 {
            events.emit(UPDATED, json!({"operation":"cleanup","removed":removed}));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

pub(super) fn register(
    router: &mut DaemonRouter,
    roots: FlintStorageRoots,
    config: Arc<ConfigStore>,
    catalog: Arc<WorkspaceStore>,
) {
    let stop = CancellationToken::new();
    let model = Arc::new(ConfiguredDigestModel {
        catalog: DaemonModelCatalog::new(config),
        stop: stop.clone(),
    });
    let tasks = Arc::new(Mutex::new(JoinSet::new()));
    let running = Arc::clone(&tasks);
    let stop_run = stop.clone();
    router.on_startup(move |events| {
        let mut tasks = running.lock().unwrap_or_else(|p| p.into_inner());
        if !tasks.is_empty() || stop_run.is_cancelled() {
            return;
        }
        let (roots, catalog, model, stop) = (
            roots.clone(),
            catalog.clone(),
            model.clone(),
            stop_run.clone(),
        );
        tasks.spawn(async move {
            let mut interval = tokio::time::interval(SWEEP_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut next_cleanup = tokio::time::Instant::now();
            loop {
                tokio::select! {
                    biased;
                    _ = stop.cancelled() => break,
                    _ = interval.tick() => {}
                }
                let due = tokio::time::Instant::now() >= next_cleanup;
                match sweep(
                    &roots,
                    &catalog,
                    model.as_ref(),
                    &events,
                    SystemTime::now(),
                    due,
                    &stop,
                )
                .await
                {
                    Ok(()) if due => next_cleanup = tokio::time::Instant::now() + CLEANUP_INTERVAL,
                    Ok(()) => {}
                    Err(e) => log::warn!("Memory maintenance failed: {e}"),
                }
            }
        });
    });
    router.on_shutdown(move |_| {
        stop.cancel();
        let mut tasks = std::mem::take(&mut *tasks.lock().unwrap_or_else(|p| p.into_inner()));
        async move {
            // Do not detach a blocking Markdown write or checkpoint on EOF.
            while let Some(result) = tasks.join_next().await {
                if let Err(e) = result {
                    log::warn!("Memory maintenance task exited: {e}");
                }
            }
        }
    });
}
