//! Host Port abstractions that keep `flint-kernel` 100% decoupled from Tauri and `openbitfun-*`.
//!
//! Any host (Flint Desktop, standalone CLI, ACP server, or future Ember shell) implements these
//! 5 thin async traits to plug workspace I/O (local or remote SSH), interactive permission gates,
//! user questions, Git turn checkpoints, live model catalogs, and streaming UI event sinks directly
//! into the shared microkernel.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::config::{BashPermissionPolicy, ProviderKind};
use crate::providers::StreamEvent;
use crate::session_tree::{CheckpointBoundary, EntryId};
use crate::shell::{detect_shell, run_shell_command, ShellRunRequest, ShellRunResult};

// ---------------------------------------------------------------------------------------------
// 1. WorkspacePort (Local + Remote SSH transparent abstraction)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStat {
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepMatch {
    pub path: String,
    pub line_number: u64,
    pub line_text: String,
}

impl GrepMatch {
    /// A display-only prefix: search the original line, then retain at most 500 scalars.
    pub fn preview(text: &str) -> std::borrow::Cow<'_, str> {
        use std::borrow::Cow;

        const LIMIT: usize = 500;
        const SUFFIX: &str = "… [line truncated]";
        if text.len() <= LIMIT {
            return Cow::Borrowed(text);
        }
        let suffix_chars = SUFFIX.chars().count();
        let Some((cut, _)) = text.char_indices().nth(LIMIT - suffix_chars) else {
            return Cow::Borrowed(text);
        };
        if text[cut..].chars().nth(suffix_chars).is_none() {
            return Cow::Borrowed(text);
        }
        Cow::Owned(format!("{}{SUFFIX}", &text[..cut]))
    }
}

#[derive(Debug, Clone)]
pub struct ExecCommandRequest {
    pub command: String,
    pub workdir: PathBuf,
    pub timeout_s: u64,
    pub env: HashMap<String, String>,
    pub output_path: Option<PathBuf>,
    pub output_max_chars: usize,
    pub shell_override: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("remote workspace error: {0}")]
    Remote(String),
    #[error("operation cancelled")]
    Cancelled,
}

/// A prefix of the requested UTF-8 lines, including their original terminators.
/// `None` means the reader stopped without observing EOF, not a guessed total.
#[derive(Debug)]
pub struct WorkspaceLineRead {
    pub text: String,
    pub total_lines: Option<u64>,
    /// The size budget cut the requested range (possibly in the middle of a line).
    pub truncated: bool,
}

/// Optional provider-side I/O, not permission to open the workspace path on the controller.
#[async_trait]
pub trait WorkspaceLineReader: Send + Sync {
    /// Read a 1-based inclusive range, returning at most `max_chars` Unicode scalars.
    /// Validate scanned text, including skipped lines; an unread suffix is not validated.
    async fn read_lines(
        &self,
        path: &Path,
        lines: std::ops::RangeInclusive<u64>,
        max_chars: usize,
        cancel: CancellationToken,
    ) -> Result<WorkspaceLineRead, WorkspaceError>;
}

#[async_trait]
pub trait WorkspacePort: Send + Sync {
    fn root_path(&self) -> &Path;
    fn is_remote(&self) -> bool {
        false
    }

