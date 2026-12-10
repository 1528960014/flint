//! Deterministic text utilities shared by the Markdown store, the SQLite index,
//! hybrid retrieval, and consolidation.
//!
//! Tokenization intentionally handles CJK runs as both whole tokens and bigrams:
//! the SQLite FTS table uses the trigram tokenizer, and the in-process similarity
//! and MMR passes need the same notion of "term" for Chinese and Latin text.

use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::types::MEMORY_ENTRY_TITLE_MAX_CHARS;

const CJK_RANGES: [(char, char); 6] = [
    ('\u{3040}', '\u{30ff}'),
    ('\u{3400}', '\u{4dbf}'),
    ('\u{4e00}', '\u{9fff}'),
    ('\u{ac00}', '\u{d7af}'),
    ('\u{f900}', '\u{faff}'),
    ('\u{20000}', '\u{2a6df}'),
];

pub fn is_cjk(value: char) -> bool {
    CJK_RANGES
        .iter()
        .any(|(start, end)| (*start..=*end).contains(&value))
}

/// Collapse whitespace and normalize line endings. Keeps case so display text
/// stays verbatim; use [`tokenize`] for case-insensitive comparisons.
pub fn normalize_whitespace(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut pending_space = false;
    for character in value.replace("\r\n", "\n").replace('\r', "\n").chars() {
        if character.is_whitespace() {
            if !normalized.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            normalized.push(' ');
            pending_space = false;
        }
        normalized.push(character);
    }
    normalized
}

pub fn normalize_text(value: &str) -> String {
    normalize_whitespace(value).to_lowercase()
}

/// Split text into normalized tokens.
///
/// Latin words become lowercase tokens; CJK runs emit the full run plus
/// overlapping bigrams so sub-phrase matching works without a word segmenter.
pub fn tokenize(value: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut word = String::new();
    let mut cjk_run = String::new();

    let flush_word = |word: &mut String, tokens: &mut Vec<String>| {
        if word.is_empty() {
            return;
        }
        let token = word.to_lowercase();
        if !token.is_empty() {
            tokens.push(token);
        }
        word.clear();
    };
    let flush_cjk = |run: &mut String, tokens: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        let characters: Vec<char> = run.chars().collect();
        if characters.len() > 1 {
            tokens.push(run.clone());
        }
        if characters.len() <= 2 {
            tokens.push(run.clone());
        } else {
            for pair in characters.windows(2) {
                tokens.push(pair.iter().collect::<String>());
            }
        }
        run.clear();
    };

    for character in value.chars() {
        if is_cjk(character) {
            flush_word(&mut word, &mut tokens);
            cjk_run.push(character);
        } else if character.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            word.push(character);
        } else if character == '_' || character == '-' {
            flush_cjk(&mut cjk_run, &mut tokens);
            word.push(character);
        } else {
            flush_word(&mut word, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_word(&mut word, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);

    tokens.sort();
    tokens.dedup();
    tokens
}

pub fn token_set(value: &str) -> BTreeSet<String> {
    tokenize(value).into_iter().collect()
}

/// Whitespace-delimited query terms with surrounding punctuation removed.
/// Retrieval treats each term as a required substring (LIKE) or quoted phrase
/// (FTS trigram), so it must not explode CJK runs into bigrams here.
pub fn query_terms(query: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    for raw in query.split_whitespace() {
        let trimmed: String = raw
            .trim_matches(|character: char| !character.is_alphanumeric() && !is_cjk(character))
            .to_string();
        if trimmed.is_empty() {
            continue;
        }
        if !terms.contains(&trimmed) {
            terms.push(trimmed);
        }
    }
    terms
}

pub fn tokenize_query_terms(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    for raw in query.split_whitespace() {
        let trimmed =
            raw.trim_matches(|character: char| !character.is_alphanumeric() && !is_cjk(character));
        if trimmed.is_empty() {
            continue;
        }
        for token in tokenize(trimmed) {
            if token
                .chars()
                .any(|character| character.is_alphanumeric() || is_cjk(character))
                && !terms.contains(&token)
            {
                terms.push(token);
            }
        }
    }
    if terms.is_empty() {
        terms = tokenize(query);
    }
    terms
}

/// Similarity in `[0, 1]` that tolerates a short fact being contained in a
/// longer entry. Jaccard alone punishes length differences too harshly for
/// consolidation decisions.
pub fn text_similarity(left: &str, right: &str) -> f32 {
    token_set_similarity(&token_set(left), &token_set(right))
}

// Keep the same Jaccard/containment rule when callers already have token sets.
pub(crate) fn token_set_similarity(left: &BTreeSet<String>, right: &BTreeSet<String>) -> f32 {
    if left.is_empty() || right.is_empty() {
        return 0.0;
    }
    let common = left.intersection(right).count();
    let union = (left.len() + right.len() - common) as f32;
    let intersection = common as f32;
    let jaccard = intersection / union;
    let min_len = left.len().min(right.len()) as f32;
    let max_len = left.len().max(right.len()) as f32;
    // Containment makes a short duplicate merge with a slightly longer wording.
    // Require enough shared terms and comparable length so a generic two-token
    // phrase inside an unrelated long fact is not treated as a duplicate.
    let containment = if min_len >= 3.0 && intersection >= 3.0 && min_len / max_len >= 0.5 {
        intersection / min_len
    } else {
        0.0
    };
    jaccard.max(containment).clamp(0.0, 1.0)
}

pub fn cosine_similarity(left: &[f32], right: &[f32]) -> f32 {
    if left.len() != right.len() || left.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut left_norm = 0.0f32;
    let mut right_norm = 0.0f32;
    for (a, b) in left.iter().zip(right.iter()) {
        dot += a * b;
        left_norm += a * a;
        right_norm += b * b;
    }
    if left_norm <= f32::EPSILON || right_norm <= f32::EPSILON {
        return 0.0;
    }
    (dot / (left_norm.sqrt() * right_norm.sqrt())).clamp(-1.0, 1.0)
}

/// Truncate at a UTF-8 character boundary, appending `ellipsis` when the input
/// was shortened.
pub fn truncate_chars(value: &str, max_chars: usize, ellipsis: &str) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    let ellipsis_chars = ellipsis.chars().count();
    let take = max_chars.saturating_sub(ellipsis_chars);
    let truncated: String = value.chars().take(take).collect();
    if ellipsis_chars > max_chars {
        return truncated
            .chars()
            .chain(ellipsis.chars())
            .take(max_chars)
            .collect();
    }
    format!("{truncated}{ellipsis}")
}

