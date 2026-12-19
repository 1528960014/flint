//! Pure-code multimodal document & image preprocessing tools for Research mode:
//! - `ReadPdf`: Deterministic PDF text extraction preserving 1-indexed page numbers, TOC/outline
//!   mode for long PDFs, automatic scanned/vector/garbled page detection via `pdf-inspector`,
//!   and optional pure-code rasterization of scanned/chart pages into `ToolOutput.images` for
//!   the single active conversation model.
//! - `InspectImage`: Deterministic image validation (magic bytes, dimension filter rejecting
//!   tiny trackers/icons, byte-size cap) that attaches local or remote images directly to
//!   `ToolOutput.images` so the active model inspects charts/figures on demand with zero extra
//!   vision-model dependency.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use base64::Engine;
use serde_json::{json, Value};

use flint_kernel::providers::build_http_client;
use flint_kernel::transcript::truncate_middle;
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

const MAX_PDF_BYTES: usize = 30 * 1024 * 1024; // 30 MiB
const MAX_PDF_CHARS: usize = 42_000;
const MAX_PAGES_PER_CALL: usize = 20;
const MAX_RENDER_PAGES_PER_CALL: usize = 4;
const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
const MIN_CONTENT_IMAGE_PX: u32 = 32;
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 FlintResearch/1.2";

/// Parse a 1-indexed page selection string such as `"1-3, 5, 8-10"` capped to `total_pages`
/// and `MAX_PAGES_PER_CALL`.
pub(crate) fn parse_page_spec(spec: &str, total_pages: u32) -> Result<Vec<u32>, String> {
    if total_pages == 0 {
        return Ok(Vec::new());
    }
    let mut selected = BTreeSet::new();
    for raw in spec.split([',', ';']) {
        let token = raw.trim();
        if token.is_empty() {
            continue;
        }
        if let Some((a, b)) = token.split_once('-') {
            let start: u32 = a
                .trim()
                .parse()
                .map_err(|_| format!("invalid page range start in `{token}`"))?;
            let end: u32 = b
                .trim()
                .parse()
                .map_err(|_| format!("invalid page range end in `{token}`"))?;
            if start == 0 || end == 0 || start > end {
                return Err(format!(
                    "invalid 1-indexed page range `{token}` (must satisfy 1 <= start <= end)"
                ));
            }
            for p in start..=end.min(total_pages) {
                selected.insert(p);
                if selected.len() >= MAX_PAGES_PER_CALL {
                    break;
                }
            }
        } else {
            let p: u32 = token
                .parse()
                .map_err(|_| format!("invalid page number `{token}`"))?;
            if p == 0 {
                return Err("PDF pages are 1-indexed (page 0 is invalid)".into());
            }
            if p <= total_pages {
                selected.insert(p);
            }
        }
        if selected.len() >= MAX_PAGES_PER_CALL {
            break;
        }
    }
    Ok(selected.into_iter().collect())
}

#[derive(Debug, Clone)]
pub(crate) struct ExtractedPdfReport {
    pub title: Option<String>,
    pub page_count: u32,
    pub pdf_type: String,
    pub pages_needing_ocr: Vec<u32>,
    pub ocr_reasons: Vec<Value>,
    pub has_encoding_issues: bool,
    pub pages_extracted: Vec<u32>,
    pub outline_headings: Vec<(u32, String)>,
    pub markdown: String,
}

fn extract_headings_from_markdown(page: u32, md: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    for line in md.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            let clean = trimmed.trim_start_matches('#').trim();
            if !clean.is_empty() && clean.chars().count() <= 140 {
                out.push((page, clean.to_string()));
            }
        }
        if out.len() >= 6 {
            break;
        }
    }
    out
}

