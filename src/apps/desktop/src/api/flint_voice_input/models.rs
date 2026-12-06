//! Model catalog, pinned asset manifests, and 16 kHz PCM WAV helpers for Flint voice input.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const SHERPA_VERSION: &str = "v2.0.3";
pub const VOICE_SAMPLE_RATE: u32 = 16_000;
pub const MAX_AUDIO_SECONDS: f64 = 300.0;
pub const MAX_AUDIO_BYTES: usize = 12 * 1024 * 1024;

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
            segments.push(encode_pcm16_wav(&parsed.samples[start..], parsed.sample_rate));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_pcm16_wav_and_split() {
        let mut samples = vec![2000i16; 16_000 * 25];
        // Insert a quiet valley around 16.5s.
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
    }

    #[test]
    fn reject_non_wav_payload() {
        assert!(parse_pcm16_wav(b"not a wav file at all").is_err());
    }
}
