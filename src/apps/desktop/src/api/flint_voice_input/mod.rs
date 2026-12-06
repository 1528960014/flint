//! Desktop Tauri commands for Flint voice input (local sherpa-onnx, cloud STT, AI correction, vocabulary).

pub mod correction;
pub mod models;
pub mod service;
pub mod vocabulary;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use log::{info, warn};
use openbitfun_core::service::config::types::{AIModelConfig, GlobalConfig};
use openbitfun_core::util::types::Message;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::api::AppState;
use correction::{
    build_correction_system_prompt, compute_correction_changes, is_plausible_correction,
    normalize_dictation_text, VoiceCorrectionChange,
};
use service::{
    VoiceCatalogResponse, VoiceCloudTestResponse, VoiceInputService, VoicePreparationState,
    VoiceTranscribeResponse,
};
use vocabulary::{scan_workspace_terms, VoiceVocabularySnapshot};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceEmptyRequest {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePrepareModelRequest {
    pub model_id: String,
    #[serde(default)]
    pub download_source: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelIdRequest {
    pub model_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeRequest {
    pub wav_base64: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCloudTestRequest {
    pub base_url: String,
    pub api_key: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCorrectRequest {
    pub text: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCorrectResponse {
    pub text: String,
    pub changes: Vec<VoiceCorrectionChange>,
    pub model_name: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabAddItem {
    pub term: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabAddRequest {
    pub entries: Vec<VoiceVocabAddItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabAddResponse {
    pub vocabulary: VoiceVocabularySnapshot,
    pub added: usize,
    pub merged: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabRemoveRequest {
    pub term: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabScanWorkspaceRequest {
    pub workspace_path: String,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabScanWorkspaceResponse {
    pub terms: Vec<String>,
}

async fn resolve_proxy_url(state: &State<'_, AppState>) -> Option<String> {
    let cfg: GlobalConfig = state.config_service.get_config(None).await.ok()?;
    if cfg.ai.proxy.enabled && !cfg.ai.proxy.url.trim().is_empty() {
        Some(cfg.ai.proxy.url)
    } else {
        None
    }
}

#[tauri::command]
pub async fn flint_voice_get_catalog(
    service: State<'_, Arc<VoiceInputService>>,
    _request: Option<VoiceEmptyRequest>,
) -> Result<VoiceCatalogResponse, String> {
    Ok(service.get_catalog().await)
}

#[tauri::command]
pub async fn flint_voice_prepare_model(
    state: State<'_, AppState>,
    service: State<'_, Arc<VoiceInputService>>,
    request: VoicePrepareModelRequest,
) -> Result<VoicePreparationState, String> {
    let cfg: GlobalConfig = state.config_service.get_config(None).await.unwrap_or_default();
    let source = request
        .download_source
        .unwrap_or_else(|| cfg.app.ai_experience.voice_input.download_source.clone());
    let proxy = if cfg.ai.proxy.enabled && !cfg.ai.proxy.url.trim().is_empty() {
        Some(cfg.ai.proxy.url)
    } else {
        None
    };
    service
        .start_prepare_model(&request.model_id, &source, proxy)
        .await
}

#[tauri::command]
pub async fn flint_voice_cancel_download(
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceModelIdRequest,
) -> Result<(), String> {
    service.cancel_download(&request.model_id).await
}

#[tauri::command]
pub async fn flint_voice_remove_model(
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceModelIdRequest,
) -> Result<(), String> {
    service.remove_model(&request.model_id).await
}

#[tauri::command]
pub async fn flint_voice_transcribe(
    state: State<'_, AppState>,
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceTranscribeRequest,
) -> Result<VoiceTranscribeResponse, String> {
    let cfg: GlobalConfig = state.config_service.get_config(None).await.unwrap_or_default();
    let voice_cfg = cfg.app.ai_experience.voice_input;
    let provider = request
        .provider
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(voice_cfg.provider);
    let language = request
        .language
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(voice_cfg.default_language);

    if provider.eq_ignore_ascii_case("gemini") {
        let proxy = if cfg.ai.proxy.enabled && !cfg.ai.proxy.url.trim().is_empty() {
            Some(cfg.ai.proxy.url)
        } else {
            None
        };
        let model_id = request
            .model_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if voice_cfg.cloud_model_id.trim().is_empty() {
                    "gemini-flash-lite-latest".to_string()
                } else {
                    voice_cfg.cloud_model_id
                }
            });
        return service
            .transcribe_gemini(
                &request.wav_base64,
                &voice_cfg.cloud_base_url,
                &voice_cfg.cloud_api_key,
                &model_id,
                &language,
                proxy,
            )
            .await;
    }

    if provider.eq_ignore_ascii_case("cloud") {
        let proxy = if cfg.ai.proxy.enabled && !cfg.ai.proxy.url.trim().is_empty() {
            Some(cfg.ai.proxy.url)
        } else {
            None
        };
        let model_id = request
            .model_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(voice_cfg.cloud_model_id);
        return service
            .transcribe_cloud(
                &request.wav_base64,
                &voice_cfg.cloud_base_url,
                &voice_cfg.cloud_api_key,
                &model_id,
                &language,
                proxy,
            )
            .await;
    }

    let model_id = request
        .model_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(voice_cfg.model_id);
    service
        .transcribe_local(&request.wav_base64, &model_id, &language)
        .await
}

#[tauri::command]
pub async fn flint_voice_test_cloud(
    state: State<'_, AppState>,
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceCloudTestRequest,
) -> Result<VoiceCloudTestResponse, String> {
    let proxy = resolve_proxy_url(&state).await;
    if request
        .provider
        .as_deref()
        .is_some_and(|p| p.eq_ignore_ascii_case("gemini"))
    {
        return Ok(service
            .test_gemini_connection(
                &request.base_url,
                &request.api_key,
                request.model_id.as_deref().unwrap_or("gemini-flash-lite-latest"),
                proxy,
            )
            .await);
    }
    Ok(service
        .test_cloud_connection(&request.base_url, &request.api_key, proxy)
        .await)
}

#[tauri::command]
pub async fn flint_voice_correct(
    state: State<'_, AppState>,
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceCorrectRequest,
) -> Result<VoiceCorrectResponse, String> {
    let original = normalize_dictation_text(&request.text);
    if original.is_empty() {
        return Ok(VoiceCorrectResponse {
            text: String::new(),
            changes: Vec::new(),
            model_name: String::new(),
            elapsed_ms: 0,
        });
    }

    let global_config: GlobalConfig = state
        .config_service
        .get_config(None)
        .await
        .map_err(|e| format!("Failed to load configuration: {}", e))?;

    let preferred_model_id = request
        .model_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let configured = global_config
                .app
                .ai_experience
                .voice_input
                .correction_model_id
                .trim();
            if configured.is_empty() {
                None
            } else {
                Some(configured.to_string())
            }
        });

    let model_config = select_correction_model(&global_config, preferred_model_id.as_deref())
        .ok_or_else(|| "voice/correction-unavailable: no AI model configured".to_string())?;

    let model_name = if !model_config.name.trim().is_empty() {
        model_config.name.clone()
    } else {
        model_config.model_name.clone()
    };

    let vocab = service.vocabulary().load();
    let system_prompt = build_correction_system_prompt(&vocab.terms);
    let ai_client = create_correction_ai_client(&global_config, &model_config).await?;
    let timeout_ms = request.timeout_ms.unwrap_or(8_000).clamp(1_000, 15_000);
    let started = Instant::now();

    let messages = vec![
        Message::system(system_prompt),
        Message::user(original.clone()),
    ];

    let response = tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        ai_client.send_message(messages, None),
    )
    .await
    .map_err(|_| "voice/correction-timeout: correction exceeded time budget".to_string())?
    .map_err(|e| {
        warn!("Voice correction request failed: model={}, error={}", model_name, e);
        format!("voice/correction-failed: {}", e)
    })?;

    let candidate = normalize_dictation_text(&response.text);
    let final_text = if is_plausible_correction(&original, &candidate) {
        candidate
    } else {
        original.clone()
    };
    let changes = compute_correction_changes(&original, &final_text, &vocab.terms);
    let elapsed_ms = started.elapsed().as_millis() as u64;

    info!(
        "Voice correction finished: model={}, changes={}, elapsed_ms={}",
        model_name,
        changes.len(),
        elapsed_ms
    );

    Ok(VoiceCorrectResponse {
        text: final_text,
        changes,
        model_name,
        elapsed_ms,
    })
}

fn select_correction_model(
    global_config: &GlobalConfig,
    explicit_id: Option<&str>,
) -> Option<AIModelConfig> {
    let models = &global_config.ai.models;
    let is_usable = |m: &&AIModelConfig| m.enabled;

    if let Some(id) = explicit_id {
        if let Some(found) = models
            .iter()
            .find(|m| is_usable(m) && (m.id == id || m.model_name == id))
        {
            return Some(found.clone());
        }
    }

    for candidate_id in [
        global_config.ai.default_models.fast.as_deref(),
        global_config.ai.default_models.primary.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(found) = models.iter().find(|m| is_usable(m) && m.id == candidate_id) {
            return Some(found.clone());
        }
    }

    models.iter().find(is_usable).cloned()
}

async fn create_correction_ai_client(
    global_config: &GlobalConfig,
    model_config: &AIModelConfig,
) -> Result<openbitfun_core::infrastructure::ai::AIClient, String> {
    let auth = model_config.auth.clone();
    let stream_options = openbitfun_core::infrastructure::ai::build_stream_options_for_model(
        &global_config.ai,
        Some(model_config),
    );
    let mut ai_config: openbitfun_core::util::types::AIConfig = model_config
        .clone()
        .try_into()
        .map_err(|e| format!("Failed to convert AI model config: {}", e))?;
    let skip_ssl_verify = ai_config.skip_ssl_verify;
    let proxy_config = if global_config.ai.proxy.enabled {
        Some(global_config.ai.proxy.clone())
    } else {
        None
    };
    let subscription_options =
        openbitfun_core::infrastructure::subscription_auth::SubscriptionHttpOptions::new(
            proxy_config.clone(),
            skip_ssl_verify,
        );
    openbitfun_core::infrastructure::ai::client_factory::apply_subscription_auth_with_options(
        &auth,
        &mut ai_config,
        &subscription_options,
    )
    .await
    .map_err(|e| format!("Failed to resolve subscription auth: {}", e))?;

    let client =
        openbitfun_core::infrastructure::ai::client_factory::apply_subscription_request_profile(
            &auth,
            openbitfun_core::infrastructure::ai::AIClient::new_with_runtime_options(
                ai_config,
                proxy_config,
                stream_options,
            ),
        );
    Ok(client)
}

#[tauri::command]
pub async fn flint_voice_vocab_list(
    service: State<'_, Arc<VoiceInputService>>,
    _request: Option<VoiceEmptyRequest>,
) -> Result<VoiceVocabularySnapshot, String> {
    Ok(service.vocabulary().load())
}

#[tauri::command]
pub async fn flint_voice_vocab_add(
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceVocabAddRequest,
) -> Result<VoiceVocabAddResponse, String> {
    let mapped = request
        .entries
        .into_iter()
        .map(|item| (item.term, item.aliases, item.source))
        .collect();
    let (vocabulary, added, merged) = service.vocabulary().add_entries(mapped)?;
    Ok(VoiceVocabAddResponse {
        vocabulary,
        added,
        merged,
    })
}

#[tauri::command]
pub async fn flint_voice_vocab_remove(
    service: State<'_, Arc<VoiceInputService>>,
    request: VoiceVocabRemoveRequest,
) -> Result<VoiceVocabularySnapshot, String> {
    service.vocabulary().remove(&request.term)
}

#[tauri::command]
pub async fn flint_voice_vocab_scan_workspace(
    request: VoiceVocabScanWorkspaceRequest,
) -> Result<VoiceVocabScanWorkspaceResponse, String> {
    let path = PathBuf::from(request.workspace_path.trim());
    let limit = request.limit.unwrap_or(24).clamp(1, 80);
    let terms = tokio::task::spawn_blocking(move || scan_workspace_terms(&path, limit))
        .await
        .map_err(|e| format!("Workspace term scan failed: {}", e))?;
    Ok(VoiceVocabScanWorkspaceResponse { terms })
}
