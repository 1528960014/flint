//! Spark slide export rasterization via the desktop system WebView (WebView2 / WKWebView).
//!
//! Renders one slide HTML page in a reused hidden host webview and returns the
//! base64-encoded PNG screenshot or single-page PDF. Used by presentation Sparks
//! (e.g. `ppt-live`) with ZERO dependency on `openbitfun-webdriver`.

use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

const EXPORT_VIEWPORT_WIDTH: f64 = 1280.0;
const EXPORT_VIEWPORT_HEIGHT: f64 = 720.0;
const RENDER_TIMEOUT_MS: u64 = 30_000;
const RENDER_SETTLE_MS: u64 = 900;
const EXPORT_HOST_LABEL: &str = "flint-spark-slide-export-host";
const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkRenderSlidePageRequest {
    pub html: String,
    pub format: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

struct SlidePrintOptions {
    orientation: Option<String>,
    scale: Option<f64>,
    background: Option<bool>,
    page_width_cm: Option<f64>,
    page_height_cm: Option<f64>,
    margin_top_cm: Option<f64>,
    margin_bottom_cm: Option<f64>,
    margin_left_cm: Option<f64>,
    margin_right_cm: Option<f64>,
}

fn wrap_slide_html(html: &str, width: u32, height: u32) -> String {
    let body = html.trim();
    if body.to_ascii_lowercase().starts_with("<!doctype")
        || body.to_ascii_lowercase().starts_with("<html")
    {
        return body.to_string();
    }
    format!(
        "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><style>html,body{{margin:0;padding:0;width:{width}px;height:{height}px;overflow:hidden;}}</style></head><body>{body}</body></html>"
    )
}

fn utf8_html_bytes(html: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(UTF8_BOM.len() + html.len());
    bytes.extend_from_slice(UTF8_BOM);
    bytes.extend_from_slice(html.as_bytes());
    bytes
}

fn file_url_for_export_html<R: tauri::Runtime>(
    app: &AppHandle<R>,
    html: &str,
) -> Result<(tauri::Url, PathBuf), String> {
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to resolve app cache dir: {error}"))?;
    let export_dir = cache_dir.join("spark-slide-export");
    std::fs::create_dir_all(&export_dir)
        .map_err(|error| format!("Failed to create export cache dir: {error}"))?;
    let file_path = export_dir.join(format!("slide-{}.html", Uuid::new_v4()));
    std::fs::write(&file_path, utf8_html_bytes(html))
        .map_err(|error| format!("Failed to write export HTML: {error}"))?;
    let url = tauri::Url::from_file_path(&file_path)
        .map_err(|_| "Failed to build file URL for export webview".to_string())?;
    Ok((url, file_path))
}

fn ensure_export_host_window<R: tauri::Runtime>(
    app: &AppHandle<R>,
    width: u32,
    height: u32,
) -> Result<tauri::WebviewWindow<R>, String> {
    if let Some(window) = app.get_webview_window(EXPORT_HOST_LABEL) {
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
            width as f64,
            height as f64,
        )));
        let _ = window.hide();
        return Ok(window);
    }

    let blank = "about:blank"
        .parse::<tauri::Url>()
        .map_err(|error| format!("Invalid blank URL: {error}"))?;
    let window = WebviewWindowBuilder::new(app, EXPORT_HOST_LABEL, WebviewUrl::External(blank))
        .visible(false)
        .inner_size(width as f64, height as f64)
        .decorations(false)
        .skip_taskbar(true)
        .build()
        .map_err(|error| format!("Failed to create export host webview: {error}"))?;
    let _ = window.hide();
    Ok(window)
}

async fn with_export_webview<R: tauri::Runtime, F, Fut, T>(
    app: &AppHandle<R>,
    html: String,
    width: u32,
    height: u32,
    task: F,
) -> Result<T, String>
where
    F: FnOnce(tauri::Webview<R>) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let window = ensure_export_host_window(app, width, height)?;
    let wrapped = wrap_slide_html(&html, width, height);
    let (url, temp_html) = file_url_for_export_html(app, &wrapped)?;

    window
        .navigate(url)
        .map_err(|error| format!("Failed to navigate export webview: {error}"))?;

    tokio::time::sleep(Duration::from_millis(RENDER_SETTLE_MS)).await;

    let webview = app
        .get_webview(EXPORT_HOST_LABEL)
        .ok_or_else(|| format!("Export webview is not ready: {EXPORT_HOST_LABEL}"))?;

    let result = task(webview).await;
    let _ = std::fs::remove_file(&temp_html);
    let _ = window.hide();
    result
}

