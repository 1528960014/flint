//! Zero-Tauri real Voice Input runtime for `flint-daemon`.
//!
//! Aligns 1-to-1 with `src/apps/desktop/src/api/flint_voice_input/` without any
//! Tauri dependency:
//! - Pinned `sherpa-onnx` (`v2.0.3`) runtime & ONNX model catalog with SHA-256
//!   verification, HTTP `Range` resumable streaming download, official/mirror
//!   fallback, `CancellationToken` cancellation, and `flint://voice-preparation-progress`
//!   event broadcasts on [`DaemonEventBus`].
//! - Real local (`sherpa-onnx-offline`), OpenAI-compatible Cloud STT
//!   (`/audio/transcriptions`), and Google Gemini (`generateContent` inline WAV)
//!   transcription.
//! - Real HTTP connectivity/authentication probes for `flint_voice_test_cloud`.

use base64::Engine as _;
use futures_util::StreamExt;
use log::{info, warn};
use openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider;
use openbitfun_core::util::process_manager;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tar::Archive;
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::config::ConfigStore;
use crate::DaemonEventBus;

pub const VOICE_PREPARATION_PROGRESS_EVENT: &str = "flint://voice-preparation-progress";
pub const SHERPA_VERSION: &str = "v2.0.3";
pub const VOICE_SAMPLE_RATE: u32 = 16_000;
pub const MAX_AUDIO_SECONDS: f64 = 300.0;
pub const MAX_AUDIO_BYTES: usize = 12 * 1024 * 1024;
const LOCAL_RECOGNITION_TIMEOUT: Duration = Duration::from_secs(90);

// ============================================================================
// Pinned Model Catalog & WAV Helpers (1:1 with flint_voice_input/models.rs)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocalModelEngine {
    SenseVoice,
    FunAsrNano,
    Qwen3Asr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VoiceDownloadSource {
    Auto,
    Official,
    Mirror,
}

impl VoiceDownloadSource {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "official" => Self::Official,
            "mirror" => Self::Mirror,
            _ => Self::Auto,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ModelFileSpec {
    pub relative_path: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
    pub hf_repo: &'static str,
    pub hf_rev: &'static str,
}

impl ModelFileSpec {
    pub fn urls(&self, source: VoiceDownloadSource) -> Vec<String> {
        let official = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            self.hf_repo, self.hf_rev, self.relative_path
        );
        let mirror = format!(
            "https://hf-mirror.com/{}/resolve/{}/{}",
            self.hf_repo, self.hf_rev, self.relative_path
        );
        match source {
            VoiceDownloadSource::Official => vec![official],
            VoiceDownloadSource::Mirror => vec![mirror],
            VoiceDownloadSource::Auto => vec![mirror, official],
        }
    }
}

#[derive(Debug, Clone)]
pub struct RuntimeArchiveSpec {
    pub platform_id: &'static str,
    pub archive_name: &'static str,
    pub expected_bytes: u64,
    pub binary_name: &'static str,
}

impl RuntimeArchiveSpec {
    pub fn urls(&self, source: VoiceDownloadSource) -> Vec<String> {
        let github = format!(
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/{}/{}",
            SHERPA_VERSION, self.archive_name
        );
        let mirror = format!("https://gh-proxy.org/{}", github);
        match source {
            VoiceDownloadSource::Official => vec![github],
            VoiceDownloadSource::Mirror => vec![mirror, github],
            VoiceDownloadSource::Auto => vec![github, mirror],
        }
    }
}

#[derive(Debug, Clone)]
pub struct LocalModelSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub dir_name: &'static str,
    pub engine: LocalModelEngine,
    pub languages: &'static [&'static str],
    pub ram_hint: &'static str,
    pub description: &'static str,
    pub recommended: bool,
    pub threads: usize,
    pub max_segment_seconds: Option<f64>,
    pub files: &'static [ModelFileSpec],
}

impl LocalModelSpec {
    pub fn model_bytes(&self) -> u64 {
        self.files.iter().map(|f| f.bytes).sum()
    }
}

const SENSEVOICE_REPO: &str = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
const SENSEVOICE_REV: &str = "2365baeacb507f821a0c8120fcee3d484dba7a07";

const FUNASR_NANO_REPO: &str = "csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30";
const FUNASR_NANO_REV: &str = "6f16bd378457e13f36ccf3910df9017f96c346fb";

const QWEN3_ASR_REPO: &str = "csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25";
const QWEN3_ASR_REV: &str = "68818b2313fe77bd06f6a7c5068ff3ef59d02b8a";

const QWEN_MERGES_BYTES: u64 = 1_671_853;
const QWEN_MERGES_SHA256: &str =
    "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5";
const QWEN_VOCAB_BYTES: u64 = 2_776_833;
const QWEN_VOCAB_SHA256: &str =
    "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910";

const SENSEVOICE_FILES: &[ModelFileSpec] = &[
    ModelFileSpec {
        relative_path: "model.int8.onnx",
        bytes: 239_233_841,
        sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
        hf_repo: SENSEVOICE_REPO,
        hf_rev: SENSEVOICE_REV,
    },
    ModelFileSpec {
        relative_path: "tokens.txt",
        bytes: 315_894,
        sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc",
        hf_repo: SENSEVOICE_REPO,
        hf_rev: SENSEVOICE_REV,
    },
];

const FUNASR_NANO_FILES: &[ModelFileSpec] = &[
    ModelFileSpec {
        relative_path: "encoder_adaptor.int8.onnx",
        bytes: 237_792_748,
        sha256: "f36dea2e30fbc33b5db1d7a7265cc976c5e5586c77b042d5adb1ad27c72db422",
        hf_repo: FUNASR_NANO_REPO,
        hf_rev: FUNASR_NANO_REV,
    },
    ModelFileSpec {
        relative_path: "llm.int8.onnx",
        bytes: 600_356_593,
        sha256: "dfbf9aa3be41bccc257587f151e15c63fbe1b549f2b517f5ccd5bdce3bf4322a",
        hf_repo: FUNASR_NANO_REPO,
        hf_rev: FUNASR_NANO_REV,
    },
    ModelFileSpec {
        relative_path: "embedding.int8.onnx",
        bytes: 155_584_380,
        sha256: "95e61cd0c9c3b9543339a4cf973c95c116815e745ccc1e0285cbd81f76d18644",
        hf_repo: FUNASR_NANO_REPO,
        hf_rev: FUNASR_NANO_REV,
    },
    ModelFileSpec {
        relative_path: "Qwen3-0.6B/merges.txt",
        bytes: QWEN_MERGES_BYTES,
        sha256: QWEN_MERGES_SHA256,
        hf_repo: FUNASR_NANO_REPO,
        hf_rev: FUNASR_NANO_REV,
    },
    ModelFileSpec {
        relative_path: "Qwen3-0.6B/tokenizer.json",
        bytes: 11_422_654,
        sha256: "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4",
        hf_repo: FUNASR_NANO_REPO,
        hf_rev: FUNASR_NANO_REV,
    },
    ModelFileSpec {
        relative_path: "Qwen3-0.6B/vocab.json",
        bytes: QWEN_VOCAB_BYTES,
        sha256: QWEN_VOCAB_SHA256,
        hf_repo: FUNASR_NANO_REPO,
        hf_rev: FUNASR_NANO_REV,
    },
];

const QWEN3_ASR_FILES: &[ModelFileSpec] = &[
    ModelFileSpec {
        relative_path: "conv_frontend.onnx",
        bytes: 44_148_281,
        sha256: "d22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e",
        hf_repo: QWEN3_ASR_REPO,
        hf_rev: QWEN3_ASR_REV,
    },
    ModelFileSpec {
        relative_path: "encoder.int8.onnx",
        bytes: 182_491_662,
        sha256: "60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9",
        hf_repo: QWEN3_ASR_REPO,
        hf_rev: QWEN3_ASR_REV,
    },
    ModelFileSpec {
        relative_path: "decoder.int8.onnx",
        bytes: 755_914_231,
        sha256: "4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771",
        hf_repo: QWEN3_ASR_REPO,
        hf_rev: QWEN3_ASR_REV,
    },
    ModelFileSpec {
        relative_path: "tokenizer/merges.txt",
        bytes: QWEN_MERGES_BYTES,
        sha256: QWEN_MERGES_SHA256,
        hf_repo: QWEN3_ASR_REPO,
        hf_rev: QWEN3_ASR_REV,
    },
    ModelFileSpec {
        relative_path: "tokenizer/tokenizer_config.json",
        bytes: 12_487,
        sha256: "4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c",
        hf_repo: QWEN3_ASR_REPO,
        hf_rev: QWEN3_ASR_REV,
    },
    ModelFileSpec {
        relative_path: "tokenizer/vocab.json",
        bytes: QWEN_VOCAB_BYTES,
        sha256: QWEN_VOCAB_SHA256,
        hf_repo: QWEN3_ASR_REPO,
        hf_rev: QWEN3_ASR_REV,
    },
];

