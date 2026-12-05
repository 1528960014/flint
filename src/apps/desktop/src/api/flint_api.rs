//! Tauri projection of Flint's local item and orchestration services.

mod attachments;
pub(crate) mod jobs;
pub(crate) mod mcp;
pub(crate) mod turns;
pub(crate) mod workers;

use std::path::{Component, Path, PathBuf};

use openbitfun_agent_runtime::sdk::AgentRuntime;
use openbitfun_core::flint_items::{
    item_mail_text, AddItemLink, CloseItem, CreateItem, FlintItem, ItemEvent, ItemEventsPage,
    ItemKey, ItemStatus, ItemStore, UpdateItem, ITEM_UPDATED,
};
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Listener, Manager};

use openbitfun_core::agentic::image_analysis::ImageContextData;

use crate::runtime::DesktopRuntimeContext;

/// Canonical local workspace root used as the isolation key for MCP tokens,
/// item queries, and worker operations. Remote or relative paths are not
/// local workspaces and must never be canonicalized into one.
pub(crate) fn canonical_workspace_root(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    if path
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return None;
    }
    dunce::canonicalize(path).ok()
}

async fn db<T: Send + 'static>(
    operation: impl FnOnce(ItemStore) -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || operation(ItemStore::product()?))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItems {
    workspace_path: Option<String>,
    #[serde(default = "include_closed")]
    all: bool,
}

