//! Core desktop voice input service: local sherpa-onnx download/inference, cloud STT, and vocabulary.

use base64::Engine as _;
use bzip2::read::BzDecoder;
use futures::StreamExt;
use log::{info, warn};
use openbitfun_services_core::process_manager::create_tokio_command;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tar::Archive;
use tokio::io::AsyncWriteExt;
use tokio::sync::{watch, RwLock};

use super::models::{
    current_runtime_archive, find_local_model, parse_pcm16_wav, runtime_binary_path,
    split_wav_for_max_segment, LocalModelEngine, LocalModelSpec, RuntimeArchiveSpec,
    VoiceDownloadSource, LOCAL_MODELS, MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS, SHERPA_VERSION,
};
use super::vocabulary::VoiceVocabularyStore;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePreparationState {
    pub phase: String, // "unprepared" | "downloading" | "verifying" | "ready" | "failed" | "cancelled"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<String>, // "runtime" | "model" | "verify"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    pub completed_bytes: u64,
    pub total_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLocalModelStatus {
    pub id: String,
    pub name: String,
    pub engine: LocalModelEngine,
    pub languages: Vec<String>,
    pub ram_hint: String,
    pub description: String,
    pub recommended: bool,
    pub download_bytes: u64,
    pub preparation: VoicePreparationState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCatalogResponse {
    pub supported: bool,
    pub platform_id: Option<String>,
    pub runtime_ready: bool,
    pub models: Vec<VoiceLocalModelStatus>,
    pub max_audio_seconds: u32,
    pub max_audio_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeResponse {
    pub text: String,
    pub audio_seconds: f64,
    pub inference_seconds: f64,
    pub provider: String,
    pub model_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCloudTestResponse {
    pub success: bool,
    pub elapsed_ms: u64,
    pub message: String,
}

struct ActiveDownloadTask {
    cancel_tx: watch::Sender<bool>,
}

pub struct VoiceInputService {
    voice_root: PathBuf,
    vocabulary: VoiceVocabularyStore,
    progress: Arc<RwLock<HashMap<String, VoicePreparationState>>>,
    tasks: Arc<RwLock<HashMap<String, ActiveDownloadTask>>>,
}

impl VoiceInputService {
    pub fn new(user_data_dir: PathBuf) -> Self {
        let voice_root = user_data_dir.join("voice-input");
        let vocabulary = VoiceVocabularyStore::new(&voice_root);
        Self {
            voice_root,
            vocabulary,
            progress: Arc::new(RwLock::new(HashMap::new())),
            tasks: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn vocabulary(&self) -> &VoiceVocabularyStore {
        &self.vocabulary
    }

    fn runtime_dir(&self) -> PathBuf {
        self.voice_root.join("runtime").join(SHERPA_VERSION)
    }

    fn model_dir(&self, spec: &LocalModelSpec) -> PathBuf {
        self.voice_root.join("models").join(spec.dir_name)
    }

    fn is_runtime_ready(&self) -> bool {
        let Some(rt) = current_runtime_archive() else {
            return false;
        };
        let dir = self.runtime_dir();
        runtime_binary_path(&dir, rt.binary_name).is_file()
    }

    fn is_model_files_ready(&self, spec: &LocalModelSpec) -> bool {
        let dir = self.model_dir(spec);
        spec.files.iter().all(|f| {
            let p = dir.join(f.relative_path);
            std::fs::metadata(&p)
                .map(|m| m.is_file() && m.len() == f.bytes)
                .unwrap_or(false)
        })
    }

    fn partial_bytes_on_disk(&self, spec: &LocalModelSpec, rt: Option<&RuntimeArchiveSpec>) -> u64 {
        let mut total = 0u64;
        if let Some(runtime) = rt {
            if self.is_runtime_ready() {
                total += runtime.expected_bytes;
            } else {
                let part = self
                    .voice_root
                    .join("downloads")
                    .join(format!("{}.part", runtime.archive_name));
                if let Ok(meta) = std::fs::metadata(part) {
                    total += meta.len().min(runtime.expected_bytes);
                }
            }
        }
        let dir = self.model_dir(spec);
        for f in spec.files {
            let dest = dir.join(f.relative_path);
            if let Ok(meta) = std::fs::metadata(&dest) {
                if meta.is_file() && meta.len() == f.bytes {
                    total += f.bytes;
                    continue;
                }
            }
            let part = part_path_for(&dest);
            if let Ok(meta) = std::fs::metadata(part) {
                total += meta.len().min(f.bytes);
            }
        }
        total
    }

    pub async fn get_catalog(&self) -> VoiceCatalogResponse {
        let rt = current_runtime_archive();
        let runtime_ready = self.is_runtime_ready();
        let progress_map = self.progress.read().await;
        let rt_bytes = rt.as_ref().map(|r| r.expected_bytes).unwrap_or(0);

        let models = LOCAL_MODELS
            .iter()
            .map(|spec| {
                let total_bytes = spec.model_bytes() + if runtime_ready { 0 } else { rt_bytes };
                let preparation = if let Some(active) = progress_map.get(spec.id) {
                    active.clone()
                } else if rt.is_none() {
                    VoicePreparationState {
                        phase: "failed".to_string(),
                        step: None,
                        resource: None,
                        completed_bytes: 0,
                        total_bytes: spec.model_bytes(),
                        source: None,
                        error: Some(
                            "Local speech recognition runtime is not available on this platform"
                                .to_string(),
                        ),
                    }
                } else if runtime_ready && self.is_model_files_ready(spec) {
                    VoicePreparationState {
                        phase: "ready".to_string(),
                        step: None,
                        resource: None,
                        completed_bytes: spec.model_bytes(),
                        total_bytes: spec.model_bytes(),
                        source: None,
                        error: None,
                    }
                } else {
                    let on_disk = self.partial_bytes_on_disk(spec, rt.as_ref());
                    VoicePreparationState {
                        phase: "unprepared".to_string(),
                        step: None,
                        resource: None,
                        completed_bytes: on_disk.min(total_bytes),
                        total_bytes: spec.model_bytes() + rt_bytes,
                        source: None,
                        error: None,
                    }
                };

                VoiceLocalModelStatus {
                    id: spec.id.to_string(),
                    name: spec.name.to_string(),
                    engine: spec.engine,
                    languages: spec.languages.iter().map(|s| (*s).to_string()).collect(),
                    ram_hint: spec.ram_hint.to_string(),
                    description: spec.description.to_string(),
                    recommended: spec.recommended,
                    download_bytes: spec.model_bytes(),
                    preparation,
                }
            })
            .collect();

        VoiceCatalogResponse {
            supported: rt.is_some(),
            platform_id: rt.map(|r| r.platform_id.to_string()),
            runtime_ready,
            models,
            max_audio_seconds: MAX_AUDIO_SECONDS as u32,
            max_audio_bytes: MAX_AUDIO_BYTES,
        }
    }

    pub async fn start_prepare_model(
        self: &Arc<Self>,
        model_id: &str,
        download_source: &str,
        proxy_url: Option<String>,
    ) -> Result<VoicePreparationState, String> {
        let spec = find_local_model(model_id)
            .ok_or_else(|| format!("Unknown local voice model: {}", model_id))?;
        let rt = current_runtime_archive()
            .ok_or_else(|| "Local speech runtime is unsupported on this platform".to_string())?;

        if self.is_runtime_ready() && self.is_model_files_ready(spec) {
            let ready = VoicePreparationState {
                phase: "ready".to_string(),
                step: None,
                resource: None,
                completed_bytes: spec.model_bytes(),
                total_bytes: spec.model_bytes(),
                source: None,
                error: None,
            };
            self.progress
                .write()
                .await
                .insert(spec.id.to_string(), ready.clone());
            return Ok(ready);
        }

        {
            let tasks = self.tasks.read().await;
            if tasks.contains_key(spec.id) {
                if let Some(current) = self.progress.read().await.get(spec.id) {
                    return Ok(current.clone());
                }
            }
        }

        let need_runtime = !self.is_runtime_ready();
        let total_bytes = spec.model_bytes() + if need_runtime { rt.expected_bytes } else { 0 };
        let initial = VoicePreparationState {
            phase: "downloading".to_string(),
            step: Some(if need_runtime { "runtime" } else { "model" }.to_string()),
            resource: None,
            completed_bytes: self.partial_bytes_on_disk(spec, Some(&rt)).min(total_bytes),
            total_bytes,
            source: None,
            error: None,
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        self.progress
            .write()
            .await
            .insert(spec.id.to_string(), initial.clone());
        self.tasks
            .write()
            .await
            .insert(spec.id.to_string(), ActiveDownloadTask { cancel_tx });

        let service = Arc::clone(self);
        let source = VoiceDownloadSource::parse(download_source);

        tokio::spawn(async move {
            let result = service
                .run_prepare_task(spec, rt, source, proxy_url, total_bytes, cancel_rx)
                .await;
            service.tasks.write().await.remove(spec.id);
            match result {
                Ok(()) => {
                    info!("Voice model prepared successfully: model={}", spec.id);
                    service.progress.write().await.insert(
                        spec.id.to_string(),
                        VoicePreparationState {
                            phase: "ready".to_string(),
                            step: None,
                            resource: None,
                            completed_bytes: spec.model_bytes(),
                            total_bytes: spec.model_bytes(),
                            source: None,
                            error: None,
                        },
                    );
                }
                Err(err) if err == "cancelled" => {
                    info!("Voice model download cancelled: model={}", spec.id);
                    let on_disk = service.partial_bytes_on_disk(spec, current_runtime_archive().as_ref());
                    service.progress.write().await.insert(
                        spec.id.to_string(),
                        VoicePreparationState {
                            phase: "cancelled".to_string(),
                            step: None,
                            resource: None,
                            completed_bytes: on_disk.min(total_bytes),
                            total_bytes,
                            source: None,
                            error: None,
                        },
                    );
                }
                Err(err) => {
                    warn!("Voice model preparation failed: model={}, error={}", spec.id, err);
                    let on_disk = service.partial_bytes_on_disk(spec, current_runtime_archive().as_ref());
                    service.progress.write().await.insert(
                        spec.id.to_string(),
                        VoicePreparationState {
                            phase: "failed".to_string(),
                            step: None,
                            resource: None,
                            completed_bytes: on_disk.min(total_bytes),
                            total_bytes,
                            source: None,
                            error: Some(err),
                        },
                    );
                }
            }
        });

        Ok(initial)
    }

    pub async fn cancel_download(&self, model_id: &str) -> Result<(), String> {
        if let Some(task) = self.tasks.read().await.get(model_id) {
            let _ = task.cancel_tx.send(true);
        }
        Ok(())
    }

    pub async fn remove_model(&self, model_id: &str) -> Result<(), String> {
        let spec = find_local_model(model_id)
            .ok_or_else(|| format!("Unknown local voice model: {}", model_id))?;
        self.cancel_download(model_id).await?;
        let dir = self.model_dir(spec);
        if dir.exists() {
            tokio::fs::remove_dir_all(&dir)
                .await
                .map_err(|e| format!("Failed to remove model directory: {}", e))?;
        }
        self.progress.write().await.remove(model_id);
        Ok(())
    }

    async fn run_prepare_task(
        &self,
        spec: &'static LocalModelSpec,
        rt: RuntimeArchiveSpec,
        source: VoiceDownloadSource,
        proxy_url: Option<String>,
        total_bytes: u64,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let client = build_http_client(proxy_url.as_deref(), Duration::from_secs(600))?;
        let mut base_completed = 0u64;

        // Step 1: Ensure sherpa-onnx native runtime is installed.
        if !self.is_runtime_ready() {
            let downloads_dir = self.voice_root.join("downloads");
            tokio::fs::create_dir_all(&downloads_dir)
                .await
                .map_err(|e| format!("Failed to create downloads directory: {}", e))?;
            let archive_path = downloads_dir.join(rt.archive_name);
            let urls = rt.urls(source);
            self.download_with_fallback(
                &client,
                &urls,
                &archive_path,
                rt.expected_bytes,
                None,
                spec.id,
                "runtime",
                rt.archive_name,
                base_completed,
                total_bytes,
                &cancel_rx,
            )
            .await?;

            if *cancel_rx.borrow() {
                return Err("cancelled".to_string());
            }

            self.set_progress(
                spec.id,
                VoicePreparationState {
                    phase: "verifying".to_string(),
                    step: Some("verify".to_string()),
                    resource: Some(rt.archive_name.to_string()),
                    completed_bytes: base_completed + rt.expected_bytes,
                    total_bytes,
                    source: None,
                    error: None,
                },
            )
            .await;

            let runtime_dir = self.runtime_dir();
            let archive_for_extract = archive_path.clone();
            let binary_name = rt.binary_name.to_string();
            tokio::task::spawn_blocking(move || {
                extract_tar_bz2(&archive_for_extract, &runtime_dir, &binary_name)
            })
            .await
            .map_err(|e| format!("Runtime extraction task failed: {}", e))??;

            let _ = tokio::fs::remove_file(&archive_path).await;
            base_completed += rt.expected_bytes;
        }

        // Step 2: Download and SHA-256 verify each model file.
        let model_dir = self.model_dir(spec);
        for file in spec.files {
            if *cancel_rx.borrow() {
                return Err("cancelled".to_string());
            }
            let dest = model_dir.join(file.relative_path);
            if tokio::fs::metadata(&dest)
                .await
                .map(|m| m.is_file() && m.len() == file.bytes)
                .unwrap_or(false)
            {
                base_completed += file.bytes;
                continue;
            }
            if let Some(parent) = dest.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| format!("Failed to create model directory: {}", e))?;
            }
            let urls = file.urls(source);
            self.download_with_fallback(
                &client,
                &urls,
                &dest,
                file.bytes,
                Some(file.sha256),
                spec.id,
                "model",
                file.relative_path,
                base_completed,
                total_bytes,
                &cancel_rx,
            )
            .await?;
            base_completed += file.bytes;
        }

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_with_fallback(
        &self,
        client: &reqwest::Client,
        urls: &[String],
        dest: &Path,
        expected_bytes: u64,
        expected_sha256: Option<&str>,
        model_id: &str,
        step: &str,
        resource: &str,
        base_completed: u64,
        total_bytes: u64,
        cancel_rx: &watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut last_err = "No download URL available".to_string();
        for url in urls {
            if *cancel_rx.borrow() {
                return Err("cancelled".to_string());
            }
            let host = extract_host(url);
            match self
                .download_one_url(
                    client,
                    url,
                    dest,
                    expected_bytes,
                    expected_sha256,
                    model_id,
                    step,
                    resource,
                    &host,
                    base_completed,
                    total_bytes,
                    cancel_rx,
                )
                .await
            {
                Ok(()) => return Ok(()),
                Err(err) if err == "cancelled" => return Err(err),
                Err(err) => {
                    warn!(
                        "Voice asset download attempt failed: resource={}, host={}, error={}",
                        resource, host, err
                    );
                    last_err = format!("{}: {}", host, err);
                }
            }
        }
        Err(last_err)
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_one_url(
        &self,
        client: &reqwest::Client,
        url: &str,
        dest: &Path,
        expected_bytes: u64,
        expected_sha256: Option<&str>,
        model_id: &str,
        step: &str,
        resource: &str,
        host: &str,
        base_completed: u64,
        total_bytes: u64,
        cancel_rx: &watch::Receiver<bool>,
    ) -> Result<(), String> {
        let part = part_path_for(dest);
        let mut existing = tokio::fs::metadata(&part)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        if existing > expected_bytes && expected_bytes > 0 {
            let _ = tokio::fs::remove_file(&part).await;
            existing = 0;
        }

        let mut req = client.get(url);
        if existing > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={}-", existing));
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("Network request failed: {}", e))?;

        let status = resp.status();
        let (mut file, mut written) = if status == reqwest::StatusCode::PARTIAL_CONTENT && existing > 0 {
            let f = tokio::fs::OpenOptions::new()
                .append(true)
                .open(&part)
                .await
                .map_err(|e| format!("Failed to open partial file: {}", e))?;
            (f, existing)
        } else if status.is_success() {
            let f = tokio::fs::File::create(&part)
                .await
                .map_err(|e| format!("Failed to create download file: {}", e))?;
            (f, 0u64)
        } else {
            return Err(format!("HTTP {}", status.as_u16()));
        };

        let mut stream = resp.bytes_stream();
        let mut last_report = Instant::now();

        while let Some(chunk_res) = stream.next().await {
            if *cancel_rx.borrow() {
                let _ = file.flush().await;
                return Err("cancelled".to_string());
            }
            let chunk = chunk_res.map_err(|e| format!("Stream read failed: {}", e))?;
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("Disk write failed: {}", e))?;
            written += chunk.len() as u64;

            if last_report.elapsed() >= Duration::from_millis(180) {
                last_report = Instant::now();
                self.set_progress(
                    model_id,
                    VoicePreparationState {
                        phase: "downloading".to_string(),
                        step: Some(step.to_string()),
                        resource: Some(resource.to_string()),
                        completed_bytes: (base_completed + written).min(total_bytes),
                        total_bytes,
                        source: Some(host.to_string()),
                        error: None,
                    },
                )
                .await;
            }
        }

        file.flush()
            .await
            .map_err(|e| format!("Failed to flush downloaded file: {}", e))?;
        drop(file);

        if let Some(expected_hash) = expected_sha256 {
            self.set_progress(
                model_id,
                VoicePreparationState {
                    phase: "verifying".to_string(),
                    step: Some("verify".to_string()),
                    resource: Some(resource.to_string()),
                    completed_bytes: (base_completed + written).min(total_bytes),
                    total_bytes,
                    source: Some(host.to_string()),
                    error: None,
                },
            )
            .await;

            let part_clone = part.clone();
            let actual_hash = tokio::task::spawn_blocking(move || sha256_file(&part_clone))
                .await
                .map_err(|e| format!("Hash task failed: {}", e))??;

            if !actual_hash.eq_ignore_ascii_case(expected_hash) {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(format!(
                    "SHA-256 mismatch for {} (expected {}, got {})",
                    resource, expected_hash, actual_hash
                ));
            }
        }

        if dest.exists() {
            let _ = tokio::fs::remove_file(dest).await;
        }
        tokio::fs::rename(&part, dest)
            .await
            .map_err(|e| format!("Failed to finalize {}: {}", resource, e))?;
        Ok(())
    }

    async fn set_progress(&self, model_id: &str, state: VoicePreparationState) {
        self.progress
            .write()
            .await
            .insert(model_id.to_string(), state);
    }

    /// Transcribes a base64-encoded 16 kHz mono PCM16 WAV using local sherpa-onnx.
    pub async fn transcribe_local(
        &self,
        wav_base64: &str,
        model_id: &str,
        language: &str,
    ) -> Result<VoiceTranscribeResponse, String> {
        let spec = find_local_model(model_id)
            .ok_or_else(|| format!("voice/unknown-provider: {}", model_id))?;
        let rt = current_runtime_archive()
            .ok_or_else(|| "voice/not-ready: unsupported platform".to_string())?;
        if !self.is_runtime_ready() || !self.is_model_files_ready(spec) {
            return Err("voice/not-ready: model is not downloaded yet".to_string());
        }

        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(wav_base64.trim())
            .map_err(|e| format!("voice/invalid-audio: invalid base64: {}", e))?;
        let parsed = parse_pcm16_wav(&wav_bytes)
            .map_err(|e| format!("voice/invalid-audio: {}", e))?;
        let audio_seconds = parsed.duration_seconds();

        let segments = if let Some(cap) = spec.max_segment_seconds {
            split_wav_for_max_segment(&parsed, cap)
        } else {
            vec![wav_bytes]
        };

        let runtime_dir = self.runtime_dir();
        let binary = runtime_binary_path(&runtime_dir, rt.binary_name);
        let model_dir = self.model_dir(spec);
        let started = Instant::now();

        let temp_dir = tempfile::tempdir()
            .map_err(|e| format!("Failed to create temporary audio directory: {}", e))?;
        let mut wav_paths = Vec::with_capacity(segments.len());
        for (idx, seg) in segments.iter().enumerate() {
            let path = temp_dir.path().join(format!("seg-{}.wav", idx));
            tokio::fs::write(&path, seg)
                .await
                .map_err(|e| format!("Failed to write temporary WAV segment: {}", e))?;
            wav_paths.push(path);
        }

        let mut cmd = create_tokio_command(&binary);
        cmd.current_dir(&runtime_dir);
        configure_runtime_library_env(&mut cmd, &runtime_dir);
        cmd.arg(format!("--num-threads={}", spec.threads));

        match spec.engine {
            LocalModelEngine::SenseVoice => {
                cmd.arg(format!(
                    "--sense-voice-model={}",
                    model_dir.join("model.int8.onnx").display()
                ));
                cmd.arg(format!(
                    "--tokens={}",
                    model_dir.join("tokens.txt").display()
                ));
                cmd.arg("--sense-voice-use-itn=true");
                let normalized_lang = match language.trim().to_ascii_lowercase().as_str() {
                    "zh" | "en" | "ja" | "ko" | "yue" => language.trim().to_ascii_lowercase(),
                    _ => "auto".to_string(),
                };
                cmd.arg(format!("--sense-voice-language={}", normalized_lang));
            }
            LocalModelEngine::FunAsrNano => {
                cmd.arg(format!(
                    "--funasr-nano-encoder-adaptor={}",
                    model_dir.join("encoder_adaptor.int8.onnx").display()
                ));
                cmd.arg(format!(
                    "--funasr-nano-llm={}",
                    model_dir.join("llm.int8.onnx").display()
                ));
                cmd.arg(format!(
                    "--funasr-nano-embedding={}",
                    model_dir.join("embedding.int8.onnx").display()
                ));
                cmd.arg(format!(
                    "--funasr-nano-tokenizer={}",
                    model_dir.join("Qwen3-0.6B").display()
                ));
                cmd.arg("--funasr-nano-max-new-tokens=256");
                cmd.arg("--funasr-nano-itn=true");
            }
            LocalModelEngine::Qwen3Asr => {
                cmd.arg(format!(
                    "--qwen3-asr-conv-frontend={}",
                    model_dir.join("conv_frontend.onnx").display()
                ));
                cmd.arg(format!(
                    "--qwen3-asr-encoder={}",
                    model_dir.join("encoder.int8.onnx").display()
                ));
                cmd.arg(format!(
                    "--qwen3-asr-decoder={}",
                    model_dir.join("decoder.int8.onnx").display()
                ));
                cmd.arg(format!(
                    "--qwen3-asr-tokenizer={}",
                    model_dir.join("tokenizer").display()
                ));
                cmd.arg("--qwen3-asr-max-total-len=512");
                cmd.arg("--qwen3-asr-max-new-tokens=256");
            }
        }

        for path in &wav_paths {
            cmd.arg(path);
        }

        let output = tokio::time::timeout(Duration::from_secs(90), cmd.output())
            .await
            .map_err(|_| "voice/failed: local speech recognition timed out".to_string())?
            .map_err(|e| format!("voice/failed: failed to launch sherpa-onnx: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let tail: String = stderr.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ");
            return Err(format!(
                "voice/failed: sherpa-onnx exited with {}: {}",
                output.status, tail
            ));
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let text = parse_sherpa_stdout(&stdout);
        let inference_seconds = started.elapsed().as_secs_f64();

        Ok(VoiceTranscribeResponse {
            text,
            audio_seconds,
            inference_seconds,
            provider: "local".to_string(),
            model_id: spec.id.to_string(),
        })
    }

    /// Transcribes a base64-encoded WAV using either OpenAI-compatible
    /// `/audio/transcriptions` multipart or chat/completions `input_audio` JSON
    /// (Aliyun Bailian `qwen3-asr-flash`, `qwen-audio*`, `*-audio-preview`, etc.).
    #[allow(clippy::too_many_arguments)]
    pub async fn transcribe_cloud(
        &self,
        wav_base64: &str,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        language: &str,
        proxy_url: Option<String>,
    ) -> Result<VoiceTranscribeResponse, String> {
        let base = base_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err("voice/not-ready: cloud STT base URL is empty".to_string());
        }
        if api_key.trim().is_empty() {
            return Err("voice/not-ready: cloud STT API key is empty".to_string());
        }
        let use_chat_audio = should_use_chat_audio_protocol(base, model_id);
        let is_bailian = is_bailian_endpoint(base);
        let model = if !model_id.trim().is_empty() {
            model_id.trim()
        } else if is_bailian {
            "qwen3-asr-flash"
        } else {
            "FunAudioLLM/SenseVoiceSmall"
        };

        let compact_b64: String = wav_base64
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(&compact_b64)
            .map_err(|e| format!("voice/invalid-audio: invalid base64: {}", e))?;
        let parsed = parse_pcm16_wav(&wav_bytes)
            .map_err(|e| format!("voice/invalid-audio: {}", e))?;
        let audio_seconds = parsed.duration_seconds();

        if use_chat_audio {
            // Guard against silent recordings so chat-audio models do not hallucinate vocab context.
            let peak_amp = parsed
                .samples
                .iter()
                .map(|&s| s.unsigned_abs())
                .max()
                .unwrap_or(0);
            if peak_amp < 300 {
                return Ok(VoiceTranscribeResponse {
                    text: String::new(),
                    audio_seconds,
                    inference_seconds: 0.0,
                    provider: "cloud".to_string(),
                    model_id: model.to_string(),
                });
            }
        }

        let client = build_http_client(proxy_url.as_deref(), Duration::from_secs(45))?;
        let started = Instant::now();

        let resp = if use_chat_audio {
            let endpoint = normalize_chat_completions_endpoint(base);
            let vocab = self.vocabulary.load();
            let payload = build_chat_audio_payload(
                base,
                model,
                &compact_b64,
                language,
                &vocab.terms,
            );
            client
                .post(&endpoint)
                .bearer_auth(api_key.trim())
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("voice/failed: cloud request failed: {}", e))?
        } else {
            let endpoint = if base.ends_with("/audio/transcriptions") {
                base.to_string()
            } else {
                format!("{}/audio/transcriptions", base)
            };

            let boundary = format!("----flint-voice-{}", uuid::Uuid::new_v4().simple());
            let body = build_multipart_audio_body(&boundary, &wav_bytes, model, language);

            client
                .post(&endpoint)
                .bearer_auth(api_key.trim())
                .header(
                    reqwest::header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={}", boundary),
                )
                .body(body)
                .send()
                .await
                .map_err(|e| format!("voice/failed: cloud request failed: {}", e))?
        };

        let status = resp.status();
        let raw = resp
            .text()
            .await
            .map_err(|e| format!("voice/failed: failed to read cloud response: {}", e))?;

        if !status.is_success() {
            let preview: String = raw.chars().take(240).collect();
            return Err(format!(
                "voice/failed: cloud STT returned HTTP {}: {}",
                status.as_u16(),
                preview
            ));
        }

        let cleaned = if use_chat_audio {
            parse_chat_audio_transcript_json(&raw)?
        } else {
            let text = serde_json::from_str::<serde_json::Value>(&raw)
                .ok()
                .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(str::to_string))
                .unwrap_or(raw);
            clean_recognized_text(&text)
        };

        Ok(VoiceTranscribeResponse {
            text: cleaned,
            audio_seconds,
            inference_seconds: started.elapsed().as_secs_f64(),
            provider: "cloud".to_string(),
            model_id: model.to_string(),
        })
    }

    /// Transcribes a base64-encoded WAV directly with Google Gemini `generateContent`
    /// (`inlineData` audio/wav), combining ASR and technical-term vocabulary in one request.
    #[allow(clippy::too_many_arguments)]
    pub async fn transcribe_gemini(
        &self,
        wav_base64: &str,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        language: &str,
        proxy_url: Option<String>,
    ) -> Result<VoiceTranscribeResponse, String> {
        let key = api_key.trim();
        if key.is_empty() {
            return Err("voice/not-ready: Google AI Studio API key is empty".to_string());
        }
        let model = if model_id.trim().is_empty() {
            "gemini-flash-lite-latest"
        } else {
            model_id.trim()
        };

        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(wav_base64.trim())
            .map_err(|e| format!("voice/invalid-audio: invalid base64: {}", e))?;
        let parsed = parse_pcm16_wav(&wav_bytes)
            .map_err(|e| format!("voice/invalid-audio: {}", e))?;
        let audio_seconds = parsed.duration_seconds();

        // Guard against silent recordings so multimodal LLMs do not hallucinate greetings.
        let peak_amp = parsed
            .samples
            .iter()
            .map(|&s| s.unsigned_abs())
            .max()
            .unwrap_or(0);
        if peak_amp < 300 {
            return Ok(VoiceTranscribeResponse {
                text: String::new(),
                audio_seconds,
                inference_seconds: 0.0,
                provider: "gemini".to_string(),
                model_id: model.to_string(),
            });
        }

        let endpoint = build_gemini_generate_url(base_url, model);
        let vocab = self.vocabulary.load();
        let system_prompt = build_gemini_transcription_prompt(language, &vocab.terms);
        let client = build_http_client(proxy_url.as_deref(), Duration::from_secs(45))?;
        let started = Instant::now();

        let use_thinking_zero = !model.to_ascii_lowercase().contains("lite");
        let payload_initial = build_gemini_audio_payload(
            &system_prompt,
            wav_base64.trim(),
            use_thinking_zero,
        );

        let mut resp = send_gemini_request(&client, &endpoint, key, &payload_initial).await?;
        let mut status = resp.status();
        let mut raw = resp
            .text()
            .await
            .map_err(|e| format!("voice/failed: failed to read Gemini response: {}", e))?;

        // Some models or proxies reject `thinkingConfig`; transparently retry without it.
        if use_thinking_zero && status == reqwest::StatusCode::BAD_REQUEST {
            let payload_plain = build_gemini_audio_payload(
                &system_prompt,
                wav_base64.trim(),
                false,
            );
            resp = send_gemini_request(&client, &endpoint, key, &payload_plain).await?;
            status = resp.status();
            raw = resp
                .text()
                .await
                .map_err(|e| format!("voice/failed: failed to read Gemini response: {}", e))?;
        }

        if !status.is_success() {
            let preview: String = raw.chars().take(240).collect();
            return Err(format!(
                "voice/failed: Gemini returned HTTP {}: {}",
                status.as_u16(),
                preview
            ));
        }

        let text = parse_gemini_transcript_json(&raw)?;
        Ok(VoiceTranscribeResponse {
            text,
            audio_seconds,
            inference_seconds: started.elapsed().as_secs_f64(),
            provider: "gemini".to_string(),
            model_id: model.to_string(),
        })
    }

    pub async fn test_gemini_connection(
        &self,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        proxy_url: Option<String>,
    ) -> VoiceCloudTestResponse {
        let started = Instant::now();
        let key = api_key.trim();
        if key.is_empty() {
            return VoiceCloudTestResponse {
                success: false,
                elapsed_ms: 0,
                message: "Please enter your Google AI Studio API Key first.".to_string(),
            };
        }
        let client = match build_http_client(proxy_url.as_deref(), Duration::from_secs(12)) {
            Ok(c) => c,
            Err(e) => {
                return VoiceCloudTestResponse {
                    success: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    message: e,
                }
            }
        };
        let model = if model_id.trim().is_empty() {
            "gemini-flash-lite-latest"
        } else {
            model_id.trim()
        };
        let url = build_gemini_model_info_url(base_url, model);
        match client.get(&url).header("x-goog-api-key", key).send().await {
            Ok(resp) => {
                let code = resp.status().as_u16();
                let ok = resp.status().is_success();
                VoiceCloudTestResponse {
                    success: ok,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    message: if ok {
                        format!("Gemini API connected ({}, HTTP {})", model, code)
                    } else {
                        format!("Gemini API error (HTTP {}) — check API key, model name, or proxy", code)
                    },
                }
            }
            Err(err) => VoiceCloudTestResponse {
                success: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
                message: format!("Connection failed: {}", err),
            },
        }
    }

    pub async fn test_cloud_connection(
        &self,
        base_url: &str,
        api_key: &str,
        proxy_url: Option<String>,
    ) -> VoiceCloudTestResponse {
        let started = Instant::now();
        let base = base_url.trim().trim_end_matches('/');
        if base.is_empty() || api_key.trim().is_empty() {
            return VoiceCloudTestResponse {
                success: false,
                elapsed_ms: 0,
                message: "Please configure both API Base URL and API Key first.".to_string(),
            };
        }
        let client = match build_http_client(proxy_url.as_deref(), Duration::from_secs(12)) {
            Ok(c) => c,
            Err(e) => {
                return VoiceCloudTestResponse {
                    success: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    message: e,
                }
            }
        };
        let url = normalize_cloud_models_url(base);
        match client.get(&url).bearer_auth(api_key.trim()).send().await {
            Ok(resp) => {
                let code = resp.status().as_u16();
                let ok = resp.status().is_success() || code == 404;
                VoiceCloudTestResponse {
                    success: ok,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    message: if resp.status().is_success() {
                        format!("Connected (HTTP {})", code)
                    } else if code == 404 {
                        "Endpoint reachable (provider does not expose /models)".to_string()
                    } else {
                        format!("Authentication or endpoint error (HTTP {})", code)
                    },
                }
            }
            Err(err) => VoiceCloudTestResponse {
                success: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
                message: format!("Connection failed: {}", err),
            },
        }
    }
}

fn build_http_client(proxy_url: Option<&str>, timeout: Duration) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(timeout)
        .user_agent("Flint-Desktop-Voice/1.0");
    if let Some(proxy) = proxy_url.filter(|s| !s.trim().is_empty()) {
        if let Ok(p) = reqwest::Proxy::all(proxy) {
            builder = builder.proxy(p);
        }
    }
    builder
        .build()
        .map_err(|e| format!("Failed to construct HTTP client: {}", e))
}

fn part_path_for(dest: &Path) -> PathBuf {
    let mut os = dest.as_os_str().to_os_string();
    os.push(".part");
    PathBuf::from(os)
}

fn extract_host(url: &str) -> String {
    let without_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url);
    let authority = without_scheme.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = host_port.split(':').next().unwrap_or("").trim();
    if host.is_empty() {
        "remote".to_string()
    } else {
        host.to_string()
    }
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("Failed to open file for SHA-256 verification: {}", e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed to read file during SHA-256 verification: {}", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{:02x}", b)).collect())
}