pub const LOCAL_MODELS: &[LocalModelSpec] = &[
    LocalModelSpec {
        id: "sensevoice-small-int8",
        name: "SenseVoice Small (INT8)",
        dir_name: "sensevoice-small-int8",
        engine: LocalModelEngine::SenseVoice,
        languages: &["auto", "zh", "en", "ja", "ko", "yue"],
        ram_hint: "~350 MB",
        description: "Fast CTC multilingual model (ZH/EN/JA/KO/YUE), ideal default for dictation.",
        recommended: true,
        threads: 2,
        max_segment_seconds: None,
        files: SENSEVOICE_FILES,
    },
    LocalModelSpec {
        id: "funasr-nano-int8",
        name: "Fun-ASR-Nano (INT8)",
        dir_name: "funasr-nano-int8",
        engine: LocalModelEngine::FunAsrNano,
        languages: &["auto"],
        ram_hint: "~2.2 GB",
        description: "LLM-backed ASR with strong mixed Chinese/English technical term accuracy.",
        recommended: false,
        threads: 4,
        max_segment_seconds: Some(18.0),
        files: FUNASR_NANO_FILES,
    },
    LocalModelSpec {
        id: "qwen3-asr-0.6b-int8",
        name: "Qwen3-ASR 0.6B (INT8)",
        dir_name: "qwen3-asr-0.6b-int8",
        engine: LocalModelEngine::Qwen3Asr,
        languages: &["auto"],
        ram_hint: "~2.7 GB",
        description: "High-accuracy multilingual LLM ASR with strong punctuation and long-form stability.",
        recommended: false,
        threads: 4,
        max_segment_seconds: Some(22.0),
        files: QWEN3_ASR_FILES,
    },
];

pub fn find_local_model(model_id: &str) -> Option<&'static LocalModelSpec> {
    LOCAL_MODELS.iter().find(|m| m.id == model_id)
}

pub fn current_runtime_archive() -> Option<RuntimeArchiveSpec> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some(RuntimeArchiveSpec {
            platform_id: "win-x64",
            archive_name: "sherpa-onnx-v2.0.3-win-x64-shared-MT-MinSizeRel-no-tts.tar.bz2",
            expected_bytes: 27_350_358,
            binary_name: "sherpa-onnx-offline.exe",
        })
    }
    #[cfg(target_os = "macos")]
    {
        Some(RuntimeArchiveSpec {
            platform_id: "osx-universal2",
            archive_name: "sherpa-onnx-v2.0.3-osx-universal2-shared-no-tts.tar.bz2",
            expected_bytes: 43_399_439,
            binary_name: "sherpa-onnx-offline",
        })
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some(RuntimeArchiveSpec {
            platform_id: "linux-x64",
            archive_name: "sherpa-onnx-v2.0.3-linux-x64-shared-no-tts.tar.bz2",
            expected_bytes: 27_264_882,
            binary_name: "sherpa-onnx-offline",
        })
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some(RuntimeArchiveSpec {
            platform_id: "linux-aarch64",
            archive_name: "sherpa-onnx-v2.0.3-linux-aarch64-shared-cpu.tar.bz2",
            expected_bytes: 29_516_176,
            binary_name: "sherpa-onnx-offline",
        })
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        target_os = "macos",
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64")
    )))]
    {
        None
    }
}

pub fn runtime_binary_path(runtime_dir: &Path, binary_name: &str) -> PathBuf {
    let direct = runtime_dir.join("bin").join(binary_name);
    if direct.is_file() {
        return direct;
    }
    let root = runtime_dir.join(binary_name);
    if root.is_file() {
        return root;
    }
    direct
}

#[derive(Debug, Clone)]
pub struct ParsedWav {
    pub sample_rate: u32,
    pub channels: u16,
    pub samples: Vec<i16>,
}

impl ParsedWav {
    pub fn duration_seconds(&self) -> f64 {
        if self.sample_rate == 0 || self.channels == 0 {
            return 0.0;
        }
        self.samples.len() as f64 / (self.sample_rate as f64 * self.channels as f64)
    }
}

/// Validates and parses a standard PCM16 RIFF/WAVE buffer.
pub fn parse_pcm16_wav(bytes: &[u8]) -> Result<ParsedWav, String> {
    if bytes.len() < 44 {
        return Err("Audio payload is too short to be a valid WAV file".to_string());
    }
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err(format!(
            "Audio payload exceeds maximum size ({} bytes)",
            MAX_AUDIO_BYTES
        ));
    }
    if &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("Audio payload is not a RIFF/WAVE container".to_string());
    }

    let mut offset = 12usize;
    let mut audio_format: Option<u16> = None;
    let mut channels: Option<u16> = None;
    let mut sample_rate: Option<u32> = None;
    let mut bits_per_sample: Option<u16> = None;
    let mut data_slice: Option<&[u8]> = None;

    while offset + 8 <= bytes.len() {
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        offset += 8;
        let end = offset.saturating_add(chunk_size).min(bytes.len());
        let chunk_data = &bytes[offset..end];

        if chunk_id == b"fmt " && chunk_data.len() >= 16 {
            audio_format = Some(u16::from_le_bytes([chunk_data[0], chunk_data[1]]));
            channels = Some(u16::from_le_bytes([chunk_data[2], chunk_data[3]]));
            sample_rate = Some(u32::from_le_bytes([
                chunk_data[4],
                chunk_data[5],
                chunk_data[6],
                chunk_data[7],
            ]));
            bits_per_sample = Some(u16::from_le_bytes([chunk_data[14], chunk_data[15]]));
        } else if chunk_id == b"data" {
            data_slice = Some(chunk_data);
            break;
        }

        // Chunks are word-aligned (padded to even byte boundary).
        offset = end + (chunk_size % 2);
    }

    if audio_format != Some(1) {
        return Err("Only uncompressed PCM WAV audio is supported".to_string());
    }
    if bits_per_sample != Some(16) {
        return Err("Only 16-bit PCM WAV audio is supported".to_string());
    }
    let ch = channels.ok_or_else(|| "WAV file missing channel count".to_string())?;
    let sr = sample_rate.ok_or_else(|| "WAV file missing sample rate".to_string())?;
    if ch == 0 || sr == 0 {
        return Err("WAV file has invalid audio parameters".to_string());
    }
    let pcm = data_slice.ok_or_else(|| "WAV file missing data chunk".to_string())?;
    let sample_count = pcm.len() / 2;
    let mut samples = Vec::with_capacity(sample_count);
    for pair in pcm.chunks_exact(2) {
        samples.push(i16::from_le_bytes([pair[0], pair[1]]));
    }

    let parsed = ParsedWav {
        sample_rate: sr,
        channels: ch,
        samples,
    };
    if parsed.duration_seconds() > MAX_AUDIO_SECONDS {
        return Err(format!(
            "Audio duration exceeds maximum limit of {} seconds",
            MAX_AUDIO_SECONDS as u32
        ));
    }
    Ok(parsed)
}

/// Encodes mono PCM16 samples into a standard WAV byte buffer.
pub fn encode_pcm16_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36u32.saturating_add(data_bytes);
    let byte_rate = sample_rate.saturating_mul(2);
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// Splits long mono audio at low-energy pauses so LLM-based ASR models stay inside KV cache limits.
pub fn split_wav_for_max_segment(parsed: &ParsedWav, max_segment_seconds: f64) -> Vec<Vec<u8>> {
    let max_samples = ((max_segment_seconds * parsed.sample_rate as f64) as usize).max(1600);
    if parsed.samples.len() <= max_samples || parsed.channels != 1 {
        return vec![encode_pcm16_wav(&parsed.samples, parsed.sample_rate)];
    }

    let search_window = (parsed.sample_rate as usize * 3).min(max_samples / 2);
    let frame_len = (parsed.sample_rate as usize / 20).max(160); // 50 ms frame
    let mut segments = Vec::new();
    let mut start = 0usize;

    while start < parsed.samples.len() {
        let remaining = parsed.samples.len() - start;
        if remaining <= max_samples {
            segments.push(encode_pcm16_wav(
                &parsed.samples[start..],
                parsed.sample_rate,
            ));
            break;
        }
        let hard_end = start + max_samples;
        let search_start = hard_end.saturating_sub(search_window).max(start + frame_len);
        let mut best_cut = hard_end;
        let mut best_energy = f64::MAX;

        let mut pos = search_start;
        while pos + frame_len <= hard_end {
            let energy: f64 = parsed.samples[pos..pos + frame_len]
                .iter()
                .map(|&s| {
                    let v = s as f64;
                    v * v
                })
                .sum::<f64>()
                / frame_len as f64;
            if energy < best_energy {
                best_energy = energy;
                best_cut = pos + frame_len / 2;
            }
            pos += frame_len / 2;
        }

        segments.push(encode_pcm16_wav(
            &parsed.samples[start..best_cut],
            parsed.sample_rate,
        ));
        start = best_cut;
    }

    segments
}

// ============================================================================
// Wire DTOs (1:1 with VoiceInputAPI.ts and flint_voice_input/service.rs)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePreparationState {
    pub phase: String, // "unprepared" | "downloading" | "verifying" | "ready" | "failed" | "cancelled"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>, // "runtime" | "model" | "verify"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    pub completed_bytes: u64,
    pub total_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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