fn include_closed() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemTarget {
    item_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEventsRequest {
    item_id: String,
    after: Option<i64>,
    before: Option<String>,
    #[serde(default)]
    newest: bool,
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemPatch {
    item_id: String,
    #[serde(flatten)]
    patch: UpdateItem,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemComment {
    item_id: String,
    body: String,
    author: Option<String>,
    question_id: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    images: Vec<ImageContextData>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemLink {
    item_id: String,
    link: AddItemLink,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemClose {
    item_id: String,
    outcome: ItemStatus,
    note: Option<String>,
    expected_version: Option<i64>,
}

async fn item_read(id: String) -> Result<Option<FlintItem>, String> {
    db(move |store| store.get_item(&ItemKey::Id(id))).await
}

#[tauri::command]
pub async fn flint_item_list(request: ListItems) -> Result<Vec<FlintItem>, String> {
    db(move |store| {
        let mut items = store.list(request.all)?;
        if let Some(path) = request.workspace_path.as_deref() {
            items.retain(|item| {
                item.workspace_path
                    .as_deref()
                    .is_none_or(|root| root == path)
            });
        }
        Ok(items)
    })
    .await
}

#[tauri::command]
pub async fn flint_item_get(request: ItemTarget) -> Result<Option<FlintItem>, String> {
    item_read(request.item_id).await
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum ItemEventsResponse {
    Forward(ItemEventsPage),
    Earlier(EarlierItemEventsPage),
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierItemEventsPage {
    events: Vec<ItemEvent>,
    next_cursor: Option<String>,
}

#[tauri::command]
pub async fn flint_item_events(request: ItemEventsRequest) -> Result<ItemEventsResponse, String> {
    db(move |store| {
        let key = ItemKey::Id(request.item_id);
        if request.newest || request.before.is_some() {
            anyhow::ensure!(
                request.after.is_none(),
                "Cannot combine forward and backward paging"
            );
            let before = request.before.as_deref().map(str::parse).transpose()?;
            let page = store.newest_events_page(&key, before, request.limit)?;
            return Ok(ItemEventsResponse::Earlier(EarlierItemEventsPage {
                events: page.events,
                next_cursor: page.next_cursor.map(|seq| seq.to_string()),
            }));
        }
        Ok(ItemEventsResponse::Forward(store.events_page(
            &key,
            request.after,
            request.limit,
        )?))
    })
    .await
}

#[tauri::command]
pub async fn flint_item_create(request: CreateItem) -> Result<FlintItem, String> {
    db(move |store| Ok(store.create(request, "owner")?.item)).await
}

#[tauri::command]
pub async fn flint_item_update(request: ItemPatch) -> Result<FlintItem, String> {
    db(move |store| {
        Ok(store
            .update(&ItemKey::Id(request.item_id), request.patch, "owner")?
            .item)
    })
    .await
}

#[tauri::command]
pub async fn flint_item_comment(request: ItemComment) -> Result<ItemEvent, String> {
    db(move |store| {
        let user_data_dir = store
            .path()
            .parent()
            .ok_or_else(|| anyhow::anyhow!("Item data directory is unavailable"))?;
        post_comment(&store, user_data_dir, request)
    })
    .await
}

fn post_comment(
    store: &ItemStore,
    user_data_dir: &std::path::Path,
    request: ItemComment,
) -> anyhow::Result<ItemEvent> {
    let author = request.author.as_deref().unwrap_or("owner");
    anyhow::ensure!(
        matches!(author, "owner" | "agent" | "worker" | "system"),
        "Invalid item author"
    );
    let request_id = request.request_id.as_deref();
    let mut files = Vec::new();
    let mut images = Vec::new();
    if !request.images.is_empty() {
        // Avoid reading or copying any data again on a retry. The transaction
        // below still deduplicates concurrent requests that both stage files.
        if let Some(id) = request_id {
            if let Some(event) = store.comment_by_request(&request.item_id, id)? {
                return Ok(event);
            }
        }
        let item_id = uuid::Uuid::parse_str(&request.item_id)?;
        let dir = user_data_dir
            .join("flint_items")
            .join("attachments")
            .join(item_id.to_string());
        for image in request.images {
            let (image, file) = attachments::stage_image(&dir, image)?;
            images.push(image);
            files.push(file);
        }
    }
    let event = store.comment(
        &ItemKey::Id(request.item_id),
        author,
        &request.body,
        request.question_id.as_deref(),
        request_id,
        &images,
    )?;
    if let Some(first) = images.first() {
        let committed_path = event
            .metadata
            .as_ref()
            .and_then(|m| m["images"][0]["path"].as_str());
        if committed_path == Some(first.path.as_str()) {
            for mut file in files {
                file.disable_cleanup(true);
            }
        }
    }
    Ok(event)
}

#[tauri::command]
pub async fn flint_item_link(request: ItemLink) -> Result<FlintItem, String> {
    db(move |store| {
        Ok(store
            .link(&ItemKey::Id(request.item_id), "owner", request.link)?
            .item)
    })
    .await
}

#[tauri::command]
pub async fn flint_item_close(request: ItemClose) -> Result<FlintItem, String> {
    db(move |store| {
        Ok(store
            .close(
                &ItemKey::Id(request.item_id),
                CloseItem {
                    status: request.outcome,
                    expected_version: request.expected_version,
                    reason: request.note,
                },
                "owner",
            )?
            .item)
    })
    .await
}

pub(crate) fn runtime(app: &AppHandle) -> AgentRuntime {
    app.state::<DesktopRuntimeContext>().agent_runtime().clone()
}

pub(crate) async fn emit(app: &AppHandle, name: &str, payload: impl serde::Serialize) {
    let emitter = crate::create_event_emitter(std::sync::Arc::new(
        openbitfun_transport::TauriTransportAdapter::new(app.clone()),
    ));
    match serde_json::to_value(payload) {
        Ok(payload) => {
            if let Err(error) = emitter.emit(name, payload).await {
                log::warn!("Flint event delivery failed for {name}: {error}");
            }
        }
        Err(error) => log::warn!("Flint event serialization failed for {name}: {error}"),
    }
}

pub(crate) fn start(app: AppHandle) {
    let (events, mut incoming) = tokio::sync::mpsc::unbounded_channel();
    for name in [
        "agentic://dialog-turn-started",
        "agentic://dialog-turn-completed",
        "agentic://dialog-turn-cancelled",
        "agentic://dialog-turn-failed",
        "agentic://dialog-turn-interrupted",
        "permission://event",
    ] {
        let events = events.clone();
        app.listen(name, move |event| {
            if let Ok(payload) = serde_json::from_str::<Value>(event.payload()) {
                let _ = events.send((name, payload));
            }
        });
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some((name, payload)) = incoming.recv().await {
            workers::on_event(&handle, name, &payload).await;
            turns::on_event(&handle, name, &payload).await;
            jobs::on_event(&handle, name, &payload).await;
        }
    });
    // Loopback MCP server is started once in `init_mcp_servers` (lib.rs).
    tauri::async_runtime::spawn(async move {
        if let Err(error) = watch_items(app).await {
            log::error!("Flint item notifications stopped: {error}");
        }
    });
}

async fn watch_items(app: AppHandle) -> Result<(), String> {
    let mut watch = db(|store| store.watch()).await?;
    let mut cursor = watch.cursor();
    loop {
        watch.changed().await;
        let events = db(move |store| store.events_after(cursor)).await;
        let events = match events {
            Ok(events) => events,
            Err(error) => {
                log::warn!("Cannot read Flint item notifications: {error}");
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                watch.rescan();
                continue;
            }
        };
        let mut changed = std::collections::HashMap::<_, Vec<_>>::new();
        let mut item_order = Vec::new();
        for (seq, event) in events {
            cursor = seq;
            changed
                .entry(event.item_id.clone())
                .or_insert_with(|| {
                    item_order.push(event.item_id.clone());
                    Vec::new()
                })
                .push(event);
        }
        for id in item_order {
            match item_read(id.clone()).await {
                Ok(Some(item)) => {
                    emit(&app, ITEM_UPDATED, &item).await;
                    let events = changed.remove(&id).expect("changed item");
                    wake_item_owner(&app, &item, events).await;
                }
                Ok(None) => log::warn!("Cannot project Flint item update: {id} not found"),
                Err(error) => log::warn!("Cannot project Flint item update: {error}"),
            }
        }
    }
}

fn wake_session<'a>(item: &'a FlintItem, event: &'a ItemEvent) -> Option<&'a str> {
    if !matches!(
        event.kind.as_str(),
        "comment" | "answered" | "status_changed" | "linked" | "created" | "worker_update"
    ) {
        return None;
    }
    let metadata = event.metadata.as_ref();
    // A new answer journals two events. Use its answered event for resume guidance.
    if event.kind == "comment" && metadata.and_then(|m| m["answered"].as_bool()) == Some(true) {
        return None;
    }
    let session_id = metadata
        .and_then(|m| m["sessionId"].as_str())
        .filter(|id| !id.is_empty())
        .or(item.session_id.as_deref().filter(|id| !id.is_empty()))?;
    let actor = metadata.and_then(|m| m["actorSessionId"].as_str());
    (actor != Some(session_id)).then_some(session_id)
}

async fn wake_item_owner(app: &AppHandle, item: &FlintItem, events: Vec<ItemEvent>) {
    let mut by_session = Vec::<(String, Vec<ItemEvent>)>::new();
    for event in events {
        if let Some(session) = wake_session(item, &event) {
            if let Some((_, batch)) = by_session.iter_mut().find(|(id, _)| id == session) {
                batch.push(event);
            } else {
                by_session.push((session.to_owned(), vec![event]));
            }
        }
    }
    for (session, events) in by_session {
        if let Err(error) = turns::submit(
            app,
            session,
            item_mail_text(item, &events),
            turns::Mode::Queue,
            Vec::new(),
            Some("flint_item"),
            None,
        )
        .await
        {
            log::warn!(
                "Flint item {} wakeup could not be delivered: {error}",
                item.id
            );
        }
    }
}

#[cfg(test)]
#[path = "flint_api_tests.rs"]
mod tests;