/// Pure-code PDF extraction preserving explicit 1-indexed page headers, TOC/outline headings,
/// and per-page OCR/visual-inspection diagnostics.
pub(crate) fn extract_pdf_bytes(
    bytes: &[u8],
    page_spec: Option<&str>,
    outline_only: bool,
    max_chars: usize,
) -> Result<ExtractedPdfReport, String> {
    let detect = pdf_inspector::detect_pdf_mem(bytes)
        .map_err(|err| format!("PDF inspection failed: {err}"))?;
    let page_count = detect.page_count;
    let pdf_type = format!("{:?}", detect.pdf_type);
    let pages_needing_ocr = detect.pages_needing_ocr.clone();
    let ocr_reasons: Vec<Value> = detect
        .ocr_reasons_by_page
        .iter()
        .map(|r| json!({ "page": r.page, "reasons": r.reasons }))
        .collect();

    let target_pages: Vec<u32> = if let Some(spec) = page_spec.filter(|s| !s.trim().is_empty()) {
        parse_page_spec(spec, page_count)?
    } else if outline_only || page_count > 12 {
        // Long PDF without explicit range: inspect first 3 pages + sample headings so context stays lean.
        (1..=page_count.min(3)).collect()
    } else {
        (1..=page_count.min(MAX_PAGES_PER_CALL as u32)).collect()
    };

    let mut page_sections = Vec::new();
    let mut outline_headings = Vec::new();
    for &page in &target_pages {
        let opts = pdf_inspector::PdfOptions::new().pages([page]);
        match pdf_inspector::process_pdf_mem_with_options(bytes, opts) {
            Ok(res) => {
                let text = res.markdown.unwrap_or_default().trim().to_string();
                outline_headings.extend(extract_headings_from_markdown(page, &text));
                let needs_visual = pages_needing_ocr.contains(&page);
                let header = if needs_visual {
                    format!("--- [Page {page}/{page_count} | VISUAL/OCR RECOMMENDED] ---")
                } else {
                    format!("--- [Page {page}/{page_count}] ---")
                };
                if text.is_empty() {
                    page_sections.push(format!(
                        "{header}\n[No extractable text layer on this page; likely scanned image or vector diagram. Call `ReadPdf` with `pages: \"{page}\"` and `render_pages: true` to inspect visually.]"
                    ));
                } else {
                    page_sections.push(format!("{header}\n{text}"));
                }
            }
            Err(err) => {
                page_sections.push(format!(
                    "--- [Page {page}/{page_count}] ---\n[Page extraction error: {err}]"
                ));
            }
        }
    }

    let mut md = String::new();
    if let Some(title) = detect.title.as_deref().filter(|s| !s.trim().is_empty()) {
        md.push_str(&format!("# PDF: {}\n", title.trim()));
    }
    md.push_str(&format!(
        "Pages: {page_count} | Type: {pdf_type} | Extracted pages: {:?}\n",
        target_pages
    ));
    if !pages_needing_ocr.is_empty() {
        md.push_str(&format!(
            "Pages needing visual inspection (scanned/vector/garbled): {:?}\n",
            pages_needing_ocr
        ));
    }
    if page_spec.is_none() && (outline_only || page_count > 12) {
        md.push_str(&format!(
            "Note: Long PDF ({page_count} pages) opened in outline/preview mode (pages {:?}). Pass `pages` (e.g. `\"4-10\"`) to read specific sections, or `render_pages: true` on scanned/chart pages.\n",
            target_pages
        ));
    }
    if !outline_headings.is_empty() {
        md.push_str("\nDetected Headings:\n");
        for (p, h) in &outline_headings {
            md.push_str(&format!("- [p.{p}] {h}\n"));
        }
    }
    md.push('\n');
    md.push_str(&page_sections.join("\n\n"));

    Ok(ExtractedPdfReport {
        title: detect.title,
        page_count,
        pdf_type,
        pages_needing_ocr,
        ocr_reasons,
        has_encoding_issues: detect.has_encoding_issues,
        pages_extracted: target_pages,
        outline_headings,
        markdown: truncate_middle(&md, max_chars, None),
    })
}