fn extract_tar_bz2(archive_path: &Path, target_dir: &Path, binary_name: &str) -> Result<(), String> {
    let staging = target_dir.with_extension("staging");
    if staging.exists() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    std::fs::create_dir_all(&staging)
        .map_err(|e| format!("Failed to create extraction staging directory: {}", e))?;

    let file = std::fs::File::open(archive_path)
        .map_err(|e| format!("Failed to open runtime archive: {}", e))?;
    let decoder = BzDecoder::new(file);
    let mut archive = Archive::new(decoder);

    for entry_res in archive
        .entries()
        .map_err(|e| format!("Failed to read tar archive entries: {}", e))?
    {
        let mut entry = entry_res.map_err(|e| format!("Corrupt tar entry: {}", e))?;
        let rel = entry
            .path()
            .map_err(|e| format!("Invalid tar entry path: {}", e))?
            .into_owned();
        // Strip leading top-level directory (e.g. sherpa-onnx-v2.0.3-.../).
        let mut comps = rel.components();
        let _ = comps.next();
        let stripped: PathBuf = comps
            .filter(|c| matches!(c, Component::Normal(_)))
            .collect();
        if stripped.as_os_str().is_empty() {
            continue;
        }
        let dest = staging.join(&stripped);
        if let Some(parent) = dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        entry
            .unpack(&dest)
            .map_err(|e| format!("Failed to unpack {}: {}", stripped.display(), e))?;
    }

    let bin = runtime_binary_path(&staging, binary_name);
    if !bin.is_file() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!(
            "Extracted runtime archive does not contain {}",
            binary_name
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&bin) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(&bin, perms);
        }
    }

    if let Some(parent) = target_dir.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if target_dir.exists() {
        let _ = std::fs::remove_dir_all(target_dir);
    }
    std::fs::rename(&staging, target_dir)
        .map_err(|e| format!("Failed to commit extracted runtime directory: {}", e))?;
    Ok(())
}