/// Truncate so the result fits `max_bytes` when encoded as UTF-8. `ellipsis` is
/// included inside the budget.
pub fn truncate_bytes(value: &str, max_bytes: usize, ellipsis: &str) -> String {
    if max_bytes == 0 {
        return String::new();
    }
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let ellipsis = if ellipsis.len() > max_bytes {
        truncate_bytes(ellipsis, max_bytes, "")
    } else {
        ellipsis.to_string()
    };
    let budget = max_bytes.saturating_sub(ellipsis.len());
    let mut end = budget.min(value.len());
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    let mut truncated = String::with_capacity(end + ellipsis.len());
    truncated.push_str(&value[..end]);
    truncated.push_str(&ellipsis);
    truncated
}

pub fn derive_title(text: &str) -> String {
    let normalized = normalize_whitespace(text);
    if normalized.is_empty() {
        return "Memory".to_string();
    }
    let first_sentence = normalized
        .split_inclusive(['.', '!', '?', '。', '！', '？', '\n'])
        .next()
        .unwrap_or(&normalized)
        .trim();
    let candidate = if first_sentence.is_empty() {
        normalized.as_str()
    } else {
        first_sentence
    };
    truncate_chars(candidate, MEMORY_ENTRY_TITLE_MAX_CHARS, "…")
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn short_hash(value: &str, length: usize) -> String {
    sha256_hex(value.as_bytes())
        .chars()
        .take(length.max(1))
        .collect()
}

/// Stable identity for one concrete memory root. The derived index is shared by
/// every view of the app, so `Project` and `Assistant` rows from different
/// workspaces must never match each other's queries.
pub fn scope_key(root: &Path) -> String {
    // The key must identify one concrete directory, not one spelling of its
    // path. A workspace reopened as `C:\repo`, `C:/repo`, or through a symlink
    // must keep using the same index rows.
    sha256_hex(normalized_root(root).to_string_lossy().as_bytes())
}

fn normalized_root(root: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(root) {
        return canonical;
    }
    let absolute = if root.is_absolute() {
        root.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|current| current.join(root))
            .unwrap_or_else(|_| root.to_path_buf())
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

pub fn slugify(value: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;
    for character in value.chars() {
        if character.is_ascii_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(character.to_ascii_lowercase());
        } else if is_cjk(character) {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(character);
        } else {
            pending_dash = true;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        return format!("topic-{}", short_hash(value, 8));
    }
    let slug = truncate_chars(&slug, 64, "")
        .trim_end_matches('-')
        .to_string();
    if is_windows_reserved_name(&slug) {
        // `CON.md`, `NUL.md`, and the other device names are unusable on
        // Windows regardless of extension.
        return format!("topic-{slug}-{}", short_hash(value, 8));
    }
    slug
}

/// Windows device names are reserved with any extension. Topics and session
/// directories become file-system components, so they must avoid them on every
/// host to keep a synced workspace portable.
pub fn is_windows_reserved_name(value: &str) -> bool {
    let trimmed = value
        .trim_end_matches(|character: char| character == '.' || character == ' ')
        .to_ascii_uppercase();
    // Device names stay reserved with any extension (`NUL.log`), and Windows
    // ignores trailing spaces before the dot.
    let stem = trimmed.split('.').next().unwrap_or("");
    let stem = stem.trim_end_matches(' ');
    if stem.is_empty() {
        return false;
    }
    if matches!(
        stem,
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) {
        return true;
    }
    let bytes = stem.as_bytes();
    bytes.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && bytes[3].is_ascii_digit()
        && bytes[3] != b'0'
}

/// Escape a value for a single Markdown fact line. Newlines and tabs become
/// two-character escapes; backslashes are escaped first so the round trip is
/// lossless.
pub fn escape_inline(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => {}
            '\t' => escaped.push_str("\\t"),
            _ => escaped.push(character),
        }
    }
    escaped
}

