//! Persistent voice vocabulary storage and workspace technical-term extraction.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const VOCAB_FILE_NAME: &str = "vocabulary.json";
const MAX_TERMS: usize = 300;
const MAX_TERM_LEN: usize = 64;
const MAX_ALIASES: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabularyEntry {
    pub term: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default = "default_source")]
    pub source: String,
    #[serde(default)]
    pub added_at: String,
}

fn default_source() -> String {
    "manual".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceVocabularySnapshot {
    pub terms: Vec<VoiceVocabularyEntry>,
    pub max_terms: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedVocabulary {
    version: u32,
    terms: Vec<VoiceVocabularyEntry>,
}

pub struct VoiceVocabularyStore {
    path: PathBuf,
}

impl VoiceVocabularyStore {
    pub fn new(voice_root: &Path) -> Self {
        Self {
            path: voice_root.join(VOCAB_FILE_NAME),
        }
    }

    pub fn load(&self) -> VoiceVocabularySnapshot {
        let terms = std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedVocabulary>(&raw).ok())
            .map(|p| p.terms)
            .unwrap_or_default();
        VoiceVocabularySnapshot {
            terms,
            max_terms: MAX_TERMS,
        }
    }

    fn save(&self, terms: &[VoiceVocabularyEntry]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create voice vocabulary directory: {}", e))?;
        }
        let payload = PersistedVocabulary {
            version: 1,
            terms: terms.to_vec(),
        };
        let serialized = serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("Failed to serialize voice vocabulary: {}", e))?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serialized)
            .map_err(|e| format!("Failed to write temporary vocabulary file: {}", e))?;
        std::fs::rename(&tmp, &self.path)
            .map_err(|e| format!("Failed to commit vocabulary file: {}", e))?;
        Ok(())
    }

    pub fn add_entries(
        &self,
        incoming: Vec<(String, Vec<String>, String)>,
    ) -> Result<(VoiceVocabularySnapshot, usize, usize), String> {
        let mut snapshot = self.load();
        let mut added = 0usize;
        let mut merged = 0usize;

        for (raw_term, raw_aliases, source) in incoming {
            let Some(term) = normalize_term(&raw_term) else {
                continue;
            };
            let key = term.to_ascii_lowercase();
            let aliases = normalize_aliases(&raw_aliases, &key);

            if let Some(existing) = snapshot
                .terms
                .iter_mut()
                .find(|entry| entry.term.to_ascii_lowercase() == key)
            {
                let mut changed = false;
                for alias in aliases {
                    let alias_key = alias.to_ascii_lowercase();
                    if !existing
                        .aliases
                        .iter()
                        .any(|a| a.to_ascii_lowercase() == alias_key)
                        && existing.aliases.len() < MAX_ALIASES
                    {
                        existing.aliases.push(alias);
                        changed = true;
                    }
                }
                if changed {
                    merged += 1;
                }
            } else if snapshot.terms.len() < MAX_TERMS {
                snapshot.terms.push(VoiceVocabularyEntry {
                    term,
                    aliases,
                    source: if source.trim().is_empty() {
                        "manual".to_string()
                    } else {
                        source
                    },
                    added_at: Utc::now().to_rfc3339(),
                });
                added += 1;
            }
        }

        self.save(&snapshot.terms)?;
        Ok((snapshot, added, merged))
    }

    pub fn remove(&self, term: &str) -> Result<VoiceVocabularySnapshot, String> {
        let key = term.trim().to_ascii_lowercase();
        let mut snapshot = self.load();
        snapshot
            .terms
            .retain(|entry| entry.term.to_ascii_lowercase() != key);
        self.save(&snapshot.terms)?;
        Ok(snapshot)
    }
}

fn normalize_term(raw: &str) -> Option<String> {
    if raw.contains('\n') || raw.contains('\r') {
        return None;
    }
    let cleaned = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = cleaned.chars().count();
    if (1..=MAX_TERM_LEN).contains(&len) {
        Some(cleaned)
    } else {
        None
    }
}

fn normalize_aliases(raw: &[String], term_key: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    seen.insert(term_key.to_string());
    let mut out = Vec::new();
    for item in raw {
        if let Some(clean) = normalize_term(item) {
            let key = clean.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(clean);
                if out.len() >= MAX_ALIASES {
                    break;
                }
            }
        }
    }
    out
}