    /// Advertise only if the workspace provider (including the peer, if remote)
    /// supports bounded line reads. Older ports retain their own `read_file` path.
    fn line_reader(&self) -> Option<&dyn WorkspaceLineReader> {
        None
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError>;
    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError>;

    /// Replace only if the original bytes still match. `Ok(false)` means conflict, not success.
    /// The fallback re-reads through this port, never the controller's filesystem. Serialize
    /// cooperating edits for the same root, but only a provider-side operation can close the
    /// gap between remote read and write against other clients.
    async fn write_file_if_unchanged(
        &self,
        path: &Path,
        expected: &[u8],
        content: &[u8],
    ) -> Result<bool, WorkspaceError> {
        use std::hash::{DefaultHasher, Hash, Hasher};

        // Bounded lock table; treat a remote root as an opaque key (do not canonicalize it).
        static LOCKS: [tokio::sync::Mutex<()>; 32] =
            [const { tokio::sync::Mutex::const_new(()) }; 32];
        let mut key = DefaultHasher::new();
        self.root_path().hash(&mut key);
        let _commit = LOCKS[key.finish() as usize % LOCKS.len()].lock().await;
        match self.read_file(path).await {
            Ok(current) if current == expected => {}
            Ok(_) => return Ok(false),
            Err(WorkspaceError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(false);
            }
            Err(err) => return Err(err),
        }
        self.write_file(path, content).await?;
        Ok(true)
    }

    /// Compare the original bytes at the provider's commit point and publish the whole
    /// replacement atomically. A stale or deleted target returns `Ok(false)` without
    /// publishing. Unlike the legacy single-edit fallback above, two separate port
    /// calls cannot implement this contract. Providers without it must fail closed.
    async fn atomic_write_file_if_unchanged(
        &self,
        _path: &Path,
        _expected: &[u8],
        _content: &[u8],
    ) -> Result<bool, WorkspaceError> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "this workspace does not support atomic conditional writes",
        )
        .into())
    }

    async fn remove_file(&self, path: &Path) -> Result<(), WorkspaceError>;
    async fn stat(&self, path: &Path) -> Result<WorkspaceStat, WorkspaceError>;
    async fn read_dir(&self, path: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError>;
    async fn glob(&self, pattern: &str, max_results: usize) -> Result<Vec<String>, WorkspaceError>;
    async fn grep(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<Vec<GrepMatch>, WorkspaceError>;
    /// As `grep`, plus whether the provider clipped any line before returning it.
    /// Existing hosts can keep returning full lines; the tool also bounds those.
    async fn grep_with_truncation(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<(Vec<GrepMatch>, bool), WorkspaceError> {
        Ok((self.grep(pattern, subdir, max_matches).await?, false))
    }
    async fn exec_command(
        &self,
        req: ExecCommandRequest,
        cancel: CancellationToken,
    ) -> Result<ShellRunResult, WorkspaceError>;
}

/// Built-in local filesystem + process-tree shell implementation of `WorkspacePort`.
pub struct LocalWorkspacePort {
    root: PathBuf,
}

impl LocalWorkspacePort {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn resolve(&self, path: &Path) -> PathBuf {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.root.join(path)
        }
    }
}

// Count LF terminators, plus one final unterminated line at EOF (str::lines semantics).
// A fragment need not start/end at a line boundary. Never collect skipped lines,
// and never allocate in proportion to a single, potentially unterminated, line.
struct LineWindow {
    lines: std::ops::RangeInclusive<u64>,
    chars_left: usize,
    complete_lines: u64,
    unterminated: bool,
    text: String,
    truncated: bool,
}

impl LineWindow {
    fn new(lines: std::ops::RangeInclusive<u64>, max_chars: usize) -> Self {
        Self {
            lines,
            chars_left: max_chars,
            complete_lines: 0,
            unterminated: false,
            text: String::new(),
            truncated: false,
        }
    }

    fn push(&mut self, chunk: &str) {
        for fragment in chunk.split_inclusive('\n') {
            if !self.truncated && self.lines.contains(&(self.complete_lines + 1)) {
                let keep = if fragment.len() <= self.chars_left {
                    fragment.len()
                } else {
                    fragment.char_indices().nth(self.chars_left).map_or(fragment.len(), |(i, _)| i)
                };
                let prefix = &fragment[..keep];
                self.text.push_str(prefix);
                self.chars_left -= prefix.chars().count();
                self.truncated = keep < fragment.len();
            }
            self.unterminated = !fragment.ends_with('\n');
            self.complete_lines += u64::from(!self.unterminated);
        }
    }

    fn done(&self) -> bool {
        self.complete_lines >= *self.lines.end() || self.truncated
    }

    fn finish(self, eof: bool) -> WorkspaceLineRead {
        WorkspaceLineRead {
            text: self.text,
            total_lines: eof.then_some(self.complete_lines + u64::from(self.unterminated)),
            truncated: self.truncated,
        }
    }
}

impl WorkspaceLineRead {
    /// For a legacy port that has already transferred and validated the complete file.
    /// Keep its exact total without building a file-sized line index or numbered body.
    pub fn from_text(text: &str, lines: std::ops::RangeInclusive<u64>, max_chars: usize) -> Self {
        let mut window = LineWindow::new(lines, max_chars);
        window.push(text);
        window.finish(true)
    }
}

const LINE_READ_BLOCK: usize = 8 * 1024;

fn stream_line_range(
    mut reader: impl std::io::Read,
    lines: std::ops::RangeInclusive<u64>,
    max_chars: usize,
    cancel: &CancellationToken,
) -> Result<WorkspaceLineRead, WorkspaceError> {
    use std::io::{Error, ErrorKind};

    let mut window = LineWindow::new(lines, max_chars);
    // At most three incomplete UTF-8 bytes carry into the next block.
    let mut buf = [0; LINE_READ_BLOCK + 3];
    let mut carry = 0;
    loop {
        if cancel.is_cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        // A one-scalar lookahead distinguishes an exact EOF from an unknown tail.
        // Count/validate the whole current block, but don't scan the tail for a total.
        let probing_eof = window.done();
        let want = if probing_eof { 1 } else { LINE_READ_BLOCK };
        let n = match reader.read(&mut buf[carry..carry + want]) {
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            result => result?,
        };
        let bytes = &buf[..carry + n];
        let text = match std::str::from_utf8(bytes) {
            Ok(text) => text,
            Err(e) if e.error_len().is_none() && n != 0 => {
                std::str::from_utf8(&bytes[..e.valid_up_to()]).expect("validated UTF-8 prefix")
            }
            Err(_) => return Err(Error::new(ErrorKind::InvalidData, "file is not valid UTF-8").into()),
        };
        if n == 0 || (probing_eof && !text.is_empty()) {
            return Ok(window.finish(n == 0));
        }
        window.push(text);
        let valid = text.len();
        carry = bytes.len() - valid;
        buf.copy_within(valid..valid + carry, 0);
    }
}

#[cfg(test)]
mod bounded_line_read_tests;

#[async_trait]
impl WorkspaceLineReader for LocalWorkspacePort {
    async fn read_lines(
        &self,
        path: &Path,
        lines: std::ops::RangeInclusive<u64>,
        max_chars: usize,
        cancel: CancellationToken,
    ) -> Result<WorkspaceLineRead, WorkspaceError> {
        let path = self.resolve(path);
        tokio::task::spawn_blocking(move || {
            let file = std::fs::File::open(path)?;
            stream_line_range(file, lines, max_chars, &cancel)
        })
        .await
        .map_err(|e| WorkspaceError::Io(std::io::Error::other(e)))?
    }
}

#[async_trait]
impl WorkspacePort for LocalWorkspacePort {
    fn root_path(&self) -> &Path {
        &self.root
    }

    fn line_reader(&self) -> Option<&dyn WorkspaceLineReader> {
        Some(self)
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError> {
        let full = self.resolve(path);
        Ok(tokio::fs::read(full).await?)
    }

    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError> {
        local_write::replace(self.resolve(path), None, content).await?;
        Ok(())
    }

    async fn write_file_if_unchanged(
        &self,
        path: &Path,
        expected: &[u8],
        content: &[u8],
    ) -> Result<bool, WorkspaceError> {
        self.atomic_write_file_if_unchanged(path, expected, content).await
    }

    async fn atomic_write_file_if_unchanged(
        &self,
        path: &Path,
        expected: &[u8],
        content: &[u8],
    ) -> Result<bool, WorkspaceError> {
        Ok(local_write::replace(self.resolve(path), Some(expected), content).await?)
    }

    async fn remove_file(&self, path: &Path) -> Result<(), WorkspaceError> {
        Ok(local_write::remove(self.resolve(path)).await?)
    }

    async fn stat(&self, path: &Path) -> Result<WorkspaceStat, WorkspaceError> {
        let full = self.resolve(path);
        match tokio::fs::metadata(&full).await {
            Ok(meta) => Ok(WorkspaceStat {
                exists: true,
                is_dir: meta.is_dir(),
                is_file: meta.is_file(),
                size_bytes: meta.len(),
            }),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(WorkspaceStat {
                exists: false,
                is_dir: false,
                is_file: false,
                size_bytes: 0,
            }),
            Err(err) => Err(WorkspaceError::Io(err)),
        }
    }

    async fn read_dir(&self, path: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError> {
        let full = self.resolve(path);
        let mut rd = tokio::fs::read_dir(&full).await?;
        let mut entries = Vec::new();
        while let Some(ent) = rd.next_entry().await? {
            let meta = ent.metadata().await.ok();
            entries.push(WorkspaceDirEntry {
                name: ent.file_name().to_string_lossy().into_owned(),
                path: ent.path().to_string_lossy().into_owned(),
                is_dir: meta.as_ref().is_some_and(|m| m.is_dir()),
                size_bytes: meta.map_or(0, |m| m.len()),
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    async fn glob(&self, pattern: &str, max_results: usize) -> Result<Vec<String>, WorkspaceError> {
        let root = self.root.clone();
        let pattern = pattern.to_string();
        tokio::task::spawn_blocking(move || {
            let matcher = globset::Glob::new(&pattern)
                .map_err(|e| WorkspaceError::InvalidPath(e.to_string()))?
                .compile_matcher();
            let mut results = Vec::new();
            for entry in ignore::WalkBuilder::new(&root).hidden(false).build().flatten() {
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let rel = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if matcher.is_match(&rel_str) {
                    results.push(rel_str);
                    if results.len() >= max_results {
                        break;
                    }
                }
            }
            Ok(results)
        })
        .await
        .map_err(|e| WorkspaceError::Remote(e.to_string()))?
    }

    async fn grep(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<Vec<GrepMatch>, WorkspaceError> {
        self.grep_with_truncation(pattern, subdir, max_matches)
            .await
            .map(|(matches, _)| matches)
    }

    async fn grep_with_truncation(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<(Vec<GrepMatch>, bool), WorkspaceError> {
        let root = self.root.clone();
        let base = subdir.map(|s| self.resolve(s)).unwrap_or_else(|| root.clone());
        let pattern = pattern.to_string();
        tokio::task::spawn_blocking(move || {
            use grep_regex::RegexMatcher;
            use grep_searcher::sinks::UTF8;
            use grep_searcher::Searcher;

            let matcher = RegexMatcher::new(&pattern)
                .map_err(|e| WorkspaceError::InvalidPath(e.to_string()))?;
            let mut matches = Vec::new();
            let mut line_truncated = false;
            let mut searcher = Searcher::new();

            for entry in ignore::WalkBuilder::new(&base).hidden(false).build().flatten() {
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let path = entry.path().to_path_buf();
                let rel = path
                    .strip_prefix(&root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                let _ = searcher.search_path(
                    &matcher,
                    &path,
                    UTF8(|line_num, line| {
                        if matches.len() < max_matches {
                            let preview =
                                GrepMatch::preview(line.trim_end_matches(&['\r', '\n'][..]));
                            line_truncated |= matches!(preview, std::borrow::Cow::Owned(_));
                            matches.push(GrepMatch {
                                path: rel.clone(),
                                line_number: line_num,
                                line_text: preview.into_owned(),
                            });
                            Ok(matches.len() < max_matches)
                        } else {
                            Ok(false)
                        }
                    }),
                );
                if matches.len() >= max_matches {
                    break;
                }
            }
            Ok((matches, line_truncated))
        })
        .await
        .map_err(|e| WorkspaceError::Remote(e.to_string()))?
    }

    async fn exec_command(
        &self,
        req: ExecCommandRequest,
        cancel: CancellationToken,
    ) -> Result<ShellRunResult, WorkspaceError> {
        let shell = detect_shell(req.shell_override.as_deref());
        let workdir = self.resolve(&req.workdir);
        let outfile = req.output_path.unwrap_or_else(|| {
            std::env::temp_dir().join(format!(
                "flint-cmd-{}.txt",
                uuid::Uuid::new_v4().simple()
            ))
        });
        let run_req = ShellRunRequest {
            command: &req.command,
            workdir: &workdir,
            outfile: &outfile,
            timeout_s: req.timeout_s,
            max_output_chars: req.output_max_chars,
            shell: &shell,
            env: req.env,
            cancel,
        };
        let result = run_shell_command(run_req).await?;
        #[cfg(windows)]
        let result =
            windows_capture::recover(result, outfile, req.command, req.output_max_chars).await?;
        Ok(result)
    }
}

mod local_write;

#[cfg(test)]
mod grep_tests {
    use super::*;
    use std::borrow::Cow;

    #[test]
    fn preview_borrows_exactly_at_the_scalar_limit() {
        let exact = "é🦀".repeat(250);
        assert!(matches!(GrepMatch::preview(&exact), Cow::Borrowed(s) if s == exact));
        for scalar in ["x", "🦀"] {
            let input = scalar.repeat(501);
            let preview = GrepMatch::preview(&input);
            let suffix = "… [line truncated]";
            assert_eq!(
                preview,
                format!("{}{suffix}", scalar.repeat(500 - suffix.chars().count()))
            );
        }
    }

    #[tokio::test]
    async fn local_grep_searches_the_whole_line_but_collects_only_the_preview() {
        let dir = tempfile::tempdir().unwrap();
        let suffix = "… [line truncated]";
        // A literal marker on an uncut line must not set the truncation flag.
        let literal = format!(
            "literal{}{suffix}",
            "界".repeat(500 - "literal".len() - suffix.chars().count())
        );
        let contents = format!("{literal}\r\n{}late_target\r\n", "🦀".repeat(8192));
        std::fs::write(dir.path().join("long.txt"), contents).unwrap();
        let ws = LocalWorkspacePort::new(dir.path());

        let (hits, clipped) = ws
            .grep_with_truncation("late_target", None, 10)
            .await
            .unwrap();
        assert!(clipped);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line_number, 2);
        assert_eq!(
            hits[0].line_text,
            format!("{}{suffix}", "🦀".repeat(500 - suffix.chars().count()))
        );

        let (hits, clipped) = ws.grep_with_truncation("literal", None, 10).await.unwrap();
        assert!(!clipped);
        assert_eq!(hits[0].line_text, literal);
    }
}

// The shell runner archives the original combined bytes (preceded by a UTF-8
// command header). Recover the Windows preview from that archive, not from an
// already lossy String. Never rewrite the archive or touch an SSH result.
#[cfg(windows)]
mod windows_capture {
    use super::ShellRunResult;
    use crate::transcript::truncate_middle;
    use std::borrow::Cow;
    use std::fs::File;
    use std::io::{self, Read, Seek, SeekFrom};
    use std::path::{Path, PathBuf};

    // Bound a recovery read even if a detached child is still appending.
    const MAX_BYTES: u64 = 4_000_000;

    pub(super) async fn recover(
        mut run: ShellRunResult,
        path: PathBuf,
        command: String,
        limit: usize,
    ) -> io::Result<ShellRunResult> {
        // An invalid sequence in the hidden middle can affect both the encoding
        // choice and the character count, even when the shown text has no U+FFFD.
        let hidden_middle = limit != 0 && run.total_chars > limit;
        if run.cancelled
            || (!hidden_middle && !run.formatted_output.contains(char::REPLACEMENT_CHARACTER))
        {
            return Ok(run);
        }

        tokio::task::spawn_blocking(move || {
            match read_preview(&path, &command) {
                Ok(Some(body)) => {
                    run.total_chars = body.chars().count();
                    let shown = truncate_middle(&body, limit, Some(&path.to_string_lossy()));
                    // Keep the runner's actual exit/timeout footer.
                    let footer = run.formatted_output.rsplit('\n').next().unwrap_or_default();
                    run.formatted_output = if shown.trim().is_empty() {
                        footer.to_owned()
                    } else {
                        format!("{}\n{footer}", shown.trim_end_matches('\n'))
                    };
                }
                Ok(None) => {}
                // Losing a race with an archive move must not lose the command's exit status.
                Err(error) => tracing::debug!(%error, "Original shell capture no longer available"),
            }
            run
        })
        .await
        .map_err(io::Error::other)
    }

    fn read_preview(path: &Path, command: &str) -> io::Result<Option<String>> {
        let mut file = File::open(path)?;
        let header_len = b"$ ".len() + command.len() + b"\n".len();
        let mut header = vec![0; header_len];
        file.read_exact(&mut header)?;
        if header
            .strip_prefix(b"$ ")
            .and_then(|s| s.strip_suffix(b"\n"))
            != Some(command.as_bytes())
        {
            return Ok(None); // Never present bytes from an unrelated replacement file.
        }
        let size = file.metadata()?.len().saturating_sub(header_len as u64);
        let mut read = |offset: u64, count: u64| -> io::Result<Vec<u8>> {
            file.seek(SeekFrom::Start(header_len as u64 + offset))?;
            let mut buf = vec![0; count as usize];
            file.read_exact(&mut buf)?;
            Ok(buf)
        };
        if size <= MAX_BYTES {
            let bytes = read(0, size)?;
            if std::str::from_utf8(&bytes).is_ok() && size + header_len as u64 <= MAX_BYTES {
                return Ok(None); // Genuine U+FFFD or already-correct UTF-8 preview.
            }
            return Ok(Some(decode_window(&bytes, false, false)));
        }
        let half = MAX_BYTES / 2;
        let head = decode_window(&read(0, half)?, false, true);
        let tail = decode_window(&read(size - half, half)?, true, false);
        Ok(Some(format!(
            "{head}\n…[{} bytes omitted here; full output: {}]…\n{tail}",
            size - MAX_BYTES,
            path.display()
        )))
    }

    fn decode_window(bytes: &[u8], cut_left: bool, cut_right: bool) -> String {
        if let Ok(text) = std::str::from_utf8(bytes) {
            return text.to_owned();
        }
        let mut decoded = String::with_capacity(bytes.len());
        let mut offset = 0;
        // stdout and stderr share a capture and can have different encodings.
        for line in bytes.split_inclusive(|&b| b == b'\n') {
            let left = cut_left && offset == 0;
            offset += line.len();
            let right = cut_right && offset == bytes.len();
            decoded.push_str(&decode_line(line, left, right));
        }
        decoded
    }

    fn decode_line(bytes: &[u8], cut_left: bool, cut_right: bool) -> Cow<'_, str> {
        // Only shave an incomplete UTF-8 code point at an artificial read edge.
        let mut utf8 = bytes;
        if cut_left {
            let skip = bytes
                .iter()
                .take(3)
                .take_while(|&&b| b & 0xC0 == 0x80)
                .count();
            utf8 = &bytes[skip..];
        }
        match std::str::from_utf8(utf8) {
            Ok(s) => return Cow::Borrowed(s),
            Err(e) if cut_right && e.error_len().is_none() => {
                return String::from_utf8_lossy(&utf8[..e.valid_up_to()]);
            }
            Err(_) => {}
        }

        // GB18030 characters are at most four bytes wide. Try the intact
        // window first; only its artificial edge may bisect a character.
        let trim = if cut_left || cut_right {
            3.min(bytes.len())
        } else {
            0
        };
        for n in 0..=trim {
            let slice = if cut_left {
                &bytes[n..]
            } else {
                &bytes[..bytes.len() - n]
            };
            if let Some(s) = decode_legacy(slice) {
                return Cow::Owned(s);
            }
        }
        String::from_utf8_lossy(bytes)
    }

    fn decode_legacy(bytes: &[u8]) -> Option<String> {
        // NLS is part of Windows; no new crate or Cargo feature is needed.
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn MultiByteToWideChar(
                cp: u32,
                flags: u32,
                src: *const u8,
                len: i32,
                dest: *mut u16,
                capacity: i32,
            ) -> i32;
        }
        const CP_GB18030: u32 = 54936;
        const CP_GBK: u32 = 936;
        const MB_ERR_INVALID_CHARS: u32 = 8;
        let len = i32::try_from(bytes.len()).ok()?;
        // Both encodings need at most one UTF-16 code unit per input byte.
        let mut wide = vec![0_u16; bytes.len()];
        for cp in [CP_GB18030, CP_GBK] {
            // SAFETY: both buffers are live for this synchronous call; the lengths
            // are in bytes and u16 elements respectively, not NUL-terminated.
            let written = unsafe {
                MultiByteToWideChar(
                    cp,
                    MB_ERR_INVALID_CHARS,
                    bytes.as_ptr(),
                    len,
                    wide.as_mut_ptr(),
                    len,
                )
            };
            if written > 0 {
                if let Ok(s) = String::from_utf16(&wide[..written as usize]) {
                    return Some(s);
                }
            }
        }
        None
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn distinguishes_utf8_gbk_gb18030_and_malformed_output() {
            let mut mixed = "UTF-8: 中文�\n".as_bytes().to_vec();
            mixed.extend_from_slice(b"GBK: \xd6\xd0\xce\xc4\nGB18030: \x94\x39\xfc\x36\nbad: \xff");
            assert_eq!(
                decode_window(&mixed, false, false),
                "UTF-8: 中文�\nGBK: 中文\nGB18030: 😀\nbad: �"
            );
        }

        #[tokio::test]
        async fn gbk_only_in_hidden_middle_is_counted_before_character_truncation() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("capture.txt");
            let mut archive = "$ 运行\n".as_bytes().to_vec();
            archive.extend_from_slice(b"A\xd6\xd0\xce\xc4Z");
            std::fs::write(&path, &archive).unwrap();
            let run = ShellRunResult {
                exit_code: 7,
                killed_by_timeout: false,
                cancelled: false,
                duration_s: 1.0,
                total_chars: String::from_utf8_lossy(b"A\xd6\xd0\xce\xc4Z")
                    .chars()
                    .count(),
                formatted_output: "A\n…[hidden]…\nZ\n[exit 7, 1.0s]".into(),
            };
            let result = recover(run, path.clone(), "运行".into(), 2).await.unwrap();
            assert_eq!(result.total_chars, 4);
            assert_eq!(
                result.formatted_output,
                format!(
                    "A\n…[2 chars truncated; full output: {}]…\nZ\n[exit 7, 1.0s]",
                    path.display()
                )
            );
            assert_eq!(std::fs::read(path).unwrap(), archive);
        }

        #[test]
        fn artificial_read_cuts_do_not_recode_valid_utf8_as_legacy_text() {
            assert_eq!(decode_window(b"\xe4\xb8\xad\xe6\x96", false, true), "中");
            assert_eq!(decode_window(b"\x96\x87\xe4\xb8\xad", true, false), "中");
        }
    }
}

// ---------------------------------------------------------------------------------------------
// 2. PermissionPort & UserInputPort
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PermissionIntent {
    ReadPath { path: String },
    WritePath { path: String },
    DeletePath { path: String },
    ExecShell { command: String, workdir: String },
    Network { target: String },
    Subagent { preset_id: String },
    Custom { action: String, detail: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalDecision {
    Allow,
    Deny(String),
}

#[derive(Debug, Clone)]
pub struct PermissionRequest {
    pub call_id: String,
    pub tool_name: String,
    pub description: String,
    pub intents: Vec<PermissionIntent>,
    pub policy: BashPermissionPolicy,
}

#[async_trait]
pub trait PermissionPort: Send + Sync {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision;
}

#[derive(Default)]
pub struct AutoApprovePermissionPort;

#[async_trait]
impl PermissionPort for AutoApprovePermissionPort {
    async fn authorize(&self, _req: PermissionRequest) -> ApprovalDecision {
        ApprovalDecision::Allow
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionItem {
    pub question: String,
    #[serde(default)]
    pub options: Vec<UserQuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionRequest {
    pub call_id: String,
    pub questions: Vec<UserQuestionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionResponse {
    pub answers: HashMap<String, Value>,
    pub cancelled: bool,
}

#[async_trait]
pub trait UserInputPort: Send + Sync {
    async fn ask_user(&self, req: UserQuestionRequest) -> Result<UserQuestionResponse, String>;
}

// ---------------------------------------------------------------------------------------------
// 3. CheckpointPort
// ---------------------------------------------------------------------------------------------

#[async_trait]
pub trait CheckpointPort: Send + Sync {
    async fn capture_boundary(
        &self,
        session_id: &str,
        turn_id: &str,
        turn_index: u64,
        boundary: CheckpointBoundary,
    ) -> Option<String>;

    async fn record_file_mutation(
        &self,
        _session_id: &str,
        _turn_id: &str,
        _path: &Path,
        _before_sha: Option<&str>,
        _after_sha: Option<&str>,
    ) {
    }
}

#[derive(Default)]
pub struct NoopCheckpointPort;

#[async_trait]
impl CheckpointPort for NoopCheckpointPort {
    async fn capture_boundary(
        &self,
        _session_id: &str,
        _turn_id: &str,
        _turn_index: u64,
        _boundary: CheckpointBoundary,
    ) -> Option<String> {
        None
    }
}

// ---------------------------------------------------------------------------------------------
// 4. ModelCatalogPort
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogEntry {
    pub id: String,
    pub name: String,
    pub provider_label: Option<String>,
    pub description: Option<String>,
    pub context_window: Option<u64>,
    pub supported_reasoning_efforts: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct ResolvedModelConfig {
    pub usage_labels: crate::config::ModelUsageLabels,
    pub id: String,
    pub model_name: String,
    pub provider: ProviderKind,
    pub api_base: String,
    pub request_url: Option<String>,
    pub api_key: Option<String>,
    pub custom_headers: HashMap<String, String>,
    pub skip_ssl_verify: bool,
    pub proxy_url: Option<String>,
    pub proxy_username: Option<String>,
    pub proxy_password: Option<String>,
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u32>,
    pub default_reasoning_effort: Option<String>,
    pub catalog_request: Option<crate::config::CatalogRequestPolicy>,
}

impl ResolvedModelConfig {
    /// Apply connection settings and their ledger identity together. A child model override
    /// must never inherit the parent's catalog id or channel while using its own endpoint.
    /// A catalog policy owns model/static defaults; reasoning_effort then represents only a
    /// session override.
    pub fn apply_to(self, cfg: &mut crate::config::KernelConfig) {
        cfg.metadata.insert("catalog_model_id".into(), self.id);
        cfg.usage_labels = self.usage_labels;
        cfg.model = self.model_name;
        cfg.provider = self.provider;
        cfg.api_base = self.api_base;
        cfg.request_url = self.request_url;
        cfg.api_key = self.api_key;
        cfg.custom_headers = self.custom_headers;
        cfg.skip_ssl_verify = self.skip_ssl_verify;
        cfg.proxy_url = self.proxy_url;
        cfg.proxy_username = self.proxy_username;
        cfg.proxy_password = self.proxy_password;
        cfg.context_window = self.context_window;
        cfg.max_output_tokens = self.max_output_tokens;
        cfg.catalog_request = self.catalog_request;
        cfg.reasoning_effort = if cfg.catalog_request.is_none() {
            self.default_reasoning_effort
        } else {
            None
        };
    }
}

#[async_trait]
pub trait ModelCatalogPort: Send + Sync + 'static {
    async fn list_models(&self) -> Vec<ModelCatalogEntry>;
    async fn default_model_id(&self) -> Option<String>;
    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig>;
}

// ---------------------------------------------------------------------------------------------
// 5. EventSinkPort & KernelEvent
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum KernelEvent {
    Log(String),
    TurnStarted {
        manual_compaction: bool,
        session_id: String,
        turn_id: String,
        turn_index: u64,
    },
    ModelRoundStarted {
        turn_id: String,
        round_index: u64,
        model: String,
        provider: ProviderKind,
    },
    Stream(StreamEvent),
    UsageUpdated {
        model_config_id: Option<String>,
        reported_total_tokens: Option<u64>,
        cached_tokens_available: bool,
        cache_write_tokens: u64,
        is_subagent: bool,
        input_tokens: u64,
        cached_tokens: u64,
        output_tokens: u64,
        reasoning_tokens: u64,
        context_tokens: u64,
        context_window: Option<u64>,
        compression_threshold: Option<u64>,
        total_cost_usd: f64,
        cost_known: bool,
    },
    ToolStarted {
        call_id: String,
        tool_name: String,
        effective_tool_name: Option<String>,
        input: Value,
        description: String,
    },
    ToolProgress {
        call_id: String,
        tool_name: String,
        message: String,
        percentage: Option<f32>,
    },
    ToolStreamChunk {
        call_id: String,
        tool_name: String,
        data: Value,
    },
    ToolCompleted {
        call_id: String,
        tool_name: String,
        effective_tool_name: Option<String>,
        duration_ms: u64,
        result_text: String,
        structured_result: Option<Value>,
        output_path: Option<PathBuf>,
        blocked: bool,
        is_error: bool,
    },
    SteeringInjected {
        steering_id: String,
        text: String,
    },
    CompactionStarted {
        compression_id: String,
        context_window: u64,
        tokens_before: u64,
        reason: String,
    },
    CompactionProgress {
        stage: &'static str,
    },
    CompactionCompleted {
        summary: String,
        receipt: crate::session_tree::CompactionReceipt,
        count: usize,
        tokens_before: u64,
        tokens_after_est: u64,
    },
    CompactionFailed {
        error: String,
    },
    CacheBreak {
        round: u64,
        prev_cached_tokens: u64,
        curr_cached_tokens: u64,
        drop_tokens: u64,
        reason: String,
    },
    BranchSwitched {
        new_leaf_id: EntryId,
    },
    ModeSwitched {
        from_preset: String,
        to_preset: String,
    },
    Retry {
        reason: String,
        status: Option<u16>,
        wait_s: f64,
        attempt: u32,
        max_retries: Option<u32>,
        layer: String,
    },
    TurnCompleted {
        session_id: String,
        turn_id: String,
        status: String,
        summary: String,
    },
}

/// Optional operation for sinks that can retract a live, uncommitted model round.
pub trait StreamDraftRollback: Send + Sync {
    /// Discard this round's streamed text, reasoning and item boundaries *before*
    /// subsequent deltas arrive. Never touch a previous round, committed history
    /// or tool activity. Return false if the round is sealed or cannot be reset.
    fn discard(&self, session_id: &str, turn_id: &str, round_index: u64) -> bool;
}

/// A single accepted model response. This is deliberately not a reference to KernelConfig:
/// event sinks must not receive API keys, proxy credentials, headers or signed URL queries.
pub struct ModelCallUsage<'a> {
    pub request_id: uuid::Uuid,
    pub turn_id: &'a str,
    pub model_config_id: Option<&'a str>,
    pub effective_model_name: String,
    pub response_model: Option<&'a str>,
    pub provider: ProviderKind,
    pub labels: &'a crate::config::ModelUsageLabels,
    pub endpoint: Option<String>,
    pub workspace_id: Option<&'a str>,
    pub assistant_id: Option<&'a str>,
    pub is_subagent: bool,
    pub tokens: &'a crate::pricing::TurnUsage,
}

impl<'a> ModelCallUsage<'a> {
    pub(crate) fn new(
        turn_id: &'a str,
        config: &'a crate::config::KernelConfig,
        response: &'a crate::providers::NormalizedResponse,
    ) -> Self {
        let metadata = |key: &str| config.metadata.get(key).map(String::as_str);
        Self {
            // A cold retry of the same turn id is a new physical call, even if a crash
            // preceded the SessionMeta checkpoint. Never use its cumulative call count as identity.
            request_id: uuid::Uuid::new_v4(),
            turn_id,
            model_config_id: metadata("catalog_model_id"),
            effective_model_name: config.deployment_model(),
            response_model: response.model.as_deref().filter(|s| !s.is_empty()),
            provider: config.provider,
            labels: &config.usage_labels,
            endpoint: config.usage_endpoint(),
            workspace_id: metadata("workspace_id"),
            assistant_id: metadata("assistant_id"),
            is_subagent: metadata("is_subagent") == Some("true"),
            tokens: &response.usage,
        }
    }
}

#[async_trait]
pub trait EventSinkPort: Send + Sync {
    fn emit(&self, event: KernelEvent);

    /// One accepted provider response (also used by the compaction summarizer). This hook
    /// is never replayed from transcripts, UI events, or cumulative SessionMeta counters.
    /// Implementations must not propagate persistence failures into model execution.
    async fn record_model_usage(&self, _receipt: ModelCallUsage<'_>) {}

    /// Append-only sinks cannot undo a published token. When stream retries are
    /// enabled the kernel stages their deltas until it accepts a complete attempt.
    /// Opt in only if every downstream consumer honors the ordered discard.
    fn stream_draft_rollback(&self) -> Option<&dyn StreamDraftRollback> {
        None
    }
}

#[derive(Default)]
pub struct NoopEventSink;

impl EventSinkPort for NoopEventSink {
    fn emit(&self, _event: KernelEvent) {}
}

/// Bundled host services injected into one `KernelSession`.
#[derive(Clone)]
pub struct HostPorts {
    pub workspace: Arc<dyn WorkspacePort>,
    pub permissions: Arc<dyn PermissionPort>,
    pub user_input: Option<Arc<dyn UserInputPort>>,
    pub checkpoints: Arc<dyn CheckpointPort>,
    pub events: Arc<dyn EventSinkPort>,
}

impl HostPorts {
    pub fn local_default(workdir: impl Into<PathBuf>) -> Self {
        Self {
            workspace: Arc::new(LocalWorkspacePort::new(workdir)),
            permissions: Arc::new(AutoApprovePermissionPort),
            user_input: None,
            checkpoints: Arc::new(NoopCheckpointPort),
            events: Arc::new(NoopEventSink),
        }
    }
}