pub fn unescape_inline(value: &str) -> String {
    let mut unescaped = String::with_capacity(value.len());
    let mut characters = value.chars();
    while let Some(character) = characters.next() {
        if character != '\\' {
            unescaped.push(character);
            continue;
        }
        match characters.next() {
            Some('n') => unescaped.push('\n'),
            Some('t') => unescaped.push('\t'),
            Some('\\') => unescaped.push('\\'),
            Some(other) => {
                unescaped.push('\\');
                unescaped.push(other);
            }
            None => unescaped.push('\\'),
        }
    }
    unescaped
}

pub fn mask_secret(secret: &str) -> String {
    let characters: Vec<char> = secret.chars().collect();
    if characters.is_empty() {
        return String::new();
    }
    if characters.len() <= 8 {
        return "••••••••".to_string();
    }
    let prefix: String = characters.iter().take(2).collect();
    let suffix: String = characters
        .iter()
        .skip(characters.len().saturating_sub(4))
        .collect();
    format!("{prefix}…{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_escape_round_trips() {
        let original = "line one\nline two\\n literal\tand \\ backslash";
        let escaped = escape_inline(original);
        assert!(!escaped.contains('\n'));
        assert_eq!(unescape_inline(&escaped), original);
    }

    #[test]
    fn cjk_tokens_include_bigrams() {
        let tokens = tokenize("用户偏好深色主题");
        assert!(tokens.contains(&"用户".to_string()));
        assert!(tokens.contains(&"主题".to_string()));
    }

    #[test]
    fn truncation_never_exceeds_its_budget() {
        assert_eq!(truncate_chars("abcdef", 0, "…"), "");
        assert_eq!(truncate_bytes("abcdef", 0, "…"), "");
        assert!(truncate_chars("abcdef", 1, "....").chars().count() <= 1);
        assert!(truncate_bytes("abcdef", 1, "....").len() <= 1);
        assert_eq!(truncate_chars("abcdef", 3, "…"), "ab…");
        assert_eq!(truncate_bytes("abcdef", 4, "…"), "a…");
    }

    #[test]
    fn windows_device_names_are_detected_with_extensions() {
        assert!(is_windows_reserved_name("CON"));
        assert!(is_windows_reserved_name("nul.log"));
        assert!(is_windows_reserved_name("Com9 .txt"));
        assert!(is_windows_reserved_name("LPT1"));
        assert!(!is_windows_reserved_name("COM0"));
        assert!(!is_windows_reserved_name("COM10"));
        assert!(!is_windows_reserved_name("console"));
        assert!(!is_windows_reserved_name(".log"));
    }

    #[test]
    fn slugify_avoids_windows_device_names() {
        let first = slugify("CON");
        assert_ne!(first, "con");
        assert!(first.starts_with("topic-con-"));
        assert_eq!(first, slugify("CON"));
    }

    #[test]
    fn similarity_prefers_containment() {
        let score = text_similarity(
            "the user prefers dark themes for every editor",
            "user prefers dark themes",
        );
        assert!(score > 0.7, "score={score}");
    }
}