#[derive(Debug, Clone)]
pub struct VoiceVocabTerm {
    pub term: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ResolvedVoiceConfig {
    pub provider: String,
    pub model_id: String,
    pub default_language: String,
    pub download_source: String,
    pub cloud_base_url: String,
    pub cloud_api_key: String,
    pub cloud_model_id: String,
    pub gemini_base_url: Option<String>,
    pub gemini_api_key: Option<String>,
    pub gemini_model_id: Option<String>,
    pub proxy_url: Option<String>,
    pub proxy_username: Option<String>,
    pub proxy_password: Option<String>,
}

impl ResolvedVoiceConfig {
    pub(crate) fn proxy_auth(&self) -> Option<(String, String)> {
        let user = self.proxy_username.as_deref().unwrap_or("");
        let pass = self.proxy_password.as_deref().unwrap_or("");
        if user.is_empty() && pass.is_empty() {
            None
        } else {
            Some((user.to_string(), pass.to_string()))
        }
    }
}

impl Default for ResolvedVoiceConfig {
    fn default() -> Self {
        Self {
            provider: "local".to_string(),
            model_id: "sensevoice-small-int8".to_string(),
            default_language: "auto".to_string(),
            download_source: "auto".to_string(),
            cloud_base_url: "https://api.siliconflow.cn/v1".to_string(),
            cloud_api_key: String::new(),
            cloud_model_id: "FunAudioLLM/SenseVoiceSmall".to_string(),
            gemini_base_url: None,
            gemini_api_key: None,
            gemini_model_id: None,
            proxy_url: None,
            proxy_username: None,
            proxy_password: None,
        }
    }
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create temporary audio directory: {e}"))?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

// ============================================================================
// DaemonVoiceInputRuntime
// ============================================================================

/// Zero-Tauri real voice runtime shared across `flint_voice_*` RPC commands.
pub struct DaemonVoiceInputRuntime {
    voice_root: PathBuf,
    legacy_voice_root: Option<PathBuf>,
    config_store: Arc<ConfigStore>,
    progress: Arc<RwLock<HashMap<String, VoicePreparationState>>>,
    tasks: Arc<RwLock<HashMap<String, CancellationToken>>>,
}

impl DaemonVoiceInputRuntime {
    pub fn new(
        user_data_dir: PathBuf,
        legacy_voice_root: Option<PathBuf>,
        config_store: Arc<ConfigStore>,
    ) -> Self {
        let voice_root = user_data_dir.join("voice-input");
        Self {
            voice_root,
            legacy_voice_root,
            config_store,
            progress: Arc::new(RwLock::new(HashMap::new())),
            tasks: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn voice_root(&self) -> &Path {
        &self.voice_root
    }

    fn runtime_dir(&self) -> PathBuf {
        self.voice_root.join("runtime").join(SHERPA_VERSION)
    }

    fn model_dir(&self, spec: &LocalModelSpec) -> PathBuf {
        self.voice_root.join("models").join(spec.dir_name)
    }

    fn resolve_runtime_dir_and_binary(&self, rt: &RuntimeArchiveSpec) -> Option<(PathBuf, PathBuf)> {
        let primary_dir = self.runtime_dir();
        let primary_bin = runtime_binary_path(&primary_dir, rt.binary_name);
        if primary_bin.is_file() {
            return Some((primary_dir, primary_bin));
        }
        if let Some(legacy_root) = &self.legacy_voice_root {
            for candidate_dir in [
                legacy_root.join("runtime").join(SHERPA_VERSION),
                legacy_root.join("runtime"),
            ] {
                let bin = runtime_binary_path(&candidate_dir, rt.binary_name);
                if bin.is_file() {
                    return Some((candidate_dir, bin));
                }
            }
        }
        None
    }

    fn is_runtime_ready(&self) -> bool {
        let Some(rt) = current_runtime_archive() else {
            return false;
        };
        self.resolve_runtime_dir_and_binary(&rt).is_some()
    }

    fn is_model_files_ready_in(&self, dir: &Path, spec: &LocalModelSpec) -> bool {
        spec.files.iter().all(|f| {
            let p = dir.join(f.relative_path);
            std::fs::metadata(&p)
                .map(|m| m.is_file() && m.len() == f.bytes)
                .unwrap_or(false)
        })
    }

    fn resolve_ready_model_dir(&self, spec: &LocalModelSpec) -> Option<PathBuf> {
        let primary = self.model_dir(spec);
        if self.is_model_files_ready_in(&primary, spec) {
            return Some(primary);
        }
        if let Some(legacy_root) = &self.legacy_voice_root {
            let legacy = legacy_root.join("models").join(spec.dir_name);
            if self.is_model_files_ready_in(&legacy, spec) {
                return Some(legacy);
            }
        }
        None
    }

    fn is_model_files_ready(&self, spec: &LocalModelSpec) -> bool {
        self.resolve_ready_model_dir(spec).is_some()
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

    pub async fn resolve_voice_config(&self) -> ResolvedVoiceConfig {
        let root = self.config_store.get_all().await;
        parse_resolved_voice_config(&root)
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
        download_source_override: Option<&str>,
        events: DaemonEventBus,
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
            self.set_and_emit_progress(spec.id, ready.clone(), &events)
                .await;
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

        let resolved_cfg = self.resolve_voice_config().await;
        let source_str = download_source_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(resolved_cfg.download_source.as_str());
        let source = VoiceDownloadSource::parse(source_str);
        let proxy_url = resolved_cfg.proxy_url.clone();
        let proxy_auth = resolved_cfg.proxy_auth();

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

        let cancel_token = CancellationToken::new();
        self.set_and_emit_progress(spec.id, initial.clone(), &events)
            .await;
        self.tasks
            .write()
            .await
            .insert(spec.id.to_string(), cancel_token.clone());

        let service = Arc::clone(self);
        tokio::spawn(async move {
            let result = service
                .run_prepare_task(
                    spec,
                    rt,
                    source,
                    proxy_url,
                    proxy_auth,
                    total_bytes,
                    cancel_token.clone(),
                    &events,
                )
                .await;
            service.tasks.write().await.remove(spec.id);
            match result {
                Ok(()) => {
                    info!("Voice model prepared successfully: model={}", spec.id);
                    service
                        .set_and_emit_progress(
                            spec.id,
                            VoicePreparationState {
                                phase: "ready".to_string(),
                                step: None,
                                resource: None,
                                completed_bytes: spec.model_bytes(),
                                total_bytes: spec.model_bytes(),
                                source: None,
                                error: None,
                            },
                            &events,
                        )
                        .await;
                }
                Err(err) if err == "cancelled" => {
                    info!("Voice model download cancelled: model={}", spec.id);
                    let on_disk = service
                        .partial_bytes_on_disk(spec, current_runtime_archive().as_ref());
                    service
                        .set_and_emit_progress(
                            spec.id,
                            VoicePreparationState {
                                phase: "cancelled".to_string(),
                                step: None,
                                resource: None,
                                completed_bytes: on_disk.min(total_bytes),
                                total_bytes,
                                source: None,
                                error: None,
                            },
                            &events,
                        )
                        .await;
                }
                Err(err) => {
                    warn!(
                        "Voice model preparation failed: model={}, error={}",
                        spec.id, err
                    );
                    let on_disk = service
                        .partial_bytes_on_disk(spec, current_runtime_archive().as_ref());
                    service
                        .set_and_emit_progress(
                            spec.id,
                            VoicePreparationState {
                                phase: "failed".to_string(),
                                step: None,
                                resource: None,
                                completed_bytes: on_disk.min(total_bytes),
                                total_bytes,
                                source: None,
                                error: Some(err),
                            },
                            &events,
                        )
                        .await;
                }
            }
        });

        Ok(initial)
    }

    pub async fn cancel_download(
        &self,
        model_id: &str,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        if let Some(token) = self.tasks.read().await.get(model_id) {
            token.cancel();
        }

        let rt = current_runtime_archive();
        let (completed_bytes, total_bytes) = if let Some(spec) = find_local_model(model_id) {
            let need_rt = !self.is_runtime_ready();
            let total = spec.model_bytes()
                + if need_rt {
                    rt.as_ref().map(|r| r.expected_bytes).unwrap_or(0)
                } else {
                    0
                };
            let on_disk = self.partial_bytes_on_disk(spec, rt.as_ref());
            (on_disk.min(total), total)
        } else {
            (0, 0)
        };

        // Update progress state immediately so UI reflects cancellation promptly,
        // preserving partial `.part` bytes on disk for resumable retries.
        let state = VoicePreparationState {
            phase: "cancelled".to_string(),
            step: None,
            resource: None,
            completed_bytes,
            total_bytes,
            source: None,
            error: None,
        };
        self.set_and_emit_progress(model_id, state, events).await;
        Ok(())
    }

    pub async fn remove_model(
        &self,
        model_id: &str,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let spec = find_local_model(model_id)
            .ok_or_else(|| format!("Unknown local voice model: {}", model_id))?;
        if let Some(token) = self.tasks.read().await.get(model_id) {
            token.cancel();
        }
        let dir = self.model_dir(spec);
        if dir.exists() {
            tokio::fs::remove_dir_all(&dir)
                .await
                .map_err(|e| format!("Failed to remove model directory: {}", e))?;
        }
        if let Some(legacy_root) = &self.legacy_voice_root {
            let legacy_dir = legacy_root.join("models").join(spec.dir_name);
            if legacy_dir.exists() {
                let _ = tokio::fs::remove_dir_all(&legacy_dir).await;
            }
        }
        self.progress.write().await.remove(model_id);
        let rt = current_runtime_archive();
        let total_bytes = spec.model_bytes()
            + if self.is_runtime_ready() {
                0
            } else {
                rt.as_ref().map(|r| r.expected_bytes).unwrap_or(0)
            };
        events.emit(
            VOICE_PREPARATION_PROGRESS_EVENT,
            json!({
                "modelId": model_id,
                "preparation": VoicePreparationState {
                    phase: "unprepared".to_string(),
                    step: None,
                    resource: None,
                    completed_bytes: 0,
                    total_bytes,
                    source: None,
                    error: None,
                }
            }),
        );
        Ok(())
    }

    pub async fn shutdown(&self) {
        let tasks = self.tasks.read().await;
        for token in tasks.values() {
            token.cancel();
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_prepare_task(
        &self,
        spec: &'static LocalModelSpec,
        rt: RuntimeArchiveSpec,
        source: VoiceDownloadSource,
        proxy_url: Option<String>,
        proxy_auth: Option<(String, String)>,
        total_bytes: u64,
        cancel_token: CancellationToken,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let client = build_http_client_with_auth(
            proxy_url.as_deref(),
            proxy_auth.as_ref().map(|(u, p)| (u.as_str(), p.as_str())),
            Duration::from_secs(600),
        )?;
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
                &cancel_token,
                events,
            )
            .await?;

            if cancel_token.is_cancelled() {
                return Err("cancelled".to_string());
            }

            self.set_and_emit_progress(
                spec.id,
                VoicePreparationState {
                    phase: "verifying".to_string(),
                    step: Some("verify".to_string()),
                    resource: Some(rt.archive_name.to_string()),
                    completed_bytes: (base_completed + rt.expected_bytes).min(total_bytes),
                    total_bytes,
                    source: None,
                    error: None,
                },
                events,
            )
            .await;

            let runtime_dir = self.runtime_dir();
            let archive_for_extract = archive_path.clone();
            let binary_name = rt.binary_name.to_string();
            tokio::task::spawn_blocking(move || {
                extract_runtime_archive(&archive_for_extract, &runtime_dir, &binary_name)
            })
            .await
            .map_err(|e| format!("Runtime extraction task failed: {}", e))??;

            let _ = tokio::fs::remove_file(&archive_path).await;
            base_completed += rt.expected_bytes;
        }

        // Step 2: Download and SHA-256 verify each model file.
        let model_dir = self.model_dir(spec);
        for file in spec.files {
            if cancel_token.is_cancelled() {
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
                &cancel_token,
                events,
            )
            .await?;
            base_completed += file.bytes;
        }

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn download_with_fallback(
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
        cancel_token: &CancellationToken,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let mut last_err = "No download URL available".to_string();
        for url in urls {
            if cancel_token.is_cancelled() {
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
                    cancel_token,
                    events,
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
        cancel_token: &CancellationToken,
        events: &DaemonEventBus,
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

        let resp = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err("cancelled".to_string()),
            res = req.send() => res.map_err(|e| format!("Network request failed: {}", e))?,
        };

        let status = resp.status();
        let (mut file, mut written) =
            if status == reqwest::StatusCode::PARTIAL_CONTENT && existing > 0 {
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

        loop {
            let maybe_chunk = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => {
                    let _ = file.flush().await;
                    return Err("cancelled".to_string());
                }
                chunk = stream.next() => chunk,
            };
            let Some(chunk_res) = maybe_chunk else {
                break;
            };
            let chunk = chunk_res.map_err(|e| format!("Stream read failed: {}", e))?;
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("Disk write failed: {}", e))?;
            written += chunk.len() as u64;

            if last_report.elapsed() >= Duration::from_millis(180) {
                last_report = Instant::now();
                self.set_and_emit_progress(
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
                    events,
                )
                .await;
            }
        }

        file.flush()
            .await
            .map_err(|e| format!("Failed to flush downloaded file: {}", e))?;
        drop(file);

        if cancel_token.is_cancelled() {
            return Err("cancelled".to_string());
        }

        if let Some(expected_hash) = expected_sha256 {
            self.set_and_emit_progress(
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
                events,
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

    async fn set_and_emit_progress(
        &self,
        model_id: &str,
        state: VoicePreparationState,
        events: &DaemonEventBus,
    ) {
        self.progress
            .write()
            .await
            .insert(model_id.to_string(), state.clone());
        events.emit(
            VOICE_PREPARATION_PROGRESS_EVENT,
            json!({ "modelId": model_id, "preparation": state }),
        );
    }

    /// Dispatches `flint_voice_transcribe` across `gemini`, `cloud`, and `local`
    /// providers, matching `src/apps/desktop/src/api/flint_voice_input/mod.rs`.
    pub async fn transcribe(
        &self,
        wav_base64: &str,
        provider_override: Option<&str>,
        model_id_override: Option<&str>,
        language_override: Option<&str>,
        vocab_terms: &[VoiceVocabTerm],
    ) -> Result<VoiceTranscribeResponse, String> {
        let voice_cfg = self.resolve_voice_config().await;
        let proxy_auth = voice_cfg.proxy_auth();
        let provider = provider_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(voice_cfg.provider);
        let language = language_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(voice_cfg.default_language);

        if provider.eq_ignore_ascii_case("gemini") {
            let base_url = voice_cfg
                .gemini_base_url
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("https://generativelanguage.googleapis.com");
            let api_key = voice_cfg
                .gemini_api_key
                .as_deref()
                .unwrap_or(voice_cfg.cloud_api_key.as_str());
            let model_id = model_id_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    voice_cfg
                        .gemini_model_id
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                })
                .unwrap_or_else(|| {
                    if voice_cfg.cloud_model_id.to_ascii_lowercase().contains("gemini") {
                        voice_cfg.cloud_model_id.clone()
                    } else {
                        "gemini-flash-lite-latest".to_string()
                    }
                });
            return self
                .transcribe_gemini_with_proxy_auth(
                    wav_base64,
                    base_url,
                    api_key,
                    &model_id,
                    &language,
                    vocab_terms,
                    voice_cfg.proxy_url,
                    proxy_auth,
                )
                .await;
        }

        if provider.eq_ignore_ascii_case("cloud") {
            let model_id = model_id_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or(voice_cfg.cloud_model_id);
            return self
                .transcribe_cloud_with_vocab_and_auth(
                    wav_base64,
                    &voice_cfg.cloud_base_url,
                    &voice_cfg.cloud_api_key,
                    &model_id,
                    &language,
                    vocab_terms,
                    voice_cfg.proxy_url,
                    proxy_auth,
                )
                .await;
        }

        let model_id = model_id_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(voice_cfg.model_id);
        self.transcribe_local(wav_base64, &model_id, &language)
            .await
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
        let Some((runtime_dir, binary)) = self.resolve_runtime_dir_and_binary(&rt) else {
            return Err("voice/not-ready: model is not downloaded yet".to_string());
        };
        let Some(model_dir) = self.resolve_ready_model_dir(spec) else {
            return Err("voice/not-ready: model is not downloaded yet".to_string());
        };

        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(wav_base64.trim())
            .map_err(|e| format!("voice/invalid-audio: invalid base64: {}", e))?;
        let parsed =
            parse_pcm16_wav(&wav_bytes).map_err(|e| format!("voice/invalid-audio: {}", e))?;
        let audio_seconds = parsed.duration_seconds();

        let segments = if let Some(cap) = spec.max_segment_seconds {
            split_wav_for_max_segment(&parsed, cap)
        } else {
            vec![wav_bytes]
        };

        let started = Instant::now();
        let temp_dir = TempDirGuard::new("flint-voice-seg")?;
        let mut wav_paths = Vec::with_capacity(segments.len());
        for (idx, seg) in segments.iter().enumerate() {
            let path = temp_dir.path().join(format!("seg-{}.wav", idx));
            tokio::fs::write(&path, seg)
                .await
                .map_err(|e| format!("Failed to write temporary WAV segment: {}", e))?;
            wav_paths.push(path);
        }

        let mut cmd = process_manager::create_tokio_command(&binary);
        cmd.current_dir(&runtime_dir);
        configure_runtime_library_env(&mut cmd, &runtime_dir);
        cmd.arg(format!("--num-threads={}", spec.threads));

        match spec.engine {
            LocalModelEngine::SenseVoice => {
                cmd.arg(format!(
                    "--sense-voice-model={}",
                    model_dir.join("model.int8.onnx").display()
                ));
                cmd.arg(format!("--tokens={}", model_dir.join("tokens.txt").display()));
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

        let text = run_local_recognizer(&mut cmd, LOCAL_RECOGNITION_TIMEOUT).await?;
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
        self.transcribe_cloud_with_vocab(
            wav_base64, base_url, api_key, model_id, language, &[], proxy_url,
        )
        .await
    }

    /// Same as [`Self::transcribe_cloud`] with personal vocabulary hotwords injected
    /// as a system message when using the `chat/completions` + `input_audio` protocol.
    #[allow(clippy::too_many_arguments)]
    pub async fn transcribe_cloud_with_vocab(
        &self,
        wav_base64: &str,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        language: &str,
        vocab_terms: &[VoiceVocabTerm],
        proxy_url: Option<String>,
    ) -> Result<VoiceTranscribeResponse, String> {
        self.transcribe_cloud_with_vocab_and_auth(
            wav_base64, base_url, api_key, model_id, language, vocab_terms, proxy_url, None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn transcribe_cloud_with_vocab_and_auth(
        &self,
        wav_base64: &str,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        language: &str,
        vocab_terms: &[VoiceVocabTerm],
        proxy_url: Option<String>,
        proxy_auth: Option<(String, String)>,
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
        let parsed =
            parse_pcm16_wav(&wav_bytes).map_err(|e| format!("voice/invalid-audio: {}", e))?;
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

        let client = build_http_client_with_auth(
            proxy_url.as_deref(),
            proxy_auth.as_ref().map(|(u, p)| (u.as_str(), p.as_str())),
            Duration::from_secs(45),
        )?;
        let started = Instant::now();

        let resp = if use_chat_audio {
            let endpoint = normalize_chat_completions_endpoint(base);
            let payload = build_chat_audio_payload(
                base,
                model,
                &compact_b64,
                language,
                vocab_terms,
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

            let boundary = format!("----flint-voice-{}", Uuid::new_v4().simple());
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
            let text = serde_json::from_str::<Value>(&raw)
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
        vocab_terms: &[VoiceVocabTerm],
        proxy_url: Option<String>,
    ) -> Result<VoiceTranscribeResponse, String> {
        self.transcribe_gemini_with_proxy_auth(
            wav_base64, base_url, api_key, model_id, language, vocab_terms, proxy_url, None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn transcribe_gemini_with_proxy_auth(
        &self,
        wav_base64: &str,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        language: &str,
        vocab_terms: &[VoiceVocabTerm],
        proxy_url: Option<String>,
        proxy_auth: Option<(String, String)>,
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
        let parsed =
            parse_pcm16_wav(&wav_bytes).map_err(|e| format!("voice/invalid-audio: {}", e))?;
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
        let system_prompt = build_gemini_transcription_prompt(language, vocab_terms);
        let client = build_http_client_with_auth(
            proxy_url.as_deref(),
            proxy_auth.as_ref().map(|(u, p)| (u.as_str(), p.as_str())),
            Duration::from_secs(45),
        )?;
        let started = Instant::now();

        let use_thinking_zero = !model.to_ascii_lowercase().contains("lite");
        let payload_initial =
            build_gemini_audio_payload(&system_prompt, wav_base64.trim(), use_thinking_zero);

        let mut resp = send_gemini_request(&client, &endpoint, key, &payload_initial).await?;
        let mut status = resp.status();
        let mut raw = resp
            .text()
            .await
            .map_err(|e| format!("voice/failed: failed to read Gemini response: {}", e))?;

        // Some models or proxies reject `thinkingConfig`; transparently retry without it.
        if use_thinking_zero && status == reqwest::StatusCode::BAD_REQUEST {
            let payload_plain =
                build_gemini_audio_payload(&system_prompt, wav_base64.trim(), false);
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

    pub async fn test_cloud(
        &self,
        base_url: &str,
        api_key: &str,
        provider: Option<&str>,
        model_id: Option<&str>,
    ) -> VoiceCloudTestResponse {
        let cfg = self.resolve_voice_config().await;
        let proxy = cfg.proxy_url.clone();
        let proxy_auth = cfg.proxy_auth();
        if provider.is_some_and(|p| p.eq_ignore_ascii_case("gemini")) {
            return self
                .test_gemini_connection_with_auth(
                    base_url,
                    api_key,
                    model_id.unwrap_or("gemini-flash-lite-latest"),
                    proxy,
                    proxy_auth,
                )
                .await;
        }
        self.test_cloud_connection_with_auth(base_url, api_key, proxy, proxy_auth)
            .await
    }

    pub async fn test_gemini_connection(
        &self,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        proxy_url: Option<String>,
    ) -> VoiceCloudTestResponse {
        self.test_gemini_connection_with_auth(base_url, api_key, model_id, proxy_url, None)
            .await
    }

    async fn test_gemini_connection_with_auth(
        &self,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        proxy_url: Option<String>,
        proxy_auth: Option<(String, String)>,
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
        let client = match build_http_client_with_auth(
            proxy_url.as_deref(),
            proxy_auth.as_ref().map(|(u, p)| (u.as_str(), p.as_str())),
            Duration::from_secs(12),
        ) {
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
                        format!(
                            "Gemini API error (HTTP {}) — check API key, model name, or proxy",
                            code
                        )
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
        self.test_cloud_connection_with_auth(base_url, api_key, proxy_url, None)
            .await
    }

    async fn test_cloud_connection_with_auth(
        &self,
        base_url: &str,
        api_key: &str,
        proxy_url: Option<String>,
        proxy_auth: Option<(String, String)>,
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
        if !(base.starts_with("http://") || base.starts_with("https://")) {
            return VoiceCloudTestResponse {
                success: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
                message: "Base URL must start with http:// or https://".to_string(),
            };
        }
        let client = match build_http_client_with_auth(
            proxy_url.as_deref(),
            proxy_auth.as_ref().map(|(u, p)| (u.as_str(), p.as_str())),
            Duration::from_secs(12),
        ) {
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

// ============================================================================
// Internal Helpers
// ============================================================================

fn parse_resolved_voice_config(root: &Value) -> ResolvedVoiceConfig {
    let mut cfg = ResolvedVoiceConfig::default();

    let voice = root
        .get("app")
        .and_then(|app| {
            app.get("ai_experience")
                .or_else(|| app.get("aiExperience"))
        })
        .and_then(|exp| exp.get("voice_input").or_else(|| exp.get("voiceInput")));

    if let Some(v) = voice {
        let str_field = |snake: &str, camel: &str| {
            v.get(snake)
                .or_else(|| v.get(camel))
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        if let Some(s) = str_field("provider", "provider").filter(|s| !s.trim().is_empty()) {
            cfg.provider = s;
        }
        if let Some(s) = str_field("model_id", "modelId").filter(|s| !s.trim().is_empty()) {
            cfg.model_id = s;
        }
        if let Some(s) =
            str_field("default_language", "defaultLanguage").filter(|s| !s.trim().is_empty())
        {
            cfg.default_language = s;
        }
        if let Some(s) =
            str_field("download_source", "downloadSource").filter(|s| !s.trim().is_empty())
        {
            cfg.download_source = s;
        }
        if let Some(s) = str_field("cloud_base_url", "cloudBaseUrl").filter(|s| !s.trim().is_empty()) {
            cfg.cloud_base_url = s;
        }
        if let Some(s) = str_field("cloud_api_key", "cloudApiKey") {
            cfg.cloud_api_key = s;
        }
        if let Some(s) = str_field("cloud_model_id", "cloudModelId") {
            cfg.cloud_model_id = s;
        }
        if let Some(s) = str_field("gemini_base_url", "geminiBaseUrl").filter(|s| !s.trim().is_empty()) {
            cfg.gemini_base_url = Some(s);
        }
        if let Some(s) = str_field("gemini_api_key", "geminiApiKey") {
            cfg.gemini_api_key = Some(s);
        }
        if let Some(s) = str_field("gemini_model_id", "geminiModelId").filter(|s| !s.trim().is_empty()) {
            cfg.gemini_model_id = Some(s);
        }
    }

    if let Some(proxy) = root.get("ai").and_then(|ai| ai.get("proxy")) {
        let enabled = proxy
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let url = proxy
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let username = proxy
            .get("username")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let password = proxy
            .get("password")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if enabled {
            cfg.proxy_url = url;
            cfg.proxy_username = username;
            cfg.proxy_password = password;
        }
    }

    cfg
}

pub(crate) fn build_http_client(
    proxy_url: Option<&str>,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    build_http_client_with_auth(proxy_url, None, timeout)
}

pub(crate) fn build_http_client_with_auth(
    proxy_url: Option<&str>,
    proxy_auth: Option<(&str, &str)>,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    ensure_rustls_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(timeout)
        .user_agent("Flint-Desktop-Voice/1.0");
    if let Some(proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let mut parsed =
            reqwest::Proxy::all(proxy).map_err(|e| format!("Invalid proxy URL '{proxy}': {e}"))?;
        if let Some((user, pass)) = proxy_auth {
            if !user.is_empty() || !pass.is_empty() {
                parsed = parsed.basic_auth(user, pass);
            }
        }
        builder = builder.proxy(parsed);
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

pub(crate) fn sha256_file(path: &Path) -> Result<String, String> {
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

fn validate_archive_entry_path(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(format!("Refusing unsafe absolute archive entry: {trimmed}"));
    }
    for comp in path.components() {
        if matches!(
            comp,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err(format!("Refusing unsafe traversal archive entry: {trimmed}"));
        }
    }
    Ok(())
}

/// Extracts a downloaded `sherpa-onnx` runtime archive (`.tar.bz2` via native
/// `tar -xjf` with entry traversal check, or plain `.tar` via the `tar` crate)
/// into `target_dir` atomically, verifying that `binary_name` exists.
pub(crate) fn extract_runtime_archive(
    archive_path: &Path,
    target_dir: &Path,
    binary_name: &str,
) -> Result<(), String> {
    let staging = target_dir.with_extension("staging");
    if staging.exists() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    std::fs::create_dir_all(&staging)
        .map_err(|e| format!("Failed to create extraction staging directory: {}", e))?;

    let is_bz2 = archive_path
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(".bz2");

    if is_bz2 {
        // First list archive entries to guard against path traversal before extracting.
        let list_out = process_manager::create_command("tar")
            .arg("-tjf")
            .arg(archive_path)
            .output()
            .map_err(|e| format!("Failed to invoke tar to inspect runtime archive: {}", e))?;
        if !list_out.status.success() {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!(
                "Failed to inspect runtime tar.bz2 archive: {}",
                String::from_utf8_lossy(&list_out.stderr).trim()
            ));
        }
        for line in String::from_utf8_lossy(&list_out.stdout).lines() {
            if let Err(err) = validate_archive_entry_path(line) {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(err);
            }
        }

        let extract_out = process_manager::create_command("tar")
            .arg("-xjf")
            .arg(archive_path)
            .arg("--strip-components=1")
            .arg("-C")
            .arg(&staging)
            .output()
            .map_err(|e| format!("Failed to invoke tar to extract runtime archive: {}", e))?;
        if !extract_out.status.success() {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!(
                "Failed to extract runtime tar.bz2 archive: {}",
                String::from_utf8_lossy(&extract_out.stderr).trim()
            ));
        }
    } else {
        let file = std::fs::File::open(archive_path)
            .map_err(|e| format!("Failed to open runtime archive: {}", e))?;
        let mut archive = Archive::new(file);
        for entry_res in archive
            .entries()
            .map_err(|e| format!("Failed to read tar archive entries: {}", e))?
        {
            let mut entry = entry_res.map_err(|e| format!("Corrupt tar entry: {}", e))?;
            let rel = entry
                .path()
                .map_err(|e| format!("Invalid tar entry path: {}", e))?
                .into_owned();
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

async fn run_local_recognizer(
    cmd: &mut tokio::process::Command,
    limit: Duration,
) -> Result<String, String> {
    let output = process_manager::managed_command_output(cmd, limit)
        .await
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::TimedOut => {
                "voice/failed: local speech recognition timed out".to_string()
            }
            _ => format!("voice/failed: failed to launch sherpa-onnx: {err}"),
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: String = stderr
            .lines()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        return Err(format!(
            "voice/failed: sherpa-onnx exited with {}: {}",
            output.status, tail
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_sherpa_stdout(&stdout))
}

pub(crate) fn parse_sherpa_stdout(stdout: &str) -> String {
    let mut parts = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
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

pub(crate) fn clean_recognized_text(raw: &str) -> String {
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

pub(crate) fn build_gemini_generate_url(base_url: &str, model_id: &str) -> String {
    let base = normalize_gemini_base(base_url);
    let bare_model = model_id.trim().trim_start_matches("models/");
    format!("{}/v1beta/models/{}:generateContent", base, bare_model)
}

pub(crate) fn build_gemini_model_info_url(base_url: &str, model_id: &str) -> String {
    let base = normalize_gemini_base(base_url);
    let bare_model = model_id.trim().trim_start_matches("models/");
    format!("{}/v1beta/models/{}", base, bare_model)
}

fn build_gemini_transcription_prompt(language: &str, vocab: &[VoiceVocabTerm]) -> String {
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
) -> Value {
    let mut gen_cfg = json!({
        "temperature": 0.0,
        "maxOutputTokens": 1024
    });
    if disable_thinking {
        gen_cfg["thinkingConfig"] = json!({ "thinkingBudget": 0 });
    }
    json!({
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
    payload: &Value,
) -> Result<reqwest::Response, String> {
    client
        .post(endpoint)
        .header("x-goog-api-key", api_key)
        .json(payload)
        .send()
        .await
        .map_err(|e| format!("voice/failed: Gemini request failed: {}", e))
}

pub(crate) fn parse_gemini_transcript_json(raw: &str) -> Result<String, String> {
    let val: Value = serde_json::from_str(raw)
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

pub(crate) fn is_bailian_endpoint(base_url: &str) -> bool {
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

pub(crate) fn should_use_chat_audio_protocol(base_url: &str, model_id: &str) -> bool {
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

pub(crate) fn normalize_chat_completions_endpoint(base_url: &str) -> String {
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

pub(crate) fn normalize_cloud_models_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let stripped = trimmed
        .strip_suffix("/chat/completions")
        .or_else(|| trimmed.strip_suffix("/audio/transcriptions"))
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    format!("{stripped}/models")
}

pub(crate) fn build_chat_audio_vocab_context(vocab: &[VoiceVocabTerm]) -> Option<String> {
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

pub(crate) fn build_chat_audio_payload(
    base_url: &str,
    model: &str,
    compact_wav_base64: &str,
    language: &str,
    vocab: &[VoiceVocabTerm],
) -> Value {
    let mut messages = Vec::with_capacity(2);
    if let Some(context) = build_chat_audio_vocab_context(vocab) {
        messages.push(json!({
            "role": "system",
            "content": [
                {
                    "type": "text",
                    "text": context,
                }
            ],
        }));
    }
    messages.push(json!({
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

    let mut payload = json!({
        "model": model,
        "stream": false,
        "messages": messages,
    });

    if should_attach_asr_options(base_url, model) {
        let mut asr_options = json!({ "enable_itn": true });
        let lang = language.trim().to_ascii_lowercase();
        if !lang.is_empty() && lang != "auto" {
            asr_options["language"] = Value::String(lang);
        }
        payload["asr_options"] = asr_options;
    }

    payload
}

pub(crate) fn parse_chat_audio_transcript_json(raw: &str) -> Result<String, String> {
    let val: Value = serde_json::from_str(raw)
        .map_err(|e| format!("voice/failed: invalid chat-audio JSON response: {}", e))?;
    let content = val
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|msg| msg.get("content"));
    let combined = match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                if let Some(s) = item.as_str() {
                    return Some(s);
                }
                let ty = item.get("type").and_then(Value::as_str);
                if ty.is_none() || ty == Some("text") {
                    item.get("text").and_then(Value::as_str)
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

pub(crate) fn build_multipart_audio_body(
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

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Bytes,
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_runtime(label: &str) -> (PathBuf, Arc<ConfigStore>, Arc<DaemonVoiceInputRuntime>) {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-voice-rt-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp voice dir");
        let cfg = Arc::new(ConfigStore::new(dir.join("config").join("app.json")));
        let rt = Arc::new(DaemonVoiceInputRuntime::new(
            dir.join("data"),
            Some(dir.join("voice")),
            Arc::clone(&cfg),
        ));
        (dir, cfg, rt)
    }

    fn make_tone_wav_base64(sample_count: usize, amplitude: i16) -> String {
        let samples: Vec<i16> = (0..sample_count)
            .map(|i| if i % 2 == 0 { amplitude } else { -amplitude })
            .collect();
        let wav = encode_pcm16_wav(&samples, VOICE_SAMPLE_RATE);
        base64::engine::general_purpose::STANDARD.encode(wav)
    }

    // Re-exec this test binary as a stand-in for sherpa: no platform shell,
    // downloaded model, or process-wide PATH override.
    const SHERPA_FIXTURE_MODE: &str = "FLINT_DAEMON_RPC_TEST_SHERPA_MODE";

    #[test]
    #[ignore = "subprocess fixture for the local recognizer"]
    fn fake_sherpa_cli() {
        match std::env::var(SHERPA_FIXTURE_MODE).as_deref() {
            Ok("slow") => {
                std::thread::sleep(Duration::from_millis(600));
                std::fs::write("late-transcript", b"still running").unwrap();
            }
            Ok("fail") => {
                eprintln!("omit this line\none\ntwo\nthree\nfour");
                std::process::exit(7);
            }
            Ok("success") => println!("\n{}", json!({ "text": "<|en|> local result" })),
            _ => {}
        }
    }

    fn sherpa_fixture_command(dir: &Path, mode: &str) -> tokio::process::Command {
        let mut cmd = process_manager::create_tokio_command(std::env::current_exe().unwrap());
        cmd.args(["--ignored", "--nocapture", "fake_sherpa_cli"])
            .current_dir(dir)
            .env(SHERPA_FIXTURE_MODE, mode);
        cmd
    }

    #[tokio::test]
    async fn local_recognizer_timeout_stops_late_transcription() {
        let dir = TempDirGuard::new("flint-sherpa-timeout").unwrap();
        let mut cmd = sherpa_fixture_command(dir.path(), "slow");
        let error = run_local_recognizer(&mut cmd, Duration::from_millis(100))
            .await
            .unwrap_err();
        assert_eq!(error, "voice/failed: local speech recognition timed out");

        // Dropping only the output future would let the recognizer finish after
        // its caller had already cleaned up the WAV segments.
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!dir.path().join("late-transcript").exists());
    }

    #[tokio::test]
    async fn local_recognizer_preserves_launch_error_stderr_tail_and_transcript() {
        let dir = TempDirGuard::new("flint-sherpa-result").unwrap();
        let mut missing = process_manager::create_tokio_command(dir.path().join("no-such-sherpa"));
        let launch_error = run_local_recognizer(&mut missing, LOCAL_RECOGNITION_TIMEOUT)
            .await
            .unwrap_err();
        assert!(
            launch_error.starts_with("voice/failed: failed to launch sherpa-onnx:"),
            "{launch_error}"
        );

        let mut failing = sherpa_fixture_command(dir.path(), "fail");
        let exit_error = run_local_recognizer(&mut failing, LOCAL_RECOGNITION_TIMEOUT)
            .await
            .unwrap_err();
        assert!(
            exit_error.starts_with("voice/failed: sherpa-onnx exited with "),
            "{exit_error}"
        );
        assert!(
            exit_error.ends_with(": one | two | three | four"),
            "{exit_error}"
        );

        let mut ok = sherpa_fixture_command(dir.path(), "success");
        assert_eq!(
            run_local_recognizer(&mut ok, LOCAL_RECOGNITION_TIMEOUT)
                .await
                .unwrap(),
            "local result"
        );
    }

    #[test]
    fn roundtrip_pcm16_wav_and_split() {
        let mut samples = vec![2000i16; 16_000 * 25];
        for s in &mut samples[16_000 * 16..16_000 * 17] {
            *s = 0;
        }
        let encoded = encode_pcm16_wav(&samples, VOICE_SAMPLE_RATE);
        let parsed = parse_pcm16_wav(&encoded).expect("valid wav");
        assert_eq!(parsed.sample_rate, VOICE_SAMPLE_RATE);
        assert_eq!(parsed.channels, 1);
        assert!((parsed.duration_seconds() - 25.0).abs() < 0.01);

        let parts = split_wav_for_max_segment(&parsed, 18.0);
        assert_eq!(parts.len(), 2);
        let first = parse_pcm16_wav(&parts[0]).expect("first segment");
        assert!(first.duration_seconds() >= 15.5 && first.duration_seconds() <= 17.5);
        assert!(parse_pcm16_wav(b"not a wav file").is_err());
    }

    #[test]
    fn parses_sherpa_json_multipart_and_gemini_transcript() {
        let out = r#"
{"lang":"<|zh|>","text":"<|zh|><|NEUTRAL|><|Speech|>  帮我检查一下 Flint   配置 "}
{"text":"second segment"}
"#;
        assert_eq!(
            parse_sherpa_stdout(out),
            "帮我检查一下 Flint 配置 second segment"
        );

        let body = build_multipart_audio_body("BOUND", b"RIFFtest", "SenseVoiceSmall", "zh");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\"\r\n\r\nSenseVoiceSmall"));
        assert!(text.contains("name=\"language\"\r\n\r\nzh"));
        assert!(text.ends_with("--BOUND--\r\n"));

        assert_eq!(
            build_gemini_generate_url("", "gemini-2.5-flash"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        let raw = r#"{"candidates":[{"content":{"parts":[{"text":"thinking...","thought":true},{"text":"帮我接一下 Flint 语音"}]}}]}"#;
        assert_eq!(
            parse_gemini_transcript_json(raw).expect("parse gemini"),
            "帮我接一下 Flint 语音"
        );
    }

    #[tokio::test]
    async fn test_cloud_performs_real_http_probes_for_openai_and_gemini() {
        let (dir, _cfg, rt) = fresh_runtime("cloud-probe");

        let app = Router::new()
            .route(
                "/ok/models",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get(reqwest::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth == "Bearer good-key" {
                        (StatusCode::OK, Json(json!({ "data": [] })))
                    } else {
                        (StatusCode::UNAUTHORIZED, Json(json!({ "error": "bad key" })))
                    }
                }),
            )
            .route(
                "/notfound/models",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route(
                "/gemini/v1beta/models/gemini-2.5-flash",
                get(|headers: HeaderMap| async move {
                    let key = headers
                        .get("x-goog-api-key")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if key == "gem-key" {
                        (StatusCode::OK, Json(json!({ "name": "models/gemini-2.5-flash" })))
                    } else {
                        (StatusCode::FORBIDDEN, Json(json!({ "error": "denied" })))
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://{addr}");

        let ok = rt
            .test_cloud(&format!("{base}/ok"), "good-key", Some("cloud"), None)
            .await;
        assert!(ok.success, "expected success: {:?}", ok);

        let bad = rt
            .test_cloud(&format!("{base}/ok"), "wrong-key", Some("cloud"), None)
            .await;
        assert!(!bad.success, "expected 401 failure: {:?}", bad);
        assert!(bad.message.contains("401"), "message: {}", bad.message);

        let nf = rt
            .test_cloud(&format!("{base}/notfound"), "any-key", Some("cloud"), None)
            .await;
        assert!(nf.success, "404 on /models should count as reachable");

        let gem_ok = rt
            .test_cloud(
                &format!("{base}/gemini"),
                "gem-key",
                Some("gemini"),
                Some("gemini-2.5-flash"),
            )
            .await;
        assert!(gem_ok.success, "expected gemini 200: {:?}", gem_ok);

        let gem_bad = rt
            .test_cloud(
                &format!("{base}/gemini"),
                "bad-gem",
                Some("gemini"),
                Some("gemini-2.5-flash"),
            )
            .await;
        assert!(!gem_bad.success, "expected gemini 403: {:?}", gem_bad);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn transcribe_cloud_and_gemini_hit_real_endpoints_and_handle_silence_and_retry() {
        let (dir, _cfg, rt) = fresh_runtime("transcribe");
        let gemini_calls = Arc::new(AtomicUsize::new(0));

        let app = Router::new()
            .route(
                "/v1/audio/transcriptions",
                post(|headers: HeaderMap, body: Bytes| async move {
                    let auth = headers
                        .get(reqwest::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer stt-key" {
                        return (StatusCode::UNAUTHORIZED, "unauthorized".to_string());
                    }
                    let body_str = String::from_utf8_lossy(&body);
                    if !body_str.contains("dictation.wav") || !body_str.contains("whisper-test") {
                        return (StatusCode::BAD_REQUEST, "missing multipart fields".to_string());
                    }
                    (
                        StatusCode::OK,
                        json!({ "text": "<|zh|> 你好 Flint 语音 " }).to_string(),
                    )
                }),
            )
            .route(
                "/v1beta/models/gemini-2.5-flash:generateContent",
                post({
                    let calls = Arc::clone(&gemini_calls);
                    move |Json(payload): Json<Value>| {
                        let calls = Arc::clone(&calls);
                        async move {
                            let n = calls.fetch_add(1, Ordering::SeqCst);
                            // Reject thinkingConfig on first call to exercise retry path.
                            if n == 0 && payload["generationConfig"].get("thinkingConfig").is_some()
                            {
                                return (StatusCode::BAD_REQUEST, "thinkingConfig unsupported".to_string());
                            }
                            (
                                StatusCode::OK,
                                json!({
                                    "candidates": [{
                                        "content": {
                                            "parts": [
                                                { "text": "internal thought", "thought": true },
                                                { "text": "使用 SenseVoice 转写成功" }
                                            ]
                                        }
                                    }]
                                })
                                .to_string(),
                            )
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let wav_b64 = make_tone_wav_base64(8_000, 1200);
        let cloud_res = rt
            .transcribe_cloud(
                &wav_b64,
                &format!("http://{addr}/v1"),
                "stt-key",
                "whisper-test",
                "zh",
                None,
            )
            .await
            .expect("cloud transcribe ok");
        assert_eq!(cloud_res.text, "你好 Flint 语音");
        assert_eq!(cloud_res.provider, "cloud");
        assert!((cloud_res.audio_seconds - 0.5).abs() < 0.01);

        // Silence guard returns empty string without hitting Gemini
        let silent_b64 = make_tone_wav_base64(4_000, 10);
        let silent_res = rt
            .transcribe_gemini(
                &silent_b64,
                &format!("http://{addr}"),
                "gem-key",
                "gemini-2.5-flash",
                "zh",
                &[],
                None,
            )
            .await
            .expect("silent gemini ok");
        assert_eq!(silent_res.text, "");
        assert_eq!(gemini_calls.load(Ordering::SeqCst), 0);

        // Audible Gemini request exercises thinkingConfig 400 retry + vocab prompt
        let vocab = vec![VoiceVocabTerm {
            term: "SenseVoice".to_string(),
            aliases: vec!["sans voice".to_string()],
        }];
        let gem_res = rt
            .transcribe_gemini(
                &wav_b64,
                &format!("http://{addr}"),
                "gem-key",
                "gemini-2.5-flash",
                "zh",
                &vocab,
                None,
            )
            .await
            .expect("gemini transcribe ok");
        assert_eq!(gem_res.text, "使用 SenseVoice 转写成功");
        assert_eq!(gemini_calls.load(Ordering::SeqCst), 2);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn download_pipeline_verifies_sha256_detects_corruption_and_supports_cancellation() {
        let (dir, _cfg, rt) = fresh_runtime("download");
        let events = DaemonEventBus::new(64);
        let payload = b"flint-voice-onnx-test-payload-bytes".to_vec();
        let expected_sha = {
            let mut h = Sha256::new();
            h.update(&payload);
            h.finalize()
                .iter()
                .map(|b| format!("{:02x}", b))
                .collect::<String>()
        };
        let payload_len = payload.len() as u64;

        let app = Router::new()
            .route(
                "/good.onnx",
                get({
                    let payload = payload.clone();
                    move || {
                        let payload = payload.clone();
                        async move { (StatusCode::OK, payload) }
                    }
                }),
            )
            .route(
                "/slow.onnx",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    (StatusCode::OK, b"too-late".to_vec())
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = build_http_client(None, Duration::from_secs(30)).expect("http client");

        // 1. Successful download + SHA-256 verification
        let good_dest = dir.join("good.onnx");
        let cancel = CancellationToken::new();
        rt.download_with_fallback(
            &client,
            &[format!("http://{addr}/good.onnx")],
            &good_dest,
            payload_len,
            Some(&expected_sha),
            "sensevoice-small-int8",
            "model",
            "good.onnx",
            0,
            payload_len,
            &cancel,
            &events,
        )
        .await
        .expect("good download should succeed");
        assert_eq!(std::fs::read(&good_dest).unwrap(), payload);

        // 2. SHA-256 mismatch rejects file and deletes .part
        let bad_dest = dir.join("bad.onnx");
        let err = rt
            .download_with_fallback(
                &client,
                &[format!("http://{addr}/good.onnx")],
                &bad_dest,
                payload_len,
                Some("0000000000000000000000000000000000000000000000000000000000000000"),
                "sensevoice-small-int8",
                "model",
                "bad.onnx",
                0,
                payload_len,
                &cancel,
                &events,
            )
            .await
            .expect_err("sha mismatch must fail");
        assert!(err.contains("SHA-256 mismatch"), "err={err}");
        assert!(!bad_dest.exists());
        assert!(!part_path_for(&bad_dest).exists());

        // 3. CancellationToken cancels in-flight download promptly
        let slow_dest = dir.join("slow.onnx");
        let slow_cancel = CancellationToken::new();
        let trigger = slow_cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            trigger.cancel();
        });
        let cancelled = rt
            .download_with_fallback(
                &client,
                &[format!("http://{addr}/slow.onnx")],
                &slow_dest,
                100,
                None,
                "sensevoice-small-int8",
                "model",
                "slow.onnx",
                0,
                100,
                &slow_cancel,
                &events,
            )
            .await
            .expect_err("cancelled download must fail");
        assert_eq!(cancelled, "cancelled");
        assert!(!slow_dest.exists());

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bailian_protocol_routing_normalization_and_helpers() {
        assert!(should_use_chat_audio_protocol(
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            ""
        ));
        assert!(should_use_chat_audio_protocol(
            "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
            "custom-model"
        ));
        assert!(should_use_chat_audio_protocol(
            "https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "qwen3-asr-flash"
        ));
        assert!(should_use_chat_audio_protocol(
            "https://ws-abc123.cn-beijing.maas.aliyuncs.com/v1",
            "any-model"
        ));
        assert!(should_use_chat_audio_protocol(
            "http://127.0.0.1:8080/v1/chat/completions",
            "custom-asr"
        ));
        assert!(should_use_chat_audio_protocol(
            "http://127.0.0.1:8080/compatible-mode/v1",
            "custom-asr"
        ));
        assert!(should_use_chat_audio_protocol(
            "https://api.openai.com/v1",
            "qwen3-asr-flash"
        ));
        assert!(should_use_chat_audio_protocol(
            "https://api.openai.com/v1",
            "Qwen-Audio-3.1-ASR-Flash"
        ));
        assert!(should_use_chat_audio_protocol(
            "https://api.openai.com/v1",
            "qwen2-audio-7b-instruct"
        ));
        assert!(should_use_chat_audio_protocol(
            "https://api.openai.com/v1",
            "gpt-4o-audio-preview"
        ));
        assert!(!should_use_chat_audio_protocol(
            "https://api.siliconflow.cn/v1",
            "FunAudioLLM/SenseVoiceSmall"
        ));
        assert!(!should_use_chat_audio_protocol(
            "https://api.groq.com/openai/v1",
            "whisper-large-v3-turbo"
        ));

        assert_eq!(
            normalize_chat_completions_endpoint("https://dashscope.aliyuncs.com/compatible-mode/v1/"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_completions_endpoint(
                "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions/"
            ),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_completions_endpoint(
                "https://dashscope.aliyuncs.com/compatible-mode/v1/audio/transcriptions"
            ),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        );

        assert_eq!(
            normalize_cloud_models_url("https://dashscope.aliyuncs.com/compatible-mode/v1/"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/models"
        );
        assert_eq!(
            normalize_cloud_models_url(
                "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
            ),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/models"
        );
        assert_eq!(
            normalize_cloud_models_url("https://api.openai.com/v1/audio/transcriptions/"),
            "https://api.openai.com/v1/models"
        );

        // Vocab truncation keeps prompt concise
        let huge_vocab: Vec<VoiceVocabTerm> = (0..150)
            .map(|i| VoiceVocabTerm {
                term: format!("SuperLongTermName_{i:03}"),
                aliases: vec!["alias-a".to_string(), "alias-b".to_string()],
            })
            .collect();
        let ctx = build_chat_audio_vocab_context(&huge_vocab).expect("context");
        assert!(ctx.contains("SuperLongTermName_000"));
        assert!(ctx.chars().count() <= 1300, "unexpectedly long: {}", ctx.chars().count());
        assert!(build_chat_audio_vocab_context(&[]).is_none());

        // Response parser handles string and content array
        assert_eq!(
            parse_chat_audio_transcript_json(
                r#"{"choices":[{"message":{"content":"<|zh|> 今天 3 点开会"}}]}"#
            )
            .unwrap(),
            "今天 3 点开会"
        );
        assert_eq!(
            parse_chat_audio_transcript_json(
                r#"{"choices":[{"message":{"content":[{"type":"text","text":"Flint "},{"type":"audio","text":"ignore"},{"text":"Qwen3-ASR"}]}}]}"#
            )
            .unwrap(),
            "Flint Qwen3-ASR"
        );
    }

    #[tokio::test]
    async fn transcribe_bailian_chat_audio_and_probe_normalization() {
        let (dir, _cfg, rt) = fresh_runtime("bailian");
        let calls = Arc::new(AtomicUsize::new(0));
        let seen_payloads = Arc::new(RwLock::new(Vec::<Value>::new()));
        let probe_hits = Arc::new(AtomicUsize::new(0));

        let app = Router::new()
            .route(
                "/compatible-mode/v1/chat/completions",
                post({
                    let calls = Arc::clone(&calls);
                    let seen_payloads = Arc::clone(&seen_payloads);
                    move |headers: HeaderMap, Json(payload): Json<Value>| {
                        let calls = Arc::clone(&calls);
                        let seen_payloads = Arc::clone(&seen_payloads);
                        async move {
                            let auth = headers
                                .get(reqwest::header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            let ct = headers
                                .get(reqwest::header::CONTENT_TYPE)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if auth != "Bearer dash-key" || !ct.starts_with("application/json") {
                                return (StatusCode::UNAUTHORIZED, "bad header".to_string());
                            }
                            let n = calls.fetch_add(1, Ordering::SeqCst);
                            seen_payloads.write().await.push(payload);
                            if n == 0 {
                                (
                                    StatusCode::OK,
                                    json!({
                                        "choices": [{
                                            "message": { "content": "<|zh|> 帮我检查 Flint 的 3 个 PR" }
                                        }]
                                    })
                                    .to_string(),
                                )
                            } else {
                                (
                                    StatusCode::OK,
                                    json!({
                                        "choices": [{
                                            "message": {
                                                "content": [
                                                    { "type": "text", "text": "使用 Qwen3-ASR " },
                                                    { "type": "text", "text": "Flash 转写" }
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
                "/compatible-mode/v1/models",
                get({
                    let probe_hits = Arc::clone(&probe_hits);
                    move |headers: HeaderMap| {
                        let probe_hits = Arc::clone(&probe_hits);
                        async move {
                            let auth = headers
                                .get(reqwest::header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if auth != "Bearer dash-key" {
                                return (StatusCode::UNAUTHORIZED, Json(json!({})));
                            }
                            probe_hits.fetch_add(1, Ordering::SeqCst);
                            (
                                StatusCode::OK,
                                Json(json!({ "data": [{ "id": "qwen3-asr-flash" }] })),
                            )
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let raw_b64 = make_tone_wav_base64(8_000, 1200);
        // Inject whitespace/newline to verify Data URI strips it cleanly.
        let multiline_b64 = format!("{}\n  {}", &raw_b64[..40], &raw_b64[40..]);
        let vocab = vec![VoiceVocabTerm {
            term: "Flint".to_string(),
            aliases: vec!["弗林特".to_string()],
        }];

        // Call 1: auto language omits asr_options.language, empty model falls back to qwen3-asr-flash, vocab injected
        let res1 = rt
            .transcribe_cloud_with_vocab(
                &multiline_b64,
                &format!("http://{addr}/compatible-mode/v1"),
                "dash-key",
                "",
                "auto",
                &vocab,
                None,
            )
            .await
            .expect("bailian call 1 ok");
        assert_eq!(res1.text, "帮我检查 Flint 的 3 个 PR");
        assert_eq!(res1.provider, "cloud");
        assert_eq!(res1.model_id, "qwen3-asr-flash");

        // Call 2: explicit language sets asr_options.language, strips /audio/transcriptions, array response parsed
        let res2 = rt
            .transcribe_cloud_with_vocab(
                &raw_b64,
                &format!("http://{addr}/compatible-mode/v1/audio/transcriptions"),
                "dash-key",
                "qwen-audio-3.1-asr-flash",
                "zh",
                &[],
                None,
            )
            .await
            .expect("bailian call 2 ok");
        assert_eq!(res2.text, "使用 Qwen3-ASR Flash 转写");
        assert_eq!(res2.model_id, "qwen-audio-3.1-asr-flash");

        let payloads = seen_payloads.read().await;
        assert_eq!(payloads.len(), 2);

        let p1 = &payloads[0];
        assert_eq!(p1["model"], "qwen3-asr-flash");
        assert_eq!(p1["stream"], false);
        assert_eq!(p1["asr_options"]["enable_itn"], true);
        assert!(p1["asr_options"].get("language").is_none());
        assert_eq!(p1["messages"][0]["role"], "system");
        assert_eq!(p1["messages"][0]["content"][0]["type"], "text");
        let sys_text = p1["messages"][0]["content"][0]["text"].as_str().unwrap();
        assert!(sys_text.contains("Flint") && sys_text.contains("弗林特"));
        let data_uri = p1["messages"][1]["content"][0]["input_audio"]["data"]
            .as_str()
            .unwrap();
        assert_eq!(data_uri, format!("data:audio/wav;base64,{raw_b64}"));
        assert!(!data_uri.contains('\n') && !data_uri.contains(' '));

        let p2 = &payloads[1];
        assert_eq!(p2["model"], "qwen-audio-3.1-asr-flash");
        assert_eq!(p2["asr_options"]["enable_itn"], true);
        assert_eq!(p2["asr_options"]["language"], "zh");
        assert_eq!(p2["messages"].as_array().unwrap().len(), 1);
        assert_eq!(p2["messages"][0]["role"], "user");
        drop(payloads);

        // Silent audio on chat-audio short-circuits before hitting the network
        let silent_b64 = make_tone_wav_base64(8_000, 0);
        let res_silent = rt
            .transcribe_cloud_with_vocab(
                &silent_b64,
                &format!("http://{addr}/compatible-mode/v1"),
                "dash-key",
                "qwen3-asr-flash",
                "auto",
                &vocab,
                None,
            )
            .await
            .expect("silent bailian call ok");
        assert!(res_silent.text.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Probe normalization strips /chat/completions and /audio/transcriptions
        let probe1 = rt
            .test_cloud_connection(
                &format!("http://{addr}/compatible-mode/v1/chat/completions"),
                "dash-key",
                None,
            )
            .await;
        assert!(probe1.success, "probe1 failed: {:?}", probe1);
        let probe2 = rt
            .test_cloud_connection(
                &format!("http://{addr}/compatible-mode/v1/audio/transcriptions"),
                "dash-key",
                None,
            )
            .await;
        assert!(probe2.success, "probe2 failed: {:?}", probe2);
        assert_eq!(probe_hits.load(Ordering::SeqCst), 2);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_resolved_voice_config_preserves_default_url_and_proxy_auth() {
        let root = serde_json::json!({
            "app": {
                "ai_experience": {
                    "voice_input": {
                        "cloud_base_url": "   ",
                        "cloud_api_key": "sk-voice"
                    }
                }
            },
            "ai": {
                "proxy": {
                    "enabled": true,
                    "url": "http://127.0.0.1:7890",
                    "username": "alice",
                    "password": "secret"
                }
            }
        });
        let cfg = parse_resolved_voice_config(&root);
        assert_eq!(cfg.cloud_base_url, "https://api.siliconflow.cn/v1");
        assert_eq!(cfg.proxy_url.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(cfg.proxy_auth(), Some(("alice".to_string(), "secret".to_string())));

        // Invalid proxy URL must fail loudly instead of silently bypassing the proxy.
        let err = build_http_client_with_auth(
            Some("://not-a-valid-proxy"),
            Some(("alice", "secret")),
            Duration::from_secs(5),
        )
        .expect_err("invalid proxy URL must return an error");
        assert!(err.contains("Invalid proxy URL"), "unexpected error: {err}");
    }
}