/// Pure-code local PDF page rasterizer probing `pdftoppm` (Poppler) or `mutool` (MuPDF).
/// Returns `(rendered_images, note)` where each image is an `input_image` Value ready for `ToolOutput.images`.
async fn try_render_pdf_pages_to_images(
    pdf_bytes: &[u8],
    pages: &[u32],
) -> (Vec<Value>, Option<String>) {
    let pages: Vec<u32> = pages.iter().copied().take(MAX_RENDER_PAGES_PER_CALL).collect();
    if pages.is_empty() {
        return (Vec::new(), None);
    }
    let tmp_dir = std::env::temp_dir().join(format!("flint_pdf_render_{}", uuid::Uuid::new_v4().simple()));
    if tokio::fs::create_dir_all(&tmp_dir).await.is_err() {
        return (Vec::new(), Some("Failed to create temp dir for PDF page rendering".into()));
    }
    let pdf_path = tmp_dir.join("input.pdf");
    if tokio::fs::write(&pdf_path, pdf_bytes).await.is_err() {
        let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
        return (Vec::new(), Some("Failed to stage PDF for page rendering".into()));
    }

    let mut images = Vec::new();
    let mut renderer_used: Option<&'static str> = None;

    for &page in &pages {
        let out_prefix = tmp_dir.join(format!("page_{page}"));
        let expected_png = tmp_dir.join(format!("page_{page}.png"));

        // 1) Try `pdftoppm -png -r 144 -f P -l P -singlefile input.pdf out_prefix`
        let pdftoppm_ok = tokio::process::Command::new("pdftoppm")
            .args([
                "-png",
                "-r",
                "144",
                "-f",
                &page.to_string(),
                "-l",
                &page.to_string(),
                "-singlefile",
            ])
            .arg(&pdf_path)
            .arg(&out_prefix)
            .output()
            .await
            .is_ok_and(|o| o.status.success() && expected_png.exists());

        if pdftoppm_ok {
            renderer_used = Some("pdftoppm");
        } else {
            // 2) Fallback: `mutool draw -F png -r 144 -o expected_png input.pdf P`
            let mutool_ok = tokio::process::Command::new("mutool")
                .args(["draw", "-F", "png", "-r", "144", "-o"])
                .arg(&expected_png)
                .arg(&pdf_path)
                .arg(page.to_string())
                .output()
                .await
                .is_ok_and(|o| o.status.success() && expected_png.exists());
            if mutool_ok {
                renderer_used = Some("mutool");
            }
        }

        if let Ok(png_bytes) = tokio::fs::read(&expected_png).await {
            if !png_bytes.is_empty() && png_bytes.len() <= MAX_IMAGE_BYTES {
                let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
                images.push(json!({
                    "type": "input_image",
                    "image_url": format!("data:image/png;base64,{b64}")
                }));
            }
        }
    }

    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
    if images.is_empty() {
        (
            images,
            Some("No local PDF rasterizer (`pdftoppm` or `mutool`) available; returned text layer and OCR diagnostics only.".into()),
        )
    } else {
        (
            images,
            Some(format!(
                "Rendered {} page(s) via {} and attached directly for visual inspection.",
                pages.len(),
                renderer_used.unwrap_or("rasterizer")
            )),
        )
    }
}

pub(crate) fn detect_image_format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else {
        None
    }
}