#[tauri::command]
pub async fn flint_spark_render_slide_page(
    app: AppHandle,
    request: SparkRenderSlidePageRequest,
) -> Result<String, String> {
    let width = request.width.unwrap_or(EXPORT_VIEWPORT_WIDTH as u32);
    let height = request.height.unwrap_or(EXPORT_VIEWPORT_HEIGHT as u32);
    let format = request.format.trim().to_ascii_lowercase();

    match format.as_str() {
        "png" => {
            with_export_webview(&app, request.html, width, height, |webview| async move {
                platform::take_screenshot(webview, RENDER_TIMEOUT_MS).await
            })
            .await
        }
        "pdf" => {
            let page_width_cm = (width as f64 / 96.0) * 2.54;
            let page_height_cm = (height as f64 / 96.0) * 2.54;
            let options = SlidePrintOptions {
                orientation: Some("landscape".to_string()),
                scale: Some(1.0),
                background: Some(true),
                page_width_cm: Some(page_width_cm),
                page_height_cm: Some(page_height_cm),
                margin_top_cm: Some(0.0),
                margin_bottom_cm: Some(0.0),
                margin_left_cm: Some(0.0),
                margin_right_cm: Some(0.0),
            };
            with_export_webview(&app, request.html, width, height, |webview| async move {
                platform::print_page(webview, RENDER_TIMEOUT_MS, &options).await
            })
            .await
        }
        other => Err(format!("Unsupported slide render format: {other}")),
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::SlidePrintOptions;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use base64::Engine as _;
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::{Runtime, Webview};
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2CapturePreviewCompletedHandler,
        ICoreWebView2CapturePreviewCompletedHandler_Impl, ICoreWebView2Environment6,
        ICoreWebView2PrintToPdfCompletedHandler, ICoreWebView2PrintToPdfCompletedHandler_Impl,
        ICoreWebView2_7, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
        COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
    };
    use windows::core::{implement, Interface, HSTRING};
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{
        CoInitializeEx, COINIT_APARTMENTTHREADED, STATFLAG_NONAME, STREAM_SEEK_SET,
    };
    use windows_core::BOOL;

    type CaptureSender = Arc<std::sync::Mutex<Option<oneshot::Sender<Result<String, String>>>>>;
    type PrintSender = Arc<std::sync::Mutex<Option<oneshot::Sender<Result<(), String>>>>>;

    pub(super) async fn take_screenshot<R: Runtime>(
        webview: Webview<R>,
        timeout_ms: u64,
    ) -> Result<String, String> {
        let (tx, rx) = oneshot::channel();
        // SAFETY: Tauri invokes this callback on the UI thread with a live WebView2 handle.
        webview
            .with_webview(move |platform_webview| unsafe {
                let webview2 = match platform_webview.controller().CoreWebView2() {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = tx.send(Err(format!("Failed to access CoreWebView2: {e:?}")));
                        return;
                    }
                };
                let stream = match CreateStreamOnHGlobal(HGLOBAL::default(), true) {
                    Ok(s) => s,
                    Err(e) => {
                        let _ = tx.send(Err(format!("Failed to create preview stream: {e}")));
                        return;
                    }
                };
                let handler_tx = Arc::new(std::sync::Mutex::new(Some(tx)));
                let handler: ICoreWebView2CapturePreviewCompletedHandler =
                    CapturePreviewHandler {
                        sender: handler_tx.clone(),
                        stream: stream.clone(),
                    }
                    .into();
                if let Err(e) = webview2.CapturePreview(
                    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    &stream,
                    &handler,
                ) {
                    if let Ok(mut guard) = handler_tx.lock() {
                        if let Some(tx) = guard.take() {
                            let _ = tx.send(Err(format!("CapturePreview failed: {e:?}")));
                        }
                    }
                }
            })
            .map_err(|e| format!("Failed to capture screenshot: {e}"))?;

        await_base64(rx, timeout_ms, "Screenshot").await
    }

    pub(super) async fn print_page<R: Runtime>(
        webview: Webview<R>,
        timeout_ms: u64,
        options: &SlidePrintOptions,
    ) -> Result<String, String> {
        let (tx, rx) = oneshot::channel();
        let tx = Arc::new(std::sync::Mutex::new(Some(tx)));
        let temp_dir =
            tempfile::TempDir::new().map_err(|e| format!("Failed to create temp dir: {e}"))?;
        let pdf_path = temp_dir.path().join("slide.pdf");
        let pdf_path_clone = pdf_path.clone();

        let orientation = options.orientation.clone();
        let scale = options.scale;
        let background = options.background;
        let page_width = options.page_width_cm;
        let page_height = options.page_height_cm;
        let margin_top = options.margin_top_cm;
        let margin_bottom = options.margin_bottom_cm;
        let margin_left = options.margin_left_cm;
        let margin_right = options.margin_right_cm;

        // SAFETY: Tauri invokes this callback on the UI thread with a live WebView2 handle.
        webview
            .with_webview(move |platform_webview| unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let send_err = |msg: String| {
                    if let Ok(mut guard) = tx.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(Err(msg));
                        }
                    }
                };
                let Ok(webview2) = platform_webview.controller().CoreWebView2() else {
                    send_err("Failed to access CoreWebView2".into());
                    return;
                };
                let Ok(webview7) = webview2.cast::<ICoreWebView2_7>() else {
                    send_err("Failed to cast CoreWebView2 to ICoreWebView2_7".into());
                    return;
                };
                let Ok(environment) = webview7.Environment() else {
                    send_err("Failed to access WebView2 environment".into());
                    return;
                };
                let Ok(env6) = environment.cast::<ICoreWebView2Environment6>() else {
                    send_err("Failed to cast environment to ICoreWebView2Environment6".into());
                    return;
                };
                let Ok(settings) = env6.CreatePrintSettings() else {
                    send_err("Failed to create print settings".into());
                    return;
                };
                if let Some(orientation) = orientation.as_deref() {
                    let val = if orientation == "landscape" {
                        COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE
                    } else {
                        COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT
                    };
                    let _ = settings.SetOrientation(val);
                }
                if let Some(s) = scale {
                    let _ = settings.SetScaleFactor(s);
                }
                if let Some(bg) = background {
                    let _ = settings.SetShouldPrintBackgrounds(bg);
                }
                if let Some(w) = page_width {
                    let _ = settings.SetPageWidth(w / 2.54);
                }
                if let Some(h) = page_height {
                    let _ = settings.SetPageHeight(h / 2.54);
                }
                if let Some(m) = margin_top {
                    let _ = settings.SetMarginTop(m / 2.54);
                }
                if let Some(m) = margin_bottom {
                    let _ = settings.SetMarginBottom(m / 2.54);
                }
                if let Some(m) = margin_left {
                    let _ = settings.SetMarginLeft(m / 2.54);
                }
                if let Some(m) = margin_right {
                    let _ = settings.SetMarginRight(m / 2.54);
                }
                let handler_tx = tx.clone();
                let handler: ICoreWebView2PrintToPdfCompletedHandler =
                    PrintToPdfHandler { sender: tx }.into();
                let path = HSTRING::from(pdf_path_clone.to_string_lossy().to_string());
                if let Err(e) = webview7.PrintToPdf(&path, &settings, &handler) {
                    if let Ok(mut guard) = handler_tx.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(Err(format!("PrintToPdf failed: {e:?}")));
                        }
                    }
                }
            })
            .map_err(|e| format!("Failed to print slide: {e}"))?;

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(e))) => return Err(e),
            Ok(Err(_)) => return Err("Print channel closed unexpectedly".into()),
            Err(_) => return Err(format!("Print timed out after {timeout_ms}ms")),
        }

        let pdf_bytes = std::fs::read(&pdf_path)
            .map_err(|e| format!("Failed to read printed PDF: {e}"))?;
        Ok(BASE64_STANDARD.encode(pdf_bytes))
    }

    async fn await_base64(
        rx: oneshot::Receiver<Result<String, String>>,
        timeout_ms: u64,
        label: &str,
    ) -> Result<String, String> {
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(Ok(b64))) if !b64.is_empty() => Ok(b64),
            Ok(Ok(Ok(_))) => Err(format!("{label} returned empty data")),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err(format!("{label} channel closed unexpectedly")),
            Err(_) => Err(format!("{label} timed out after {timeout_ms}ms")),
        }
    }

    #[implement(ICoreWebView2CapturePreviewCompletedHandler)]
    struct CapturePreviewHandler {
        sender: CaptureSender,
        stream: windows::Win32::System::Com::IStream,
    }

    impl ICoreWebView2CapturePreviewCompletedHandler_Impl for CapturePreviewHandler_Impl {
        fn Invoke(&self, error_code: windows::core::HRESULT) -> windows::core::Result<()> {
            let response = if error_code.is_err() {
                Err(format!("CapturePreview completion failed: {error_code:?}"))
            } else {
                // SAFETY: `self.stream` is a live COM IStream created via CreateStreamOnHGlobal.
                unsafe {
                    let mut stat = std::mem::zeroed();
                    if self.stream.Stat(&raw mut stat, STATFLAG_NONAME).is_err() {
                        Err("Failed to read preview stream metadata".to_string())
                    } else {
                        let size = usize::try_from(stat.cbSize).unwrap_or(0);
                        if size == 0 {
                            Err("Preview stream was empty".to_string())
                        } else {
                            let _ = self.stream.Seek(0, STREAM_SEEK_SET, None);
                            let mut bytes = vec![0u8; size];
                            let mut read = 0u32;
                            if self
                                .stream
                                .Read(
                                    bytes.as_mut_ptr().cast(),
                                    u32::try_from(size).unwrap_or(u32::MAX),
                                    Some(&raw mut read),
                                )
                                .is_err()
                            {
                                Err("Failed to read preview stream bytes".to_string())
                            } else {
                                bytes.truncate(read as usize);
                                Ok(BASE64_STANDARD.encode(bytes))
                            }
                        }
                    }
                }
            };
            if let Ok(mut guard) = self.sender.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(response);
                }
            }
            Ok(())
        }
    }

    #[implement(ICoreWebView2PrintToPdfCompletedHandler)]
    struct PrintToPdfHandler {
        sender: PrintSender,
    }

    impl ICoreWebView2PrintToPdfCompletedHandler_Impl for PrintToPdfHandler_Impl {
        fn Invoke(
            &self,
            error_code: windows::core::HRESULT,
            is_successful: BOOL,
        ) -> windows::core::Result<()> {
            let response = if error_code.is_ok() && is_successful.as_bool() {
                Ok(())
            } else {
                Err(format!("PrintToPdf failed: {error_code:?}"))
            };
            if let Ok(mut guard) = self.sender.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(response);
                }
            }
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::SlidePrintOptions;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use base64::Engine as _;
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSImage,
    };
    use objc2_foundation::{NSData, NSDictionary, NSError};
    use objc2_web_kit::{WKPDFConfiguration, WKSnapshotConfiguration, WKWebView};
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::{Runtime, Webview};
    use tokio::sync::oneshot;

    pub(super) async fn take_screenshot<R: Runtime>(
        webview: Webview<R>,
        timeout_ms: u64,
    ) -> Result<String, String> {
        let (tx, rx) = oneshot::channel();
        // SAFETY: Tauri invokes this callback on the main thread with a live WKWebView.
        webview
            .with_webview(move |platform_webview| unsafe {
                let wk_webview: &WKWebView = &*platform_webview.inner().cast();
                let mtm = MainThreadMarker::new_unchecked();
                let config = WKSnapshotConfiguration::new(mtm);
                let tx = Arc::new(std::sync::Mutex::new(Some(tx)));
                let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                    let Some(sender) = tx.lock().ok().and_then(|mut g| g.take()) else {
                        return;
                    };
                    let res = if !error.is_null() {
                        Err((&*error).localizedDescription().to_string())
                    } else if image.is_null() {
                        Err("No image returned".to_string())
                    } else if let Some(tiff) = (&*image).TIFFRepresentation() {
                        let empty_dict: objc2::rc::Retained<
                            NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>,
                        > = NSDictionary::new();
                        NSBitmapImageRep::imageRepWithData(&tiff)
                            .and_then(|rep| {
                                rep.representationUsingType_properties(
                                    NSBitmapImageFileType::PNG,
                                    &empty_dict,
                                )
                            })
                            .map(|png| BASE64_STANDARD.encode(png.to_vec()))
                            .ok_or_else(|| "Failed to encode PNG".to_string())
                    } else {
                        Err("Failed to get TIFF representation".to_string())
                    };
                    let _ = sender.send(res);
                });
                wk_webview
                    .takeSnapshotWithConfiguration_completionHandler(Some(&config), &block);
            })
            .map_err(|e| format!("Failed to capture screenshot: {e}"))?;

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Screenshot channel closed".into()),
            Err(_) => Err(format!("Screenshot timed out after {timeout_ms}ms")),
        }
    }

    pub(super) async fn print_page<R: Runtime>(
        webview: Webview<R>,
        timeout_ms: u64,
        options: &SlidePrintOptions,
    ) -> Result<String, String> {
        let w = options.page_width_cm.unwrap_or(33.86);
        let h = options.page_height_cm.unwrap_or(19.05);
        let orient = options.orientation.as_deref().unwrap_or("landscape");
        let css = format!(
            "(()=>{{let s=document.createElement('style');s.textContent='@page{{size:{w}cm {h}cm {orient};margin:0;}}@media print{{body{{-webkit-print-color-adjust:exact;print-color-adjust:exact;}}}}';document.head.appendChild(s);}})();"
        );
        let _ = webview.eval(&css);
        let (tx, rx) = oneshot::channel();
        // SAFETY: Tauri invokes this callback on the main thread with a live WKWebView.
        webview
            .with_webview(move |platform_webview| unsafe {
                let wk_webview: &WKWebView = &*platform_webview.inner().cast();
                let mtm = MainThreadMarker::new_unchecked();
                let config = WKPDFConfiguration::new(mtm);
                let tx = Arc::new(std::sync::Mutex::new(Some(tx)));
                let block = RcBlock::new(move |data: *mut NSData, error: *mut NSError| {
                    let res = if !error.is_null() {
                        Err((&*error).localizedDescription().to_string())
                    } else if data.is_null() {
                        Err("No PDF data returned".to_string())
                    } else {
                        Ok(BASE64_STANDARD.encode((&*data).to_vec()))
                    };
                    if let Ok(mut guard) = tx.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(res);
                        }
                    }
                });
                wk_webview.createPDFWithConfiguration_completionHandler(Some(&config), &block);
            })
            .map_err(|e| format!("Failed to print slide: {e}"))?;

        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Print channel closed".into()),
            Err(_) => Err(format!("Print timed out after {timeout_ms}ms")),
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod platform {
    use super::SlidePrintOptions;
    use tauri::{Runtime, Webview};

    pub(super) async fn take_screenshot<R: Runtime>(
        _webview: Webview<R>,
        _timeout_ms: u64,
    ) -> Result<String, String> {
        Err("Slide PNG export is not supported on this platform".into())
    }

    pub(super) async fn print_page<R: Runtime>(
        _webview: Webview<R>,
        _timeout_ms: u64,
        _options: &SlidePrintOptions,
    ) -> Result<String, String> {
        Err("Slide PDF export is not supported on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::{utf8_html_bytes, wrap_slide_html, UTF8_BOM};

    #[test]
    fn export_html_bytes_are_utf8_even_when_full_document_has_no_charset_meta() {
        let document = wrap_slide_html(
            "<!doctype html><html><head><title>架构说明</title></head><body>中文 · café</body></html>",
            1280,
            720,
        );
        assert!(!document.to_ascii_lowercase().contains("charset="));
        let bytes = utf8_html_bytes(&document);
        assert!(bytes.starts_with(UTF8_BOM));
        assert_eq!(
            std::str::from_utf8(&bytes[UTF8_BOM.len()..]).expect("valid utf8"),
            document
        );
    }

    #[test]
    fn fragment_wrapper_keeps_its_explicit_utf8_charset() {
        let document = wrap_slide_html("<main>中文</main>", 1280, 720);
        assert!(document.contains("<meta charset=\"UTF-8\">"));
    }
}