fn configure_runtime_library_env(cmd: &mut tokio::process::Command, runtime_dir: &Path) {
    let bin_dir = runtime_dir.join("bin");
    let lib_dir = runtime_dir.join("lib");

    #[cfg(windows)]
    {
        let existing = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = vec![bin_dir, lib_dir];
        paths.extend(std::env::split_paths(&existing));
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("PATH", joined);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let existing = std::env::var_os("DYLD_LIBRARY_PATH").unwrap_or_default();
        let mut paths = vec![lib_dir, bin_dir];
        paths.extend(std::env::split_paths(&existing));
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("DYLD_LIBRARY_PATH", joined);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let existing = std::env::var_os("LD_LIBRARY_PATH").unwrap_or_default();
        let mut paths = vec![lib_dir, bin_dir];
        paths.extend(std::env::split_paths(&existing));
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("LD_LIBRARY_PATH", joined);
        }
    }
}

fn parse_sherpa_stdout(stdout: &str) -> String {
    let mut parts = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                let cleaned = clean_recognized_text(text);
                if !cleaned.is_empty() {
                    parts.push(cleaned);
                }
            }
        }
    }
    parts.join(" ")
}

fn clean_recognized_text(raw: &str) -> String {
    // Strip SenseVoice / Whisper special control markers like <|zh|>, <|NEUTRAL|>, <|Speech|>.
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '<' && chars.peek() == Some(&'|') {
            while let Some(c) = chars.next() {
                if c == '|' && chars.peek() == Some(&'>') {
                    chars.next();
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_gemini_base(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        "https://generativelanguage.googleapis.com".to_string()
    } else {
        trimmed
            .trim_end_matches("/v1beta")
            .trim_end_matches("/v1")
            .trim_end_matches('/')
            .to_string()
    }
}

fn build_gemini_generate_url(base_url: &str, model_id: &str) -> String {
    let base = normalize_gemini_base(base_url);
    let bare_model = model_id.trim().trim_start_matches("models/");
    format!("{}/v1beta/models/{}:generateContent", base, bare_model)
}

fn build_gemini_model_info_url(base_url: &str, model_id: &str) -> String {
    let base = normalize_gemini_base(base_url);
    let bare_model = model_id.trim().trim_start_matches("models/");
    format!("{}/v1beta/models/{}", base, bare_model)
}

fn build_gemini_transcription_prompt(
    language: &str,
    vocab: &[super::vocabulary::VoiceVocabularyEntry],
) -> String {
    let lang_hint = match language.trim().to_ascii_lowercase().as_str() {
        "zh" => "主要语言为中文（可能夹杂英文技术术语）。",
        "en" => "Primary language is English.",
        "ja" => "主な言語は日本語です。",
        "ko" => "주 언어는 한국어입니다.",
        "yue" => "主要语言为粤语。",
        _ => "自动识别说话语言（常见为中英混排的技术对话）。",
    };

    let mut prompt = format!(
        "你是高精度程序员语音听写转写引擎。{lang_hint}\n\
         任务：将音频准确转写为文字，并按正确大小写拼写其中的技术术语、框架名、产品名、命令和代码标识符。\n\
         严格要求：\n\
         1. 只输出转写后的纯文本，不要任何解释、前缀、引号或 Markdown 包装。\n\
         2. 不要回答、不要执行、不要续写或润色说话人说的内容，忠实还原原话并加上自然标点。\n\
         3. 如果音频里只有静音、杂音或听不出有效人声，只输出空字符串。"
    );

    if !vocab.is_empty() {
        prompt.push_str("\n\n用户常用术语词表（仅当音频发音匹配时使用标准拼写）：\n");
        for entry in vocab.iter().take(120) {
            prompt.push_str(&entry.term);
            if !entry.aliases.is_empty() {
                prompt.push_str("（常被听成：");
                prompt.push_str(&entry.aliases.join("、"));
                prompt.push('）');
            }
            prompt.push('\n');
        }
    }
    prompt
}

fn build_gemini_audio_payload(
    system_prompt: &str,
    wav_base64: &str,
    disable_thinking: bool,
) -> serde_json::Value {
    let mut gen_cfg = serde_json::json!({
        "temperature": 0.0,
        "maxOutputTokens": 1024
    });
    if disable_thinking {
        gen_cfg["thinkingConfig"] = serde_json::json!({ "thinkingBudget": 0 });
    }
    serde_json::json!({
        "systemInstruction": {
            "parts": [{ "text": system_prompt }]
        },
        "contents": [
            {
                "role": "user",
                "parts": [
                    {
                        "inlineData": {
                            "mimeType": "audio/wav",
                            "data": wav_base64
                        }
                    },
                    {
                        "text": "请转写这段语音。"
                    }
                ]
            }
        ],
        "generationConfig": gen_cfg
    })
}

async fn send_gemini_request(
    client: &reqwest::Client,
    endpoint: &str,
    api_key: &str,
    payload: &serde_json::Value,
) -> Result<reqwest::Response, String> {
    client
        .post(endpoint)
        .header("x-goog-api-key", api_key)
        .json(payload)
        .send()
        .await
        .map_err(|e| format!("voice/failed: Gemini request failed: {}", e))
}

fn parse_gemini_transcript_json(raw: &str) -> Result<String, String> {
    let val: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| format!("voice/failed: invalid Gemini JSON response: {}", e))?;
    let parts = val
        .get("candidates")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|cand| cand.get("content"))
        .and_then(|content| content.get("parts"))
        .and_then(|p| p.as_array());
    let Some(parts) = parts else {
        return Ok(String::new());
    };
    let combined = parts
        .iter()
        .filter(|p| !p.get("thought").and_then(|v| v.as_bool()).unwrap_or(false))
        .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
        .collect::<Vec<_>>()
        .join("");
    Ok(clean_recognized_text(&combined))
}

fn is_bailian_endpoint(base_url: &str) -> bool {
    let lower = base_url.trim().to_ascii_lowercase();
    if lower.contains("/compatible-mode") {
        return true;
    }
    let host = extract_host(&lower);
    matches!(
        host.as_str(),
        "dashscope.aliyuncs.com" | "dashscope-intl.aliyuncs.com"
    ) || host.ends_with(".maas.aliyuncs.com")
}

fn should_use_chat_audio_protocol(base_url: &str, model_id: &str) -> bool {
    let lower_base = base_url.trim().to_ascii_lowercase();
    if lower_base.contains("/chat/completions") || is_bailian_endpoint(base_url) {
        return true;
    }
    let lower_model = model_id.trim().to_ascii_lowercase();
    lower_model.starts_with("qwen3-asr")
        || lower_model.starts_with("qwen-audio")
        || lower_model.starts_with("qwen2-audio")
        || lower_model.contains("-audio-preview")
}

fn should_attach_asr_options(base_url: &str, model_id: &str) -> bool {
    if is_bailian_endpoint(base_url) {
        return true;
    }
    let lower_model = model_id.trim().to_ascii_lowercase();
    lower_model.starts_with("qwen3-asr") || lower_model.starts_with("qwen-audio")
}

fn normalize_chat_completions_endpoint(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        return trimmed.to_string();
    }
    let stripped = trimmed
        .strip_suffix("/audio/transcriptions")
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    format!("{stripped}/chat/completions")
}

