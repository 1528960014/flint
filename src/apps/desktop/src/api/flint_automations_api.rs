//! Desktop Tauri commands for Flint Automations (schedule + event triggers).

use std::sync::Arc;

use openbitfun_core::flint_automations::{
    AutomationEngine, AutomationEvent, AutomationInput, AutomationRun, AutomationRunsRequest,
    AutomationRunsResponse, AutomationService, AutomationView, DeleteAutomationRequest,
    DeleteAutomationResponse, GetAutomationRequest, ItemCreate, ItemWake, ItemWakeSink,
    ListAutomationsRequest, ListAutomationsResponse, SetAutomationEnabledRequest,
    UpdateAutomationRequest,
};
use openbitfun_core::flint_items::{CreateItem, ItemKey, ItemStore};
use serde::Deserialize;
use serde_json::Value;
use tauri::State;

/// Host item wake sink writing into the shared Flint Items SQLite ledger.
/// `flint_api::watch_items` observes the committed event and wakes the owning session.
#[derive(Debug, Default, Clone)]
pub struct DesktopItemWakeSink;

impl ItemWakeSink for DesktopItemWakeSink {
    fn wake_item(&self, wake: ItemWake) -> Result<(), String> {
        let store = ItemStore::product().map_err(|error| error.to_string())?;
        let key = ItemKey::Id(wake.item_id.clone());
        let body = format!(
            "[Automation {}] {}\n\n{}",
            wake.automation_id, wake.reason, wake.prompt
        );
        let request_id = wake
            .event
            .as_ref()
            .and_then(|event| event.delivery_id.as_deref());
        store
            .comment(&key, "system", &body, None, request_id, &[])
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn create_item(&self, item: ItemCreate) -> Result<(), String> {
        let store = ItemStore::product().map_err(|error| error.to_string())?;
        store
            .create(
                CreateItem {
                    title: item.title,
                    description: item.body,
                    done_means: format!(
                        "Resolve automation {} ({}) and verify subsequent run",
                        item.automation_id, item.reason
                    ),
                    ..Default::default()
                },
                "system",
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestAutomationEventRequest {
    pub source: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub delivery_id: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

#[tauri::command]
pub async fn flint_automations_list(
    service: State<'_, Arc<AutomationService>>,
    _request: ListAutomationsRequest,
) -> Result<ListAutomationsResponse, String> {
    let service = Arc::clone(service.inner());
    let automations = tokio::task::spawn_blocking(move || service.list())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(ListAutomationsResponse { automations })
}

#[tauri::command]
pub async fn flint_automations_get(
    service: State<'_, Arc<AutomationService>>,
    request: GetAutomationRequest,
) -> Result<AutomationView, String> {
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || service.get(&request.id))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn flint_automations_create(
    service: State<'_, Arc<AutomationService>>,
    request: AutomationInput,
) -> Result<AutomationView, String> {
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || service.create(request))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn flint_automations_update(
    service: State<'_, Arc<AutomationService>>,
    request: UpdateAutomationRequest,
) -> Result<AutomationView, String> {
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || service.update(&request.id, request.input))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn flint_automations_delete(
    service: State<'_, Arc<AutomationService>>,
    request: DeleteAutomationRequest,
) -> Result<DeleteAutomationResponse, String> {
    let service = Arc::clone(service.inner());
    let deleted = tokio::task::spawn_blocking(move || service.delete(&request.id))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(DeleteAutomationResponse { deleted })
}

#[tauri::command]
pub async fn flint_automations_set_enabled(
    service: State<'_, Arc<AutomationService>>,
    request: SetAutomationEnabledRequest,
) -> Result<AutomationView, String> {
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || service.set_enabled(&request.id, request.enabled))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn flint_automations_runs(
    service: State<'_, Arc<AutomationService>>,
    request: AutomationRunsRequest,
) -> Result<AutomationRunsResponse, String> {
    let service = Arc::clone(service.inner());
    let runs = tokio::task::spawn_blocking(move || service.runs(&request.id, request.limit))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(AutomationRunsResponse { runs })
}

#[tauri::command]
pub async fn flint_automations_test_event(
    service: State<'_, Arc<AutomationService>>,
    request: TestAutomationEventRequest,
) -> Result<Vec<AutomationRun>, String> {
    let event = match request.source.trim().to_ascii_lowercase().as_str() {
        "webhook" => {
            let path = request
                .path
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "webhook test event requires path".to_string())?;
            AutomationEvent::webhook(path, request.delivery_id, request.payload)
        }
        "github" => {
            let kind = request
                .kind
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "github test event requires kind".to_string())?;
            let repository = request
                .repository
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "github test event requires repository".to_string())?;
            AutomationEvent::github(
                kind,
                repository,
                request.action,
                request.delivery_id,
                request.payload,
            )
        }
        other => {
            return Err(format!("unsupported automation test event source: {other}"));
        }
    };
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || {
        let engine = AutomationEngine::new((*service).clone(), Arc::new(DesktopItemWakeSink));
        engine.dispatch_event(&event)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}