const STOP_WORDS: &[&str] = &[
    "src", "dist", "build", "target", "node_modules", "tests", "test", "docs", "scripts",
    "assets", "public", "static", "components", "utils", "types", "index", "main", "mod",
    "lib", "readme", "license", "package", "cargo", "tsconfig", "vite", "config", "common",
    "shared", "styles", "images", "icons", "fonts", "locales", "default", "internal",
];

/// Extracts high-signal technical names (workspace folder, Cargo/package names, distinct module/file stems)
/// from a local workspace directory without heavy indexing.
pub fn scan_workspace_terms(workspace_path: &Path, limit: usize) -> Vec<String> {
    if !workspace_path.is_dir() {
        return Vec::new();
    }
    let stop: HashSet<&str> = STOP_WORDS.iter().copied().collect();
    let mut counts: HashMap<String, (String, usize)> = HashMap::new();

    let mut bump = |candidate: &str, weight: usize| {
        let trimmed = candidate.trim();
        if trimmed.len() < 3 || trimmed.len() > 40 {
            return;
        }
        if !trimmed.chars().any(|c| c.is_ascii_alphabetic()) {
            return;
        }
        if !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return;
        }
        let lower = trimmed.to_ascii_lowercase();
        if stop.contains(lower.as_str()) {
            return;
        }
        counts
            .entry(lower)
            .and_modify(|(_, c)| *c += weight)
            .or_insert_with(|| (trimmed.to_string(), weight));
    };

    if let Some(root_name) = workspace_path.file_name().and_then(|n| n.to_str()) {
        bump(root_name, 5);
    }

    // Parse root package.json name if present.
    if let Ok(pkg_raw) = std::fs::read_to_string(workspace_path.join("package.json")) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&pkg_raw) {
            if let Some(name) = val.get("name").and_then(|v| v.as_str()) {
                let bare = name.trim_start_matches('@').split('/').next_back().unwrap_or(name);
                bump(bare, 6);
            }
        }
    }

    // Parse root Cargo.toml workspace/package name if present.
    if let Ok(cargo_raw) = std::fs::read_to_string(workspace_path.join("Cargo.toml")) {
        for line in cargo_raw.lines().take(80) {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("name = ") {
                let name = rest.trim().trim_matches('"');
                bump(name, 6);
            }
        }
    }

    // Shallow walk (depth <= 4, max 600 entries) to pick up crate/feature/component identifiers.
    let mut stack = vec![(workspace_path.to_path_buf(), 0usize)];
    let mut visited = 0usize;

    while let Some((dir, depth)) = stack.pop() {
        if depth > 4 || visited >= 600 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited >= 600 {
                break;
            }
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if path.is_dir() {
                if matches!(
                    lower.as_str(),
                    "node_modules" | "target" | "dist" | "build" | ".git" | "vendor" | "__pycache__"
                ) {
                    continue;
                }
                if name.contains('-') || name.contains('_') || is_camel_case(&name) {
                    bump(&name, 2);
                }
                stack.push((path, depth + 1));
            } else if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if is_camel_case(stem) && stem.len() >= 5 {
                    bump(stem, 1);
                }
            }
        }
    }

    let mut ranked: Vec<(String, usize)> = counts.into_values().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked.into_iter().take(limit).map(|(term, _)| term).collect()
}

fn is_camel_case(s: &str) -> bool {
    let has_upper = s.chars().any(|c| c.is_ascii_uppercase());
    let has_lower = s.chars().any(|c| c.is_ascii_lowercase());
    has_upper && has_lower
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vocabulary_add_merge_and_remove() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = VoiceVocabularyStore::new(dir.path());
        let (snap, added, merged) = store
            .add_entries(vec![(
                "SenseVoice".to_string(),
                vec!["sans voice".to_string()],
                "manual".to_string(),
            )])
            .expect("add");
        assert_eq!(added, 1);
        assert_eq!(merged, 0);
        assert_eq!(snap.terms.len(), 1);

        let (snap2, added2, merged2) = store
            .add_entries(vec![(
                "sensevoice".to_string(),
                vec!["sense voice".to_string()],
                "correction".to_string(),
            )])
            .expect("merge");
        assert_eq!(added2, 0);
        assert_eq!(merged2, 1);
        assert_eq!(snap2.terms[0].aliases.len(), 2);

        let snap3 = store.remove("SenseVoice").expect("remove");
        assert!(snap3.terms.is_empty());
    }
}
