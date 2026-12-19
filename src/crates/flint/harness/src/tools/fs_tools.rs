//! Workspace-transparent filesystem `KernelTool`s (`Read`, `Edit`, `Write`, `Delete`, `Ls`, `FileStats`).
//!
//! Every tool routes exclusively through `ctx.ports.workspace` (`WorkspacePort`), so local
//! workspaces and remote SSH workspaces work identically with zero remote binary installation.

use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{json, Value};
use similar::TextDiff;

use flint_kernel::transcript::{sha256_hex, truncate_middle};
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolOutput, ToolUpdateSink,
};

use flint_kernel::ports::{WorkspaceError, WorkspaceLineRead};

const DEFAULT_READ_LIMIT_LINES: u64 = 800;
const MAX_READ_CHARS: usize = 48_000;

fn required_path(input: &Value, tool_name: &str) -> Result<String, ToolError> {
    input
        .get("path")
        .or_else(|| input.get("file_path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| ToolError::InvalidInput(format!("{tool_name} requires a non-empty `path`")))
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

// WorkspacePort has stat and whole-file reads, but no prefix read. Don't transfer a
// large image (especially over SSH) just to inspect its header.
const MAX_IMAGE_PROBE_BYTES: u64 = 1024 * 1024;

fn image_format_from_extension(path: &std::path::Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpeg"),
        "gif" => Some("gif"),
        "webp" => Some("webp"),
        "bmp" => Some("bmp"),
        _ => None,
    }
}

// Read only headers, never decode pixels or an animation. A missing/truncated
// header is not evidence of a particular size.
fn image_format_from_header(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if b.starts_with(b"\xff\xd8\xff") {
        Some("jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("gif")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else if b.starts_with(b"BM") {
        Some("bmp")
    } else {
        None
    }
}

fn jpeg_dimensions(b: &[u8]) -> Option<(u32, u32)> {
    let mut rest = b.strip_prefix(b"\xff\xd8")?;
    loop {
        rest = rest.strip_prefix(&[0xff])?;
        while rest.first() == Some(&0xff) {
            rest = &rest[1..];
        }
        let (&marker, segment) = rest.split_first()?;
        match marker {
            0x00 | 0xd9 | 0xda => return None, // not a marker, end of image, or scan data
            0x01 | 0xd0..=0xd7 => {
                rest = segment;
                continue;
            }
            _ => {}
        }
        let len = u16::from_be_bytes(segment.get(..2)?.try_into().ok()?) as usize;
        let payload = segment.get(2..len)?;
        if (0xc0..=0xcf).contains(&marker) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            let [_, h1, h2, w1, w2, ..] = *payload else {
                return None;
            };
            return Some((
                u16::from_be_bytes([w1, w2]).into(),
                u16::from_be_bytes([h1, h2]).into(),
            ));
        }
        rest = &segment[len..];
    }
}

fn image_dimensions(format: &str, b: &[u8]) -> Option<(u32, u32)> {
    let le16 = |p: usize| Some(u16::from_le_bytes(b.get(p..p + 2)?.try_into().ok()?));
    let le32 = |p: usize| Some(u32::from_le_bytes(b.get(p..p + 4)?.try_into().ok()?));
    let be32 = |p: usize| Some(u32::from_be_bytes(b.get(p..p + 4)?.try_into().ok()?));
    let (w, h) = match format {
        "png" if b.get(8..16)? == b"\0\0\0\rIHDR" => (be32(16)?, be32(20)?),
        "gif" => (le16(6)?.into(), le16(8)?.into()),
        "jpeg" => jpeg_dimensions(b)?,
        "bmp" => match le32(14)? {
            12 => (le16(18)?.into(), le16(20)?.into()), // BITMAPCOREHEADER
            40.. => (
                (le32(18)? as i32).try_into().ok()?,
                (le32(22)? as i32).checked_abs()? as u32,
            ),
            _ => return None,
        },
        "webp" => match b.get(12..16)? {
            b"VP8X" => {
                let le24 = |p: usize| {
                    let [a, b, c] = *b.get(p..p + 3)? else {
                        return None;
                    };
                    Some(u32::from_le_bytes([a, b, c, 0]))
                };
                (le24(24)? + 1, le24(27)? + 1)
            }
            b"VP8L" if b.get(20) == Some(&0x2f) => {
                let bits = le32(21)?;
                ((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
            }
            b"VP8 " if b.get(23..26)? == b"\x9d\x01\x2a" => {
                ((le16(26)? & 0x3fff).into(), (le16(28)? & 0x3fff).into())
            }
            _ => return None,
        },
        _ => return None,
    };
    (w > 0 && h > 0).then_some((w, h))
}

fn image_hint(path: &str, extension: &str, size: Option<u64>, bytes: Option<&[u8]>) -> ToolOutput {
    let header = bytes.and_then(image_format_from_header);
    let format = header.unwrap_or(extension);
    let dims = header.zip(bytes).and_then(|(f, b)| image_dimensions(f, b));
    let origin = if header.is_some() {
        "header"
    } else {
        "extension"
    };
    let byte_count = size.map_or_else(|| "size unreported".into(), |n| format!("{n} bytes"));
    let pixels = dims.map_or_else(
        || "dimensions unavailable".into(),
        |(w, h)| format!("{w}x{h} px"),
    );
    // Native provider.tool_result currently forwards text, not ToolOutput.images.
    ToolOutput {
        content_for_llm: format!(
            "Read {path}: {format} (from {origin}), {byte_count}, {pixels}. Metadata only; no pixels were attached. Use `view_image` with this path if available, or attach the image to the conversation."
        ),
        structured_result: Some(json!({
            "kind": "image", "path": path, "format": format, "format_source": origin,
            "size_bytes": size, "width": dims.map(|d| d.0), "height": dims.map(|d| d.1),
            "suggested_tool": "view_image",
        })),
        ..Default::default()
    }
}

#[derive(Default)]
pub struct ReadTool;

#[async_trait]
impl KernelTool for ReadTool {
    fn name(&self) -> &str {
        "Read"
    }

    fn description(&self) -> String {
        "Read a UTF-8 text file from the workspace with optional 1-based line range (`start_line`, `end_line` or `offset`/`limit`). Returns line-numbered content for text, or metadata and viewing guidance for PNG, JPEG, GIF, WebP and BMP images.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path." },
                "start_line": { "type": "integer", "minimum": 1, "description": "Optional 1-based start line (inclusive)." },
                "offset": { "type": "integer", "minimum": 1, "description": "1-based alias for start_line." },
                "end_line": { "type": "integer", "minimum": 1, "description": "Optional 1-based end line (inclusive)." },
                "limit": { "type": "integer", "minimum": 1, "description": "Optional max lines to read (default 800)." }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn transient_retry_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Read {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Read")?;
        let path = PathBuf::from(&path_str);
        let workspace = &ctx.ports.workspace;
        let read_error = |e| ToolError::Execution(format!("Read {path_str}: {e}"));
        if let Some(format) = image_format_from_extension(&path) {
            let stat = workspace.stat(&path).await.map_err(read_error)?;
            if !stat.exists {
                return Err(ToolError::Execution(format!(
                    "Read {path_str}: file does not exist"
                )));
            }
            if !stat.is_file {
                return Err(ToolError::Execution(format!(
                    "Read {path_str}: not a regular file"
                )));
            }
            // Zero may also mean the remote host did not report a length; do
            // not turn that into an unbounded download for a dimensions hint.
            if stat.size_bytes == 0 || stat.size_bytes > MAX_IMAGE_PROBE_BYTES {
                let size =
                    (stat.size_bytes != 0 || !workspace.is_remote()).then_some(stat.size_bytes);
                return Ok(image_hint(&path_str, format, size, None));
            }
            let bytes = workspace.read_file(&path).await.map_err(read_error)?;
            let size = bytes.len() as u64;
            let probe = (size <= MAX_IMAGE_PROBE_BYTES).then_some(bytes.as_slice());
            return Ok(image_hint(&path_str, format, Some(size), probe));
        }

        let start_1 = input
            .get("start_line")
            .or_else(|| input.get("offset"))
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1);
        let limit = input
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_READ_LIMIT_LINES)
            .clamp(1, 2000);
        let end_1 = input
            .get("end_line")
            .and_then(Value::as_u64)
            .map(|v| v.max(start_1))
            .unwrap_or_else(|| start_1.saturating_add(limit - 1));
        let range = start_1..=end_1;
        let read_text = async {
            if let Some(reader) = workspace.line_reader() {
                // The negotiated reader owns the path. Don't retry its errors as whole-file reads.
                reader
                    .read_lines(&path, range, MAX_READ_CHARS, ctx.cancel.clone())
                    .await
                    .map_err(|err| match err {
                        WorkspaceError::Cancelled => ToolError::Cancelled,
                        WorkspaceError::Io(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                            ToolError::Execution(format!("Read {path_str}: {e}"))
                        }
                        other => read_error(other),
                    })
            } else {
                let bytes = workspace.read_file(&path).await.map_err(read_error)?;
                let text = std::str::from_utf8(&bytes).map_err(|_| {
                    ToolError::Execution(format!("Read {path_str}: file is not valid UTF-8"))
                })?;
                Ok(WorkspaceLineRead::from_text(text, range, MAX_READ_CHARS))
            }
        };
        let window = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            result = read_text => result?,
        };

        let total_lines = window.total_lines;
        if total_lines == Some(0) {
            return Ok(ToolOutput {
                content_for_llm: format!("File {path_str} is empty (0 lines)."),
                structured_result: Some(json!({
                    "path": path_str,
                    "total_lines": 0,
                    "start_line": 0,
                    "end_line": 0
                })),
                ..Default::default()
            });
        }
        if let Some(total_lines) = total_lines.filter(|&n| start_1 > n) {
            return Ok(ToolOutput::error(format!(
                "Read {path_str}: start_line {start_1} exceeds total lines ({total_lines})."
            )));
        }

        use std::fmt::Write as _;
        let end_1 = start_1.saturating_add(window.text.lines().count().saturating_sub(1) as u64);
        let mut body = match total_lines {
            Some(n) => format!("Showing lines {start_1}-{end_1} of {n} ({path_str}):\n"),
            None => format!("Showing lines {start_1}-{end_1} ({path_str}; total lines unknown):\n"),
        };
        for (n, line) in (start_1..=end_1).zip(window.text.lines()) {
            writeln!(body, "{n}: {line}").expect("writing to String cannot fail");
        }
        if window.truncated {
            body.push_str("… [range truncated]\n");
        }

        // The numbered window is bounded by the port, but the heading, line
        // numbers and notices also count against the final character budget.
        let display_truncated = body.len() > MAX_READ_CHARS && body.chars().count() > MAX_READ_CHARS;
        if display_truncated {
            const NOTE: &str = "\n… [output truncated] …\n";
            let keep = MAX_READ_CHARS - NOTE.chars().count();
            let head = body.char_indices().nth(keep / 2).unwrap().0;
            let tail = body.char_indices().rev().nth(keep - keep / 2 - 1).unwrap().0;
            body.replace_range(head..tail, NOTE);
        }
        let mut result = json!({
            "path": path_str,
            "total_lines": total_lines,
            "start_line": start_1,
            "end_line": end_1,
        });
        if window.truncated || display_truncated {
            result["truncated"] = json!(true);
        }
        Ok(ToolOutput {
            content_for_llm: body,
            structured_result: Some(result),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct EditTool;

fn has_bare_lf(text: &str) -> bool {
    text.split_inclusive('\n')
        .any(|line| line.ends_with('\n') && !line.ends_with("\r\n"))
}

fn edit_text(text: &str, crlf: bool) -> std::borrow::Cow<'_, str> {
    if crlf && has_bare_lf(text) {
        text.replace("\r\n", "\n").replace('\n', "\r\n").into()
    } else {
        text.into()
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct EditHunk<'a> {
    old_string: &'a str,
    new_string: &'a str,
    #[serde(default)]
    replace_all: bool,
}

fn edit_hunks(input: &Value) -> Result<Vec<EditHunk<'_>>, ToolError> {
    use serde::Deserialize;

    let hunks = if let Some(edits) = input.get("edits") {
        if ["old_string", "new_string", "replace_all"]
            .iter()
            .any(|key| input.get(*key).is_some())
        {
            return Err(ToolError::InvalidInput(
                "Edit: use either top-level replacement fields or `edits`, not both".into(),
            ));
        }
        let edits = edits.as_array().filter(|v| !v.is_empty()).ok_or_else(|| {
            ToolError::InvalidInput("Edit: `edits` must be a non-empty array".into())
        })?;
        edits
            .iter()
            .enumerate()
            .map(|(i, v)| {
                if !v.is_object() {
                    return Err(ToolError::InvalidInput(format!(
                        "Edit hunk {} must be a replacement object", i + 1
                    )));
                }
                EditHunk::deserialize(v)
                    .map_err(|e| ToolError::InvalidInput(format!("Edit hunk {}: {e}", i + 1)))
            })
            .collect::<Result<Vec<_>, _>>()?
    } else {
        let field = |key: &str| {
            input.get(key).and_then(Value::as_str)
                .ok_or_else(|| ToolError::InvalidInput(format!("Edit requires `{key}`")))
        };
        vec![EditHunk {
            old_string: field("old_string")?,
            new_string: field("new_string")?,
            replace_all: input.get("replace_all").and_then(Value::as_bool).unwrap_or(false),
        }]
    };
    if let Some(i) = hunks.iter().position(|h| h.old_string.is_empty()) {
        return Err(ToolError::InvalidInput(format!(
            "Edit hunk {}: `old_string` must not be empty (use Write to create/overwrite files)", i + 1
        )));
    }
    Ok(hunks)
}

// All coordinates refer to the original UTF-8 bytes, never an intermediate edit.
#[derive(Clone, Copy)]
struct EditSpan {
    start: usize,
    end: usize,
    hunk: usize, // one-based, as reported to the caller
}

const MAX_EDIT_CANDIDATES: usize = 8;

fn edit_matches<'a>(
    before: &'a str,
    needle: &'a str,
    hunk: usize,
) -> impl Iterator<Item = EditSpan> + 'a {
    before
        .match_indices(needle)
        .map(move |(start, matched)| EditSpan {
            start,
            end: start + matched.len(),
            hunk,
        })
}

// Diagnostic hints only: on a miss, show literal context from the first or last
// nonblank line if present. Never use a partial match to apply an edit.
fn missing_edit_context(before: &str, old: &str, hunk: usize) -> Vec<EditSpan> {
    let mut lines = old.lines().filter(|line| !line.trim().is_empty());
    let first = lines.next();
    for anchor in first.into_iter().chain(lines.next_back()) {
        if anchor != old {
            let hints: Vec<_> = edit_matches(before, anchor, hunk)
                .take(MAX_EDIT_CANDIDATES)
                .collect();
            if !hints.is_empty() {
                return hints;
            }
        }
    }
    Vec::new()
}

fn edit_conflict(
    path: &str,
    before: &str,
    hunk: Option<usize>,
    reason: &str,
    message: &str,
    spans: &[EditSpan],
) -> ToolOutput {
    let bytes = before.as_bytes();
    let newlines = |s: &[u8]| s.iter().filter(|&&b| b == b'\n').count();
    let mut labels = Vec::new();
    let ranges: Vec<_> = spans
        .iter()
        .map(|s| {
            // Inclusive lines, half-open bytes. A matched trailing CRLF belongs to the
            // preceding line. Work in bytes so a final multibyte scalar is safe too.
            let start_line = 1 + newlines(&bytes[..s.start]);
            let end_line = start_line + newlines(&bytes[s.start..s.end - 1]);
            labels.push(format!(
                "hunk {}: lines {start_line}-{end_line} (bytes {}..{})",
                s.hunk, s.start, s.end
            ));
            json!({
                "hunk": s.hunk, "start_line": start_line, "end_line": end_line,
                "start_byte": s.start, "end_byte": s.end,
            })
        })
        .collect();
    let mut detail = json!({
        "path": path, "reason": reason, "candidate_ranges": ranges,
        "range_source": "original_snapshot",
    });
    let scope = if let Some(hunk) = hunk {
        detail["hunk"] = json!(hunk);
        format!("hunk {hunk}: ")
    } else {
        String::new()
    };
    let candidates = if labels.is_empty() {
        "none".to_owned()
    } else {
        labels.join(", ")
    };
    ToolOutput {
        structured_result: Some(detail),
        ..ToolOutput::error(format!(
            "Edit {path}: {scope}{message} No changes applied. Candidate ranges in the original snapshot (up to {MAX_EDIT_CANDIDATES}): {candidates}."
        ))
    }
}

struct EditPlan {
    after: String,
    occurrences: usize,
    snapshot_ranges: Vec<EditSpan>,
}

fn plan_edits(path: &str, before: &str, hunks: &[EditHunk<'_>]) -> Result<EditPlan, ToolOutput> {
    let has_crlf = before.contains("\r\n");
    let pure_crlf = has_crlf && !has_bare_lf(before);

    let mut spans: Vec<EditSpan> = Vec::new();
    let mut replacements = Vec::with_capacity(hunks.len());
    for (i, edit) in hunks.iter().enumerate() {
        // In a CRLF file even an exact single-line match can insert new lines.
        // In a mixed file keep the legacy literal-first, CRLF-on-miss behavior.
        let crlf = pure_crlf
            || (has_crlf && edit.old_string.contains('\n') && !before.contains(edit.old_string));
        let old = edit_text(edit.old_string, crlf);
        let new = edit_text(edit.new_string, crlf);
        let hunk = i + 1;
        let start = spans.len();
        let mut matches = edit_matches(before, &old, hunk);
        if edit.replace_all && hunks.len() > 1 {
            spans.extend(matches.by_ref()); // all spans needed to check inter-hunk overlap
        } else {
            spans.extend(matches.by_ref().take(MAX_EDIT_CANDIDATES));
        }
        let candidates = &spans[start..];
        let occurrences = candidates.len() + matches.count();
        if occurrences == 0 {
            return Err(edit_conflict(
                path,
                before,
                Some(hunk),
                "not_found",
                "`old_string` not found in file. Any ranges shown match context only.",
                &missing_edit_context(before, &old, hunk),
            ));
        }
        if occurrences > 1 && !edit.replace_all {
            let message = format!(
                "`old_string` matched {occurrences} locations; provide more surrounding context or set `replace_all: true`."
            );
            return Err(edit_conflict(
                path,
                before,
                Some(hunk),
                "ambiguous",
                &message,
                candidates,
            ));
        }
        if !edit.replace_all {
            // match_indices skips overlapping occurrences. A nominally unique
            // "aba" in "ababa" is still ambiguous. Any other start must be
            // inside this match, so inspect at most one extra needle's bytes.
            let first = candidates[0];
            let mut end = before.len().min(first.end.saturating_add(old.len() - 1));
            while !before.is_char_boundary(end) {
                end -= 1;
            }
            if let Some(offset) = before[first.start..end]
                .rfind(old.as_ref())
                .filter(|&n| n > 0)
            {
                let start = first.start + offset;
                let last = EditSpan {
                    start,
                    end: start + old.len(),
                    hunk,
                };
                return Err(edit_conflict(
                    path,
                    before,
                    Some(hunk),
                    "ambiguous",
                    "overlapping occurrences of `old_string`; provide more surrounding context.",
                    &[first, last],
                ));
            }
        }
        if hunks.len() == 1 {
            return Ok(EditPlan {
                after: before.replace(old.as_ref(), new.as_ref()),
                occurrences,
                snapshot_ranges: spans,
            });
        }
        replacements.push(new);
    }

    spans.sort_unstable_by_key(|s| (s.start, s.hunk));
    if let Some(pair) = spans.windows(2).find(|p| p[0].end > p[1].start) {
        let hunk = pair[0].hunk.max(pair[1].hunk);
        let other = pair[0].hunk.min(pair[1].hunk);
        let message = format!("overlaps hunk {other}; use disjoint matches in the original file.");
        return Err(edit_conflict(
            path,
            before,
            Some(hunk),
            "overlap",
            &message,
            pair,
        ));
    }
    let mut after = String::with_capacity(before.len());
    let mut cursor = 0;
    for span in &spans {
        after.push_str(&before[cursor..span.start]);
        after.push_str(&replacements[span.hunk - 1]);
        cursor = span.end;
    }
    after.push_str(&before[cursor..]);
    Ok(EditPlan {
        after,
        occurrences: spans.len(),
        snapshot_ranges: spans.iter().take(MAX_EDIT_CANDIDATES).copied().collect(),
    })
}

#[async_trait]
impl KernelTool for EditTool {
    fn name(&self) -> &str {
        "Edit"
    }

    fn description(&self) -> String {
        "Edit one existing file and return a unified diff. Supply either `old_string` and `new_string` or a non-empty `edits` array. All hunks match the original file, not earlier replacements. Matches must be unique unless that hunk sets `replace_all`. A batch requires disjoint matches and an atomic conditional write; any conflict leaves the file untouched.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path." },
                "old_string": { "type": "string", "minLength": 1, "description": "Exact existing text for a single edit. Omit when using edits." },
                "new_string": { "type": "string", "description": "Replacement text for a single edit." },
                "replace_all": { "type": "boolean", "description": "Replace all occurrences for a single edit (default false)." },
                "edits": {
                    "type": "array", "minItems": 1,
                    "description": "Apply these hunks together to the one path. Do not mix with top-level replacement fields.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "old_string": { "type": "string", "minLength": 1 },
                            "new_string": { "type": "string" },
                            "replace_all": { "type": "boolean" }
                        },
                        "required": ["old_string", "new_string"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::WritePath { path }]
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Edit {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Edit")?;
        let hunks = edit_hunks(&input)?;
        let path = PathBuf::from(&path_str);
        let workspace = &ctx.ports.workspace;
        let io_error = |e| ToolError::Execution(format!("Edit {path_str}: {e}"));
        let raw_before = workspace.read_file(&path).await.map_err(io_error)?;
        let before = String::from_utf8(raw_before).map_err(|_| {
            ToolError::Execution(format!("Edit {path_str}: file is not valid UTF-8"))
        })?;
        let EditPlan {
            after,
            occurrences,
            snapshot_ranges,
        } = match plan_edits(&path_str, &before, &hunks) {
            Ok(plan) => plan,
            Err(conflict) => return Ok(conflict),
        };

        // An array opts into the atomic contract even when it contains a single hunk.
        let committed = if input.get("edits").is_some() {
            workspace
                .atomic_write_file_if_unchanged(&path, before.as_bytes(), after.as_bytes())
                .await
        } else {
            workspace
                .write_file_if_unchanged(&path, before.as_bytes(), after.as_bytes())
                .await
        }
        .map_err(io_error)?;
        if !committed {
            // The provider compared whole-file bytes; it did not identify a failing hunk.
            return Ok(edit_conflict(
                &path_str,
                &before,
                None,
                "stale",
                "write conflict: the file changed since it was read. Re-read it and retry.",
                &snapshot_ranges,
            ));
        }
        let before_sha = sha256_hex(before.as_bytes());
        let after_sha = sha256_hex(after.as_bytes());

        ctx.ports
            .checkpoints
            .record_file_mutation(
                &ctx.session_id,
                &ctx.turn_id,
                &path,
                Some(&before_sha),
                Some(&after_sha),
            )
            .await;

        let diff = TextDiff::from_lines(&before, &after)
            .unified_diff()
            .context_radius(2)
            .header(&format!("a/{path_str}"), &format!("b/{path_str}"))
            .to_string();

        let (mut added, mut removed) = (0usize, 0usize);
        for line in diff.lines() {
            if line.starts_with('+') && !line.starts_with("+++") {
                added += 1;
            } else if line.starts_with('-') && !line.starts_with("---") {
                removed += 1;
            }
        }

        let summary = format!(
            "Updated {path_str} ({occurrences} replacement(s), +{added}/-{removed} lines).\n{}",
            truncate_middle(&diff, 12_000, None)
        );

        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(json!({
                "path": path_str,
                "replacements": occurrences,
                "hunks_applied": hunks.len(),
                "lines_added": added,
                "lines_removed": removed,
                "diff": diff,
            })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct WriteTool;

#[async_trait]
impl KernelTool for WriteTool {
    fn name(&self) -> &str {
        "Write"
    }

    fn description(&self) -> String {
        "Create a new file or overwrite an existing file in the workspace with UTF-8 content. Parent directories are created automatically.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path." },
                "content": { "type": "string", "description": "Full UTF-8 file contents to write." }
            },
            "required": ["path", "content"],
            "additionalProperties": false
        })
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::WritePath { path }]
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Write {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Write")?;
        let content = input
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("Write requires `content`".into()))?;

        let path = PathBuf::from(&path_str);
        let before_sha = ctx
            .ports
            .workspace
            .read_file(&path)
            .await
            .ok()
            .map(|b| sha256_hex(&b));

        let bytes = content.as_bytes();
        let after_sha = sha256_hex(bytes);
        ctx.ports
            .workspace
            .write_file(&path, bytes)
            .await
            .map_err(|e| ToolError::Execution(format!("Write {path_str}: {e}")))?;

        ctx.ports
            .checkpoints
            .record_file_mutation(
                &ctx.session_id,
                &ctx.turn_id,
                &path,
                before_sha.as_deref(),
                Some(&after_sha),
            )
            .await;

        let line_count = content.lines().count();
        let action = if before_sha.is_some() {
            "Overwrote"
        } else {
            "Created"
        };
        Ok(ToolOutput {
            content_for_llm: format!("{action} {path_str} ({line_count} lines, {} bytes).", bytes.len()),
            structured_result: Some(json!({
                "path": path_str,
                "created": before_sha.is_none(),
                "lines": line_count,
                "bytes": bytes.len(),
            })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct DeleteTool;

#[async_trait]
impl KernelTool for DeleteTool {
    fn name(&self) -> &str {
        "Delete"
    }

    fn description(&self) -> String {
        "Delete a file from the workspace.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path to delete." }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::DeletePath { path }]
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Delete {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Delete")?;
        let path = PathBuf::from(&path_str);
        let before_sha = ctx
            .ports
            .workspace
            .read_file(&path)
            .await
            .ok()
            .map(|b| sha256_hex(&b));

        ctx.ports
            .workspace
            .remove_file(&path)
            .await
            .map_err(|e| ToolError::Execution(format!("Delete {path_str}: {e}")))?;

        ctx.ports
            .checkpoints
            .record_file_mutation(
                &ctx.session_id,
                &ctx.turn_id,
                &path,
                before_sha.as_deref(),
                None,
            )
            .await;

        Ok(ToolOutput {
            content_for_llm: format!("Deleted {path_str}."),
            structured_result: Some(json!({ "path": path_str, "deleted": true })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Ls & FileStats
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct LsTool;

#[async_trait]
impl KernelTool for LsTool {
    fn name(&self) -> &str {
        "Ls"
    }

    fn description(&self) -> String {
        "List files and subdirectories inside a workspace directory.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Directory path (defaults to workspace root `.`)." }
            },
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn transient_retry_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input.get("path").and_then(Value::as_str).unwrap_or(".");
        format!("List {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = input
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        let entries = ctx
            .ports
            .workspace
            .read_dir(&PathBuf::from(path_str))
            .await
            .map_err(|e| ToolError::Execution(format!("Ls {path_str}: {e}")))?;

        let mut lines = Vec::with_capacity(entries.len());
        for ent in &entries {
            if ent.is_dir {
                lines.push(format!("{}/", ent.name));
            } else {
                lines.push(format!("{} ({} B)", ent.name, ent.size_bytes));
            }
        }
        Ok(ToolOutput {
            content_for_llm: if lines.is_empty() {
                format!("{path_str} is empty.")
            } else {
                lines.join("\n")
            },
            structured_result: Some(json!({ "path": path_str, "entries": entries })),
            ..Default::default()
        })
    }
}

#[derive(Default)]
pub struct FileStatsTool;

#[async_trait]
impl KernelTool for FileStatsTool {
    fn name(&self) -> &str {
        "FileStats"
    }

    fn description(&self) -> String {
        "Inspect file or directory metadata (existence, kind, byte size).".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute path." }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn transient_retry_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input.get("path").and_then(Value::as_str).unwrap_or("path");
        format!("Stat {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "FileStats")?;
        let st = ctx
            .ports
            .workspace
            .stat(&PathBuf::from(&path_str))
            .await
            .map_err(|e| ToolError::Execution(format!("FileStats {path_str}: {e}")))?;

        let summary = if !st.exists {
            format!("{path_str}: does not exist")
        } else if st.is_dir {
            format!("{path_str}: directory")
        } else {
            format!("{path_str}: file ({} bytes)", st.size_bytes)
        };
        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(json!({ "path": path_str, "stat": st })),
            ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};

    fn fs_ctx(root: &std::path::Path) -> ToolCtx {
        ToolCtx {
            session_id: "fs-test".into(),
            session_dir: root.join("session"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: KernelConfig {
                workdir: root.to_path_buf(),
                ..Default::default()
            }
            .into(),
            ports: HostPorts::local_default(root),
            cancel: Default::default(),
        }
    }

    async fn read(ctx: &ToolCtx, input: Value) -> Result<ToolOutput, ToolError> {
        ReadTool.execute(input, ctx, noop_update_sink()).await
    }

    #[tokio::test]
    async fn read_image_returns_metadata_not_binary_text_or_pixels() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = fs_ctx(dir.path());
        // IHDR (512 x 300); no image decoder or valid pixel stream should be needed.
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x02\0\0\0\x01\x2c";
        std::fs::write(dir.path().join("preview.PNG"), png).unwrap();
        let out = read(&ctx, json!({"path":"preview.PNG", "start_line":99}))
            .await
            .unwrap();
        assert!(!out.is_error && out.images.is_empty());
        assert!(
            out.content_for_llm.contains("512x300 px")
                && out.content_for_llm.contains("view_image")
        );
        assert_eq!(
            out.structured_result.unwrap(),
            json!({
                "kind":"image", "path":"preview.PNG", "format":"png", "format_source":"header",
                "size_bytes":24, "width":512, "height":300, "suggested_tool":"view_image"
            })
        );
    }

    #[test]
    fn image_headers_are_best_effort_and_use_content_not_just_the_suffix() {
        let jpeg = b"\xff\xd8\xff\xe1\0\x04xx\xff\xff\xc2\0\x0b\x08\0\x03\0\x02\x01\x01\x11\0";
        let bmp = b"BM\0\0\0\0\0\0\0\0\0\0\0\0\x28\0\0\0\x02\0\0\0\xfd\xff\xff\xff";
        for (format, bytes) in [
            ("jpeg", jpeg.as_slice()),
            ("gif", b"GIF89a\x02\0\x03\0".as_slice()),
            ("bmp", bmp.as_slice()),
            (
                "webp",
                b"RIFF\x16\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\x01\0\0\x02\0\0".as_slice(),
            ),
            (
                "webp",
                b"RIFF\x0e\0\0\0WEBPVP8L\x05\0\0\0\x2f\x01\x80\0\0\0".as_slice(),
            ),
            (
                "webp",
                b"RIFF\x16\0\0\0WEBPVP8 \x0a\0\0\0\0\0\0\x9d\x01\x2a\x02\0\x03\0".as_slice(),
            ),
        ] {
            let data = image_hint(
                "mislabeled.png",
                "png",
                Some(bytes.len() as u64),
                Some(bytes),
            )
            .structured_result
            .unwrap();
            assert_eq!(data["format"], format);
            assert_eq!(data["width"], 2);
            assert_eq!(data["height"], 3);
            for n in 0..bytes.len() {
                // Truncated headers from failed/interrupted writes must never panic.
                let _ = image_hint("partial.png", "png", Some(n as u64), Some(&bytes[..n]));
            }
        }
        assert!(jpeg_dimensions(b"\xff\xd8\xff\xe1\0\x01").is_none());
        for ext in ["PNG", "jpg", "JPEG", "gif", "webP", "bmp"] {
            assert!(image_format_from_extension(&PathBuf::from(format!("test.{ext}"))).is_some());
        }
    }

    #[tokio::test]
    async fn read_large_or_unrecognized_image_reports_only_known_facts() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = fs_ctx(dir.path());
        let path = dir.path().join("huge.jpg");
        std::fs::write(&path, b"GIF89a\x02\0\x03\0").unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(MAX_IMAGE_PROBE_BYTES + 1).unwrap();
        drop(file);
        for (name, size) in [("huge.jpg", MAX_IMAGE_PROBE_BYTES + 1), ("broken.gif", 2)] {
            if name == "broken.gif" {
                std::fs::write(dir.path().join(name), [0xff, 0xff]).unwrap();
            }
            let out = read(&ctx, json!({"path": name})).await.unwrap();
            assert!(!out.is_error && out.images.is_empty());
            let data = out.structured_result.unwrap();
            assert_eq!(data["size_bytes"], size);
            assert_eq!(data["format_source"], "extension");
            assert!(data["width"].is_null() && data["height"].is_null());
        }
        assert!(read(&ctx, json!({"path":"missing.png"})).await.is_err());
    }

    mod read_only_remote {
        use super::*;
        use flint_kernel::{
            shell::ShellRunResult, ExecCommandRequest, GrepMatch, WorkspaceDirEntry,
            WorkspaceError, WorkspacePort, WorkspaceStat,
        };
        use std::{
            path::Path,
            sync::atomic::{AtomicBool, Ordering},
        };
        use tokio_util::sync::CancellationToken;

        pub(super) enum ReadOnlyRemote {
            StatOnly(u64),
            LegacyText(&'static [u8]),
            Range(flint_kernel::ports::LocalWorkspacePort),
            EditSnapshot(AtomicBool),
        }

        #[async_trait]
        impl WorkspacePort for ReadOnlyRemote {
            fn root_path(&self) -> &Path {
                Path::new("/remote")
            }
            fn line_reader(&self) -> Option<&dyn flint_kernel::ports::WorkspaceLineReader> {
                match self {
                    Self::Range(port) => port.line_reader(),
                    _ => None,
                }
            }
            fn is_remote(&self) -> bool {
                true
            }
            async fn stat(&self, p: &Path) -> Result<WorkspaceStat, WorkspaceError> {
                assert_eq!(p, Path::new("/remote/preview.png"));
                let Self::StatOnly(size) = self else {
                    unreachable!()
                };
                Ok(WorkspaceStat {
                    exists: true,
                    is_dir: false,
                    is_file: true,
                    size_bytes: *size,
                })
            }
            async fn read_file(&self, _: &Path) -> Result<Vec<u8>, WorkspaceError> {
                match self {
                    Self::StatOnly(_) => panic!("metadata-only probe attempted to download file"),
                    Self::LegacyText(bytes) => Ok(bytes.to_vec()),
                    Self::Range(_) => panic!("negotiated text read attempted a whole-file read"),
                    Self::EditSnapshot(seen) => Ok(if seen.swap(true, Ordering::SeqCst) {
                        b"external change
"
                        .to_vec()
                    } else {
                        b"old
"
                        .to_vec()
                    }),
                }
            }
            async fn write_file(&self, _: &Path, _: &[u8]) -> Result<(), WorkspaceError> {
                unreachable!()
            }
            async fn remove_file(&self, _: &Path) -> Result<(), WorkspaceError> {
                unreachable!()
            }
            async fn read_dir(&self, _: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError> {
                unreachable!()
            }
            async fn glob(&self, _: &str, _: Option<&Path>, _: usize) -> Result<Vec<String>, WorkspaceError> {
                unreachable!()
            }
            async fn grep(
                &self,
                _: &str,
                _: Option<&Path>,
                _: usize,
            ) -> Result<Vec<GrepMatch>, WorkspaceError> {
                unreachable!()
            }
            async fn exec_command(
                &self,
                _: ExecCommandRequest,
                _: CancellationToken,
            ) -> Result<ShellRunResult, WorkspaceError> {
                unreachable!()
            }
        }
    }

    #[tokio::test]
    async fn read_does_not_download_large_or_unsized_remote_images() {
        let dir = tempfile::tempdir().unwrap();
        let mut ctx = fs_ctx(dir.path());
        for size in [0, MAX_IMAGE_PROBE_BYTES + 1] {
            ctx.ports.workspace =
                std::sync::Arc::new(read_only_remote::ReadOnlyRemote::StatOnly(size));
            let out = read(&ctx, json!({"path":"/remote/preview.png"}))
                .await
                .unwrap();
            let data = out.structured_result.unwrap();
            assert_eq!(data["size_bytes"].as_u64(), (size != 0).then_some(size));
            assert!(data["width"].is_null() && data["height"].is_null());
        }
    }

    #[tokio::test]
    async fn edit_refuses_an_externally_changed_snapshot_before_writeback() {
        let dir = tempfile::tempdir().unwrap();
        let mut ctx = fs_ctx(dir.path());
        ctx.ports.workspace =
            std::sync::Arc::new(read_only_remote::ReadOnlyRemote::EditSnapshot(false.into()));
        let result = EditTool
            .execute(
                json!({"path":"/remote/file", "old_string":"old", "new_string":"new"}),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(result.is_error);
        assert!(result.content_for_llm.contains("write conflict"));
    }

    #[tokio::test]
    async fn read_preserves_utf8_line_ranges_and_other_binary_errors() {
        use read_only_remote::ReadOnlyRemote;
        let controller = tempfile::tempdir().unwrap();
        let provider = tempfile::tempdir().unwrap();
        let mut ctx = fs_ctx(controller.path());
        let range_port = || {
            ReadOnlyRemote::Range(flint_kernel::ports::LocalWorkspacePort::new(provider.path()))
        };
        let input = json!({"path":"note.txt", "offset":2, "limit":1});
        assert_eq!(ReadTool.input_schema()["properties"]["offset"]["minimum"], 1);
        for (source, expected, data) in [
            (
                "one\r\ncafé\r\nthree".as_bytes(),
                "Showing lines 2-2 of 3 (note.txt):\n2: café\n",
                Some(json!({"path":"note.txt","total_lines":3,"start_line":2,"end_line":2})),
            ),
            (
                b"".as_slice(),
                "File note.txt is empty (0 lines).",
                Some(json!({"path":"note.txt","total_lines":0,"start_line":0,"end_line":0})),
            ),
            (
                b"one\n".as_slice(),
                "Read note.txt: start_line 2 exceeds total lines (1).",
                None,
            ),
        ] {
            std::fs::write(provider.path().join("note.txt"), source).unwrap();
            for port in [range_port(), ReadOnlyRemote::LegacyText(source)] {
                ctx.ports.workspace = std::sync::Arc::new(port);
                let out = read(&ctx, input.clone()).await.unwrap();
                assert_eq!(out.content_for_llm, expected);
                assert_eq!(out.is_error, data.is_none());
                assert_eq!(out.structured_result, data);
            }
        }

        std::fs::write(provider.path().join("odd.bin"), [0xff]).unwrap();
        for port in [range_port(), ReadOnlyRemote::LegacyText(&[0xff])] {
            ctx.ports.workspace = std::sync::Arc::new(port);
            let err = read(&ctx, json!({"path":"odd.bin"})).await.unwrap_err();
            assert_eq!(err.to_string(), "Read odd.bin: file is not valid UTF-8");
        }
    }

    #[tokio::test]
    async fn read_negotiated_range_bounds_numbered_output_without_inventing_a_total() {
        use std::io::Write as _;
        let controller = tempfile::tempdir().unwrap();
        let provider = tempfile::tempdir().unwrap();
        let mut file = std::fs::File::create(provider.path().join("large.txt")).unwrap();
        write!(file, "{}{}", "row\n".repeat(100), "界".repeat(MAX_READ_CHARS + 1)).unwrap();
        file.set_len(8 * 1024 * 1024).unwrap();
        drop(file);

        let mut ctx = fs_ctx(controller.path());
        ctx.ports.workspace = std::sync::Arc::new(read_only_remote::ReadOnlyRemote::Range(
            flint_kernel::ports::LocalWorkspacePort::new(provider.path()),
        ));
        let first = read(&ctx, json!({"path":"large.txt","end_line":100})).await.unwrap();
        let rows: String = (1..=100).map(|n| format!("{n}: row\n")).collect();
        assert_eq!(
            first.content_for_llm,
            format!("Showing lines 1-100 (large.txt; total lines unknown):\n{rows}")
        );
        assert_eq!(
            first.structured_result.unwrap(),
            json!({"path":"large.txt","start_line":1,"end_line":100,"total_lines":null})
        );

        let input = json!({"path":"large.txt","offset":101,"limit":100});
        let long_line = read(&ctx, input.clone()).await.unwrap();
        assert!(long_line.content_for_llm.chars().count() <= MAX_READ_CHARS);
        assert!(long_line.content_for_llm.contains("101: 界"));
        assert!(long_line.content_for_llm.contains("truncated"));
        assert_eq!(
            long_line.structured_result.unwrap(),
            json!({"path":"large.txt","start_line":101,"end_line":101,"total_lines":null,"truncated":true})
        );

        ctx.cancel.cancel();
        assert!(matches!(read(&ctx, input).await, Err(ToolError::Cancelled)));
    }

    async fn edit(before: &str, old: &str, new: &str, replace_all: bool) -> (ToolOutput, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.txt");
        std::fs::write(&path, before).unwrap();
        let ctx = fs_ctx(dir.path());
        let output = EditTool
            .execute(
                json!({
                    "path": "sample.txt",
                    "old_string": old,
                    "new_string": new,
                    "replace_all": replace_all,
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        (output, std::fs::read_to_string(path).unwrap())
    }

    #[tokio::test]
    async fn edit_lf_patch_preserves_crlf_file() {
        let (out, after) = edit("first\r\nold\r\nlast\r\n", "old\nlast", "new\nend", false).await;
        assert!(!out.is_error, "{}", out.content_for_llm);
        assert_eq!(after, "first\r\nnew\r\nend\r\n");
    }

    #[tokio::test]
    async fn edit_crlf_fallback_preserves_mixed_endings_eof_and_diff() {
        let (out, after) = edit(
            "header\nkeep\r\nold\r\ntail",
            "keep\nold",
            "keep\nnew\r\nextra",
            false,
        )
        .await;
        assert!(!out.is_error, "{}", out.content_for_llm);
        assert_eq!(after, "header\nkeep\r\nnew\r\nextra\r\ntail");
        let result = out.structured_result.unwrap();
        assert_eq!(result["replacements"], 1);
        assert_eq!(result["lines_added"], 2);
        assert_eq!(result["lines_removed"], 1);
        let diff = result["diff"].as_str().unwrap();
        assert!(
            diff.contains(" header\n keep\r\n-old\r\n+new\r\n+extra\r\n"),
            "{diff}"
        );
    }

    #[tokio::test]
    async fn edit_crlf_fallback_rejects_ambiguous_matches() {
        let before = "one\r\ntwo\r\none\r\ntwo\r\n";
        let (out, after) = edit(before, "one\ntwo", "joined", false).await;
        assert!(out.is_error);
        assert!(out.content_for_llm.contains("matched 2 locations"));
        assert_eq!(after, before);
    }

    #[tokio::test]
    async fn edit_crlf_fallback_replace_all_counts_only_crlf_spans() {
        let before = "a\r\nb\r\nc\na\nb\r\nc\na\r\nb\r\nc\r\n";
        let (out, after) = edit(before, "a\r\nb\nc", "x\ny", true).await;
        assert!(!out.is_error, "{}", out.content_for_llm);
        assert_eq!(out.structured_result.unwrap()["replacements"], 2);
        assert_eq!(after, "x\r\ny\na\nb\r\nc\nx\r\ny\r\n");
    }

    #[tokio::test]
    async fn edit_prefers_literal_matches_in_mixed_file() {
        let before = "one\r\ntwo\r\none\ntwo\n";
        let (out, after) = edit(before, "one\ntwo", "left\nright", true).await;
        assert!(!out.is_error, "{}", out.content_for_llm);
        assert_eq!(out.structured_result.unwrap()["replacements"], 1);
        assert_eq!(after, "one\r\ntwo\r\nleft\nright\n");
    }

    #[tokio::test]
    async fn edit_crlf_fallback_rejects_partial_line_ending_match() {
        let before = "a\r\nb\nc";
        let (out, after) = edit(before, "a\nb\nc", "joined", false).await;
        assert!(out.is_error);
        assert!(out.content_for_llm.contains("not found"));
        assert_eq!(after, before);
    }
}