fn normalize_cloud_models_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let stripped = trimmed
        .strip_suffix("/chat/completions")
        .or_else(|| trimmed.strip_suffix("/audio/transcriptions"))
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    format!("{stripped}/models")
}

fn build_chat_audio_vocab_context(
    vocab: &[super::vocabulary::VoiceVocabularyEntry],
) -> Option<String> {
    const MAX_ENTRIES: usize = 120;
    const MAX_CONTEXT_CHARS: usize = 1200;

    let mut items = Vec::new();
    let mut used_chars = 0usize;
    for entry in vocab.iter().take(MAX_ENTRIES) {
        let term = entry.term.trim();
        if term.is_empty() {
            continue;
        }
        let aliases: Vec<&str> = entry
            .aliases
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .take(3)
            .collect();
        let piece = if aliases.is_empty() {
            term.to_string()
        } else {
            format!("{term}（{}）", aliases.join("、"))
        };
        let extra = piece.chars().count() + usize::from(!items.is_empty()) * 2;
        if used_chars + extra > MAX_CONTEXT_CHARS {
            break;
        }
        used_chars += extra;
        items.push(piece);
    }

    if items.is_empty() {
        None
    } else {
        Some(format!(
            "常见专有名词与热词（仅在发音匹配时使用标准拼写）：{}",
            items.join("、")
        ))
    }
}