pub(crate) fn parse_image_dimensions(format: &str, b: &[u8]) -> Option<(u32, u32)> {
    let le16 = |p: usize| Some(u16::from_le_bytes(b.get(p..p + 2)?.try_into().ok()?));
    let le32 = |p: usize| Some(u32::from_le_bytes(b.get(p..p + 4)?.try_into().ok()?));
    let be32 = |p: usize| Some(u32::from_be_bytes(b.get(p..p + 4)?.try_into().ok()?));
    let (w, h) = match format {
        "png" if b.get(8..16)? == b"\0\0\0\rIHDR" => (be32(16)?, be32(20)?),
        "gif" => (le16(6)?.into(), le16(8)?.into()),
        "jpeg" => {
            let mut rest = b.strip_prefix(b"\xff\xd8")?;
            loop {
                rest = rest.strip_prefix(&[0xff])?;
                while rest.first() == Some(&0xff) {
                    rest = &rest[1..];
                }
                let (&marker, segment) = rest.split_first()?;
                match marker {
                    0x00 | 0xd9 | 0xda => return None,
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

async fn load_source_bytes(
    source: &str,
    ctx: &ToolCtx,
    max_bytes: usize,
) -> Result<(Vec<u8>, String), ToolError> {
    if source.starts_with("http://") || source.starts_with("https://") {
        let client = build_http_client(
            ctx.config.skip_ssl_verify,
            30_000,
            source,
            ctx.config.http_proxy(),
        )
        .map_err(|e| ToolError::Execution(e.to_string()))?;
        let resp = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            r = client.get(source).header(reqwest::header::USER_AGENT, USER_AGENT).send() => {
                r.map_err(|e| ToolError::Execution(format!("HTTP fetch failed for {source}: {e}")))?
            }
        };
        if !resp.status().is_success() {
            return Err(ToolError::Execution(format!(
                "HTTP {} fetching {source}",
                resp.status()
            )));
        }
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if let Some(len) = resp.content_length() {
            if len as usize > max_bytes {
                return Err(ToolError::Execution(format!(
                    "Remote resource exceeds maximum allowed size ({len} > {max_bytes} bytes)"
                )));
            }
        }
        let bytes = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            b = resp.bytes() => b.map_err(|e| ToolError::Execution(e.to_string()))?,
        };
        if bytes.len() > max_bytes {
            return Err(ToolError::Execution(format!(
                "Remote resource exceeds maximum allowed size ({} > {max_bytes} bytes)",
                bytes.len()
            )));
        }
        Ok((bytes.to_vec(), ct))
    } else {
        let path = PathBuf::from(source);
        let bytes = ctx
            .ports
            .workspace
            .read_file(&path)
            .await
            .map_err(|e| ToolError::Execution(format!("Failed to read {source}: {e}")))?;
        if bytes.len() > max_bytes {
            return Err(ToolError::Execution(format!(
                "File `{source}` exceeds maximum allowed size ({} > {max_bytes} bytes)",
                bytes.len()
            )));
        }
        let ext = Path::new(source)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        Ok((bytes, ext))
    }
}

// ---------------------------------------------------------------------------------------------
// ReadPdfTool
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct ReadPdfTool {
    eager: bool,
}

impl ReadPdfTool {
    pub fn deferred() -> Self {
        Self { eager: false }
    }

    pub fn eager() -> Self {
        Self { eager: true }
    }
}

#[async_trait]
impl KernelTool for ReadPdfTool {
    fn name(&self) -> &str {
        "ReadPdf"
    }

    fn description(&self) -> String {
        "Extract text from a local or remote HTTP/HTTPS PDF with preserved 1-indexed page numbers, TOC/outline preview for long documents, automatic detection of scanned/chart pages, and optional visual page rendering (`render_pages: true`) attached directly for the active model.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "description": "Local workspace path or public http(s):// URL to a PDF file."
                },
                "pages": {
                    "type": "string",
                    "description": "Optional 1-indexed page range (e.g. \"1-4, 9\"). Omit for outline/preview on long PDFs."
                },
                "outline_only": {
                    "type": "boolean",
                    "description": "If true, inspect metadata, OCR/scanned flags, and first 3 pages outline without extracting all pages."
                },
                "render_pages": {
                    "type": "boolean",
                    "description": "If true, rasterize up to 4 selected (or OCR-flagged) pages to PNG and attach them directly as visual images."
                },
                "max_chars": {
                    "type": "integer",
                    "minimum": 1000,
                    "maximum": 80000
                }
            },
            "required": ["source"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        if self.eager {
            ToolExposure::Eager
        } else {
            ToolExposure::Deferred
        }
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let src = input
            .get("source")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if src.starts_with("http://") || src.starts_with("https://") {
            vec![PermissionIntent::Network {
                target: src.to_string(),
            }]
        } else {
            vec![PermissionIntent::ReadPath {
                path: src.to_string(),
            }]
        }
    }

    fn display_description(&self, input: &Value) -> String {
        let src = input
            .get("source")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .unwrap_or("PDF");
        format!("Read PDF {src}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let source = input
            .get("source")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("ReadPdf requires a non-empty `source` (path or URL)".into()))?;
        let pages_spec = input.get("pages").and_then(Value::as_str);
        let outline_only = input
            .get("outline_only")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let render_pages = input
            .get("render_pages")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let max_chars = input
            .get("max_chars")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1_000, 80_000))
            .unwrap_or(MAX_PDF_CHARS);

        let (bytes, _ct) = load_source_bytes(source, ctx, MAX_PDF_BYTES).await?;
        if !bytes.starts_with(b"%PDF") {
            return Ok(ToolOutput::error(format!(
                "ReadPdf `{source}`: content does not begin with %PDF header ({} bytes)",
                bytes.len()
            )));
        }

        let spec_owned = pages_spec.map(ToString::to_string);
        let bytes_for_parse = bytes.clone();
        let report = tokio::task::spawn_blocking(move || {
            extract_pdf_bytes(
                &bytes_for_parse,
                spec_owned.as_deref(),
                outline_only,
                max_chars,
            )
        })
        .await
        .map_err(|e| ToolError::Execution(format!("PDF parser task failed: {e}")))?
        .map_err(ToolError::Execution)?;

        let mut images = Vec::new();
        let mut render_note = None;
        if render_pages {
            let pages_to_render: Vec<u32> = if pages_spec.is_some() {
                report.pages_extracted.clone()
            } else if !report.pages_needing_ocr.is_empty() {
                report.pages_needing_ocr.clone()
            } else {
                report.pages_extracted.clone()
            };
            let (imgs, note) = try_render_pdf_pages_to_images(&bytes, &pages_to_render).await;
            images = imgs;
            render_note = note;
        }

        let mut content = report.markdown;
        if let Some(note) = &render_note {
            content.push_str(&format!("\n\n[Visual Render] {note}"));
        }

        Ok(ToolOutput {
            content_for_llm: content,
            structured_result: Some(json!({
                "source": source,
                "title": report.title,
                "pageCount": report.page_count,
                "pdfType": report.pdf_type,
                "pagesExtracted": report.pages_extracted,
                "pagesNeedingOcr": report.pages_needing_ocr,
                "ocrReasons": report.ocr_reasons,
                "hasEncodingIssues": report.has_encoding_issues,
                "renderedImagesCount": images.len(),
            })),
            images,
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// InspectImageTool
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct InspectImageTool {
    eager: bool,
}

impl InspectImageTool {
    pub fn deferred() -> Self {
        Self { eager: false }
    }

    pub fn eager() -> Self {
        Self { eager: true }
    }
}

#[async_trait]
impl KernelTool for InspectImageTool {
    fn name(&self) -> &str {
        "InspectImage"
    }

    fn description(&self) -> String {
        "Fetch or read an image (local file or public http(s):// figure URL), validate format & dimensions (filtering out tiny icons/trackers), and attach it directly to the active conversation model for visual inspection with zero extra vision model required.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "description": "Local workspace path or public http(s):// image URL (PNG, JPEG, WEBP, GIF)."
                },
                "caption": {
                    "type": "string",
                    "description": "Optional figure caption or context label to preserve alongside the image."
                },
                "allow_small": {
                    "type": "boolean",
                    "description": "Set true to inspect small images (<32x32 px) that are normally filtered as icons/trackers."
                }
            },
            "required": ["source"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        if self.eager {
            ToolExposure::Eager
        } else {
            ToolExposure::Deferred
        }
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let src = input
            .get("source")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if src.starts_with("http://") || src.starts_with("https://") {
            vec![PermissionIntent::Network {
                target: src.to_string(),
            }]
        } else {
            vec![PermissionIntent::ReadPath {
                path: src.to_string(),
            }]
        }
    }

    fn display_description(&self, input: &Value) -> String {
        let src = input
            .get("source")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .unwrap_or("image");
        format!("Inspect image {src}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let source = input
            .get("source")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("InspectImage requires a non-empty `source` (path or URL)".into()))?;
        let caption = input
            .get("caption")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let allow_small = input
            .get("allow_small")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (bytes, _ct) = load_source_bytes(source, ctx, MAX_IMAGE_BYTES).await?;
        let Some(fmt) = detect_image_format(&bytes) else {
            return Ok(ToolOutput::error(format!(
                "InspectImage `{source}`: unsupported or unrecognized image format (expected PNG, JPEG, WEBP, or GIF)"
            )));
        };
        let dims = parse_image_dimensions(fmt, &bytes);
        if !allow_small {
            if let Some((w, h)) = dims {
                if w < MIN_CONTENT_IMAGE_PX || h < MIN_CONTENT_IMAGE_PX {
                    return Ok(ToolOutput::error(format!(
                        "InspectImage `{source}`: skipped tiny image ({w}x{h} px, likely icon/tracker). Pass `allow_small: true` if you explicitly need it."
                    )));
                }
            }
        }

        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let data_url = format!("data:image/{fmt};base64,{b64}");
        let dims_label = dims
            .map(|(w, h)| format!("{w}x{h} px"))
            .unwrap_or_else(|| "unknown dimensions".into());
        let mut text = format!(
            "Attached image `{source}` ({fmt}, {dims_label}, {} bytes) for direct visual inspection.",
            bytes.len()
        );
        if let Some(cap) = caption {
            text.push_str(&format!("\nCaption: {cap}"));
        }

        Ok(ToolOutput {
            content_for_llm: text,
            structured_result: Some(json!({
                "source": source,
                "format": fmt,
                "bytes": bytes.len(),
                "width": dims.map(|(w, _)| w),
                "height": dims.map(|(_, h)| h),
                "caption": caption,
                "attached": true,
            })),
            images: vec![json!({
                "type": "input_image",
                "image_url": data_url,
            })],
            ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    fn make_ctx(dir: &Path) -> ToolCtx {
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.to_path_buf();
        ToolCtx {
            session_id: "sess-docs".into(),
            session_dir: dir.to_path_buf(),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir),
            cancel: CancellationToken::new(),
        }
    }

    fn minimal_pdf_bytes(text: &str) -> Vec<u8> {
        let stream = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
        let mut out = Vec::new();
        let mut offsets = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let objs = [
            "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n".to_string(),
            "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n".to_string(),
            "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n".to_string(),
            format!("4 0 obj << /Length {} >> stream\n{}\nendstream endobj\n", stream.len(), stream),
            "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n".to_string(),
        ];
        for obj in &objs {
            offsets.push(out.len());
            out.extend_from_slice(obj.as_bytes());
        }
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for off in offsets {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer << /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
                objs.len() + 1
            )
            .as_bytes(),
        );
        out
    }

    fn minimal_png_header(w: u32, h: u32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        b.extend_from_slice(b"\0\0\0\rIHDR");
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
        b
    }

    #[test]
    fn parses_page_ranges_and_enforces_bounds() {
        assert_eq!(parse_page_spec("1-3, 5, 10-12", 11).unwrap(), vec![1, 2, 3, 5, 10, 11]);
        assert!(parse_page_spec("0", 5).is_err());
        assert!(parse_page_spec("5-2", 5).is_err());
    }

    #[tokio::test]
    async fn read_pdf_extracts_page_numbered_text_from_local_file() {
        let dir = tempfile::tempdir().unwrap();
        let pdf_path = dir.path().join("paper.pdf");
        std::fs::write(&pdf_path, minimal_pdf_bytes("Flint Research Evidence 2026")).unwrap();

        let ctx = make_ctx(dir.path());
        let out = ReadPdfTool::eager()
            .execute(json!({ "source": "paper.pdf", "pages": "1" }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(!out.is_error, "{}", out.content_for_llm);
        assert!(out.content_for_llm.contains("[Page 1/1]"));
        assert!(out.content_for_llm.contains("Flint Research Evidence 2026"));
        assert_eq!(out.structured_result.unwrap()["pageCount"], 1);
    }

    #[tokio::test]
    async fn inspect_image_filters_tiny_tracker_and_attaches_valid_figure() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pixel.png"), minimal_png_header(1, 1)).unwrap();
        std::fs::write(dir.path().join("chart.png"), minimal_png_header(800, 600)).unwrap();

        let ctx = make_ctx(dir.path());
        let tiny = InspectImageTool::eager()
            .execute(json!({ "source": "pixel.png" }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(tiny.is_error);
        assert!(tiny.images.is_empty());

        let chart = InspectImageTool::eager()
            .execute(
                json!({ "source": "chart.png", "caption": "Figure 1: Throughput" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!chart.is_error, "{}", chart.content_for_llm);
        assert_eq!(chart.images.len(), 1);
        assert_eq!(chart.images[0]["type"], "input_image");
        assert!(chart.images[0]["image_url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(chart.content_for_llm.contains("800x600 px"));
        assert!(chart.content_for_llm.contains("Figure 1: Throughput"));
    }
}