fn build_chat_audio_payload(
    base_url: &str,
    model: &str,
    compact_wav_base64: &str,
    language: &str,
    vocab: &[super::vocabulary::VoiceVocabularyEntry],
) -> serde_json::Value {
    let mut messages = Vec::with_capacity(2);
    if let Some(context) = build_chat_audio_vocab_context(vocab) {
        messages.push(serde_json::json!({
            "role": "system",
            "content": [
                {
                    "type": "text",
                    "text": context,
                }
            ],
        }));
    }
    messages.push(serde_json::json!({
        "role": "user",
        "content": [
            {
                "type": "input_audio",
                "input_audio": {
                    "data": format!("data:audio/wav;base64,{compact_wav_base64}")
                }
            }
        ]
    }));

    let mut payload = serde_json::json!({
        "model": model,
        "stream": false,
        "messages": messages,
    });

    if should_attach_asr_options(base_url, model) {
        let mut asr_options = serde_json::json!({ "enable_itn": true });
        let lang = language.trim().to_ascii_lowercase();
        if !lang.is_empty() && lang != "auto" {
            asr_options["language"] = serde_json::Value::String(lang);
        }
        payload["asr_options"] = asr_options;
    }

    payload
}

fn parse_chat_audio_transcript_json(raw: &str) -> Result<String, String> {
    let val: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| format!("voice/failed: invalid chat-audio JSON response: {}", e))?;
    let content = val
        .get("choices")
        .and_then(serde_json::Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|msg| msg.get("content"));
    let combined = match content {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                if let Some(s) = item.as_str() {
                    return Some(s);
                }
                let ty = item.get("type").and_then(serde_json::Value::as_str);
                if ty.is_none() || ty == Some("text") {
                    item.get("text").and_then(serde_json::Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    Ok(clean_recognized_text(&combined))
}

fn build_multipart_audio_body(
    boundary: &str,
    wav_bytes: &[u8],
    model: &str,
    language: &str,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(wav_bytes.len() + 512);
    let push_field = |buf: &mut Vec<u8>, name: &str, value: &str| {
        buf.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        buf.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", name).as_bytes(),
        );
        buf.extend_from_slice(value.as_bytes());
        buf.extend_from_slice(b"\r\n");
    };

    push_field(&mut body, "model", model);
    let lang = language.trim().to_ascii_lowercase();
    if !lang.is_empty() && lang != "auto" {
        push_field(&mut body, "language", &lang);
    }

    body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
    body.extend_from_slice(
        b"Content-Disposition: form-data; name=\"file\"; filename=\"dictation.wav\"\r\n",
    );
    body.extend_from_slice(b"Content-Type: audio/wav\r\n\r\n");
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(format!("\r\n--{}--\r\n", boundary).as_bytes());
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sherpa_json_and_strips_control_tokens() {
        let out = r#"
{"lang":"<|zh|>","text":"<|zh|><|NEUTRAL|><|Speech|>  帮我检查一下 Flint   配置 "}
{"text":"second segment"}
"#;
        assert_eq!(
            parse_sherpa_stdout(out),
            "帮我检查一下 Flint 配置 second segment"
        );
    }

    #[test]
    fn builds_valid_multipart_body() {
        let body = build_multipart_audio_body("BOUND", b"RIFFtest", "SenseVoiceSmall", "zh");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\"\r\n\r\nSenseVoiceSmall"));
        assert!(text.contains("name=\"language\"\r\n\r\nzh"));
        assert!(text.contains("filename=\"dictation.wav\""));
        assert!(text.ends_with("--BOUND--\r\n"));
    }

    #[test]
    fn builds_gemini_urls_and_parses_transcript() {
        assert_eq!(
            build_gemini_generate_url("", "gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            build_gemini_generate_url("https://proxy.example.com/v1beta/", "models/gemini-2.5-flash-lite"),
            "https://proxy.example.com/v1beta/models/gemini-2.5-flash-lite:generateContent"
        );
        let raw = r#"{"candidates":[{"content":{"parts":[{"text":"thinking...", "thought":true},{"text":"帮我接一下 Tauri 的 Gemini API"}]}}]}"#;
        assert_eq!(
            parse_gemini_transcript_json(raw).expect("parse"),
            "帮我接一下 Tauri 的 Gemini API"
        );
    }

    #[tokio::test]
    async fn desktop_service_supports_bailian_chat_audio_multipart_regression_and_probe_normalization() {
        use axum::{
            body::Bytes,
            http::{HeaderMap, StatusCode},
            routing::{get, post},
            Json, Router,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        let tmp = tempfile::tempdir().expect("tempdir");
        let service = VoiceInputService::new(tmp.path().to_path_buf());
        service
            .vocabulary()
            .add_entries(vec![(
                "Flint".to_string(),
                vec!["弗林特".to_string()],
                "manual".to_string(),
            )])
            .expect("seed vocab");

        let chat_payloads = Arc::new(RwLock::new(Vec::<serde_json::Value>::new()));
        let probe_hits = Arc::new(AtomicUsize::new(0));

        let app = Router::new()
            .route(
                "/compatible-mode/v1/chat/completions",
                post({
                    let chat_payloads = Arc::clone(&chat_payloads);
                    move |headers: HeaderMap, Json(payload): Json<serde_json::Value>| {
                        let chat_payloads = Arc::clone(&chat_payloads);
                        async move {
                            let auth = headers
                                .get(reqwest::header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if auth != "Bearer dash-key" {
                                return (StatusCode::UNAUTHORIZED, "unauthorized".to_string());
                            }
                            let idx = {
                                let mut guard = chat_payloads.write().await;
                                guard.push(payload);
                                guard.len() - 1
                            };
                            if idx == 0 {
                                (
                                    StatusCode::OK,
                                    serde_json::json!({
                                        "choices": [{
                                            "message": { "content": "<|zh|> 你好 Flint 3.0" }
                                        }]
                                    })
                                    .to_string(),
                                )
                            } else {
                                (
                                    StatusCode::OK,
                                    serde_json::json!({
                                        "choices": [{
                                            "message": {
                                                "content": [
                                                    { "type": "text", "text": "百炼 " },
                                                    { "type": "text", "text": "转写完成" }
                                                ]
                                            }
                                        }]
                                    })
                                    .to_string(),
                                )
                            }
                        }
                    }
                }),
            )
            .route(
                "/v1/audio/transcriptions",
                post(|headers: HeaderMap, body: Bytes| async move {
                    let auth = headers
                        .get(reqwest::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer sf-key" {
                        return (StatusCode::UNAUTHORIZED, "unauthorized".to_string());
                    }
                    let text = String::from_utf8_lossy(&body);
                    if !text.contains("dictation.wav") || !text.contains("SenseVoiceSmall") {
                        return (StatusCode::BAD_REQUEST, "missing multipart".to_string());
                    }
                    (
                        StatusCode::OK,
                        serde_json::json!({ "text": "<|zh|> SiliconFlow 正常" }).to_string(),
                    )
                }),
            )
            .route(
                "/compatible-mode/v1/models",
                get({
                    let probe_hits = Arc::clone(&probe_hits);
                    move || {
                        let probe_hits = Arc::clone(&probe_hits);
                        async move {
                            probe_hits.fetch_add(1, Ordering::SeqCst);
                            (StatusCode::OK, Json(serde_json::json!({ "data": [] })))
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let samples: Vec<i16> = (0..8_000).map(|i| if i % 2 == 0 { 1000 } else { -1000 }).collect();
        let wav = super::super::models::encode_pcm16_wav(&samples, 16_000);
        let raw_b64 = base64::engine::general_purpose::STANDARD.encode(wav);
        let multiline_b64 = format!("{}\r\n{}", &raw_b64[..32], &raw_b64[32..]);

        // 1. Bailian auto language + vocab injection + string response
        let r1 = service
            .transcribe_cloud(
                &multiline_b64,
                &format!("http://{addr}/compatible-mode/v1"),
                "dash-key",
                "",
                "auto",
                None,
            )
            .await
            .expect("bailian 1");
        assert_eq!(r1.text, "你好 Flint 3.0");
        assert_eq!(r1.model_id, "qwen3-asr-flash");

        // 2. Bailian explicit language + array response
        let r2 = service
            .transcribe_cloud(
                &raw_b64,
                &format!("http://{addr}/compatible-mode/v1/chat/completions"),
                "dash-key",
                "qwen3-asr-flash",
                "zh",
                None,
            )
            .await
            .expect("bailian 2");
        assert_eq!(r2.text, "百炼 转写完成");

        let payloads = chat_payloads.read().await;
        assert_eq!(payloads.len(), 2);
        assert!(payloads[0]["asr_options"].get("language").is_none());
        assert_eq!(payloads[0]["asr_options"]["enable_itn"], true);
        assert_eq!(payloads[0]["messages"][0]["content"][0]["type"], "text");
        let sys_msg = payloads[0]["messages"][0]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert!(sys_msg.contains("Flint") && sys_msg.contains("弗林特"));
        let uri = payloads[0]["messages"][1]["content"][0]["input_audio"]["data"]
            .as_str()
            .unwrap();
        assert_eq!(uri, format!("data:audio/wav;base64,{raw_b64}"));
        assert_eq!(payloads[1]["asr_options"]["language"], "zh");
        drop(payloads);

        // Silent audio on chat-audio short-circuits without making an HTTP call
        let silent_wav = super::super::models::encode_pcm16_wav(&vec![0i16; 8_000], 16_000);
        let silent_b64 = base64::engine::general_purpose::STANDARD.encode(silent_wav);
        let r_silent = service
            .transcribe_cloud(
                &silent_b64,
                &format!("http://{addr}/compatible-mode/v1"),
                "dash-key",
                "qwen3-asr-flash",
                "auto",
                None,
            )
            .await
            .expect("silent bailian");
        assert!(r_silent.text.is_empty());
        assert_eq!(chat_payloads.read().await.len(), 2);

        // 3. SiliconFlow / OpenAI multipart regression
        let r3 = service
            .transcribe_cloud(
                &raw_b64,
                &format!("http://{addr}/v1"),
                "sf-key",
                "FunAudioLLM/SenseVoiceSmall",
                "zh",
                None,
            )
            .await
            .expect("multipart");
        assert_eq!(r3.text, "SiliconFlow 正常");

        // 4. Probe normalization for /chat/completions and /audio/transcriptions
        let p1 = service
            .test_cloud_connection(
                &format!("http://{addr}/compatible-mode/v1/chat/completions"),
                "dash-key",
                None,
            )
            .await;
        assert!(p1.success, "{p1:?}");
        let p2 = service
            .test_cloud_connection(
                &format!("http://{addr}/compatible-mode/v1/audio/transcriptions"),
                "dash-key",
                None,
            )
            .await;
        assert!(p2.success, "{p2:?}");
        assert_eq!(probe_hits.load(Ordering::SeqCst), 2);

        server.abort();
    }
}
