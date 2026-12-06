//! Isolated `spark://<id>.localhost/` origin for Flint Sparks.
//!
//! Each installed Spark receives its own authority-bearing, secure custom
//! origin (`spark://<id>.localhost/`). That guarantees `window.localStorage`,
//! `window.sessionStorage`, and `IndexedDB` work without `SecurityError` while
//! staying strictly isolated from the main Flint shell and from every other
//! Spark. Private storage files (`data.db`, `storage.json`, `meta.json`) are
//! never exposed over the protocol.

use std::fs;
use std::path::{Component, Path, PathBuf};

use openbitfun_product_domains::miniapp::storage::MiniAppStorageLayout;
use serde_json::json;

pub const SPARK_PROTOCOL_SCHEME: &str = "spark";

#[derive(Debug, Clone)]
pub struct SparkProtocolResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl SparkProtocolResponse {
    pub fn new(status: u16) -> Self {
        Self {
            status,
            headers: vec![
                ("Cache-Control".to_owned(), "no-store".to_owned()),
                ("X-Content-Type-Options".to_owned(), "nosniff".to_owned()),
                ("Referrer-Policy".to_owned(), "no-referrer".to_owned()),
            ],
            body: Vec::new(),
        }
    }

    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }
}

#[derive(Debug, Clone)]
pub struct SparkProtocol {
    sparks_root: PathBuf,
    frame_ancestors: Vec<String>,
}

impl SparkProtocol {
    pub fn new(sparks_root: PathBuf) -> Self {
        let ui_scheme = crate::frontend_workbench::FRONTEND_PROTOCOL_SCHEME;
        Self {
            sparks_root,
            frame_ancestors: vec![
                "'self'".to_owned(),
                "tauri://localhost".to_owned(),
                "http://tauri.localhost".to_owned(),
                "https://tauri.localhost".to_owned(),
                format!("{ui_scheme}://localhost"),
                format!("http://{ui_scheme}.localhost"),
                format!("https://{ui_scheme}.localhost"),
                "http://localhost:1422".to_owned(),
                "http://127.0.0.1:1422".to_owned(),
            ],
        }
    }

    pub fn origin_url(spark_id: &str) -> String {
        format!("{SPARK_PROTOCOL_SCHEME}://{spark_id}.localhost/")
    }

    pub fn respond(&self, method: &str, uri: &str, host: &str) -> SparkProtocolResponse {
        if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD") {
            return SparkProtocolResponse::new(405)
                .header("Allow", "GET, HEAD")
                .header("Content-Type", "text/plain; charset=utf-8")
                .body(b"method not allowed".to_vec());
        }

        let (spark_id, path) = resolve_target(uri, host);

        if path == "/health" {
            return self.health(spark_id);
        }
        if path == "/favicon.ico" {
            return SparkProtocolResponse::new(204);
        }
        if path == "/_shared/spark-ui.css" {
            return SparkProtocolResponse::new(200)
                .header("Content-Type", "text/css; charset=utf-8")
                .header("Cross-Origin-Resource-Policy", "cross-origin")
                .body(include_bytes!("../../../shared/spark-ui/spark-ui.css").to_vec());
        }
        if path == "/_shared/spark-ui-helper.js" {
            return SparkProtocolResponse::new(200)
                .header("Content-Type", "application/javascript; charset=utf-8")
                .header("Cross-Origin-Resource-Policy", "cross-origin")
                .body(include_bytes!("../../../shared/spark-ui/spark-ui-helper.js").to_vec());
        }

        let Some(spark_id) = spark_id else {
            return not_found("spark not specified");
        };

        if path == "/data.db"
            || path.starts_with("/data.db/")
            || path == "/storage.json"
            || path == "/meta.json"
        {
            return not_found("spark private data is not exposed");
        }

        if let Some(asset_path) = path.strip_prefix("/assets/") {
            let Some(decoded) = percent_decode(asset_path) else {
                return bad_request("invalid asset path");
            };
            return self.serve_asset(spark_id, &decoded);
        }

        if path == "/" || path == "/index.html" || path.is_empty() {
            let layout = MiniAppStorageLayout::new(&self.sparks_root, spark_id);
            let compiled_path = layout.compiled_path();
            let bytes = match fs::read(&compiled_path) {
                Ok(bytes) if !bytes.is_empty() => bytes,
                Ok(_) => return not_found("spark compiled output is empty"),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return not_found("spark not found");
                }
                Err(error) => return server_error(&error.to_string()),
            };
            let csp = format!(
                "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; \
                 img-src 'self' data: blob: https: http:; \
                 media-src 'self' data: blob: https: http:; \
                 font-src 'self' data:; \
                 style-src 'self' 'unsafe-inline' data:; \
                 script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; \
                 connect-src 'self' data: blob: https: http: ws: wss:; \
                 frame-ancestors {}",
                self.frame_ancestors.join(" ")
            );
            return SparkProtocolResponse::new(200)
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", csp)
                .header(
                    "Permissions-Policy",
                    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
                )
                .header("Cross-Origin-Resource-Policy", "cross-origin")
                .body(bytes);
        }

        not_found("route not found")
    }

    fn health(&self, spark_id: Option<&str>) -> SparkProtocolResponse {
        let payload = match spark_id {
            Some(id) => {
                let exists = MiniAppStorageLayout::new(&self.sparks_root, id)
                    .compiled_path()
                    .is_file();
                json!({
                    "ok": exists,
                    "origin": Self::origin_url(id),
                    "sparkId": id,
                })
            }
            None => json!({
                "ok": true,
                "origin": null,
            }),
        };
        SparkProtocolResponse::new(200)
            .header("Content-Type", "application/json")
            .body(payload.to_string().into_bytes())
    }

    fn serve_asset(&self, spark_id: &str, relative: &str) -> SparkProtocolResponse {
        if relative.is_empty() || relative.contains('\0') || relative.contains('\\') {
            return bad_request("invalid asset path");
        }
        let assets_root = MiniAppStorageLayout::new(&self.sparks_root, spark_id)
            .app_dir()
            .join("assets");
        let mut target = assets_root.clone();
        for component in Path::new(relative).components() {
            match component {
                Component::Normal(part) => target.push(part),
                _ => return bad_request("invalid asset path"),
            }
        }
        let Ok(meta) = fs::symlink_metadata(&target) else {
            return not_found("asset not found");
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            return not_found("asset not found");
        }
        match fs::read(&target) {
            Ok(bytes) => {
                let mime = mime_guess::from_path(&target)
                    .first_or_octet_stream()
                    .essence_str()
                    .to_owned();
                SparkProtocolResponse::new(200)
                    .header("Content-Type", mime)
                    .header("Content-Security-Policy", "default-src 'none'; sandbox")
                    .header("Cross-Origin-Resource-Policy", "cross-origin")
                    .body(bytes)
            }
            Err(error) => server_error(&error.to_string()),
        }
    }
}

pub fn valid_spark_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn resolve_target<'a>(uri: &'a str, host: &'a str) -> (Option<&'a str>, &'a str) {
    let target = uri.split(['?', '#']).next().unwrap_or(uri);
    let native_scheme = target.starts_with("spark://");
    let (authority, path) = if let Some(rest) = ["spark://", "http://", "https://"]
        .iter()
        .find_map(|scheme| target.strip_prefix(scheme))
    {
        match rest.find('/') {
            Some(index) => rest.split_at(index),
            None => (rest, "/"),
        }
    } else {
        (host, target)
    };
    let spark_id = authority
        .split(':')
        .next()
        .and_then(|host| host.strip_suffix(".localhost"))
        .map(|id| {
            if native_scheme {
                id
            } else {
                id.strip_prefix("spark.").unwrap_or(id)
            }
        })
        .filter(|id| valid_spark_id(id));
    (spark_id, path)
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let high = *bytes.get(index + 1)?;
                let low = *bytes.get(index + 2)?;
                let decoded = hex_value(high)? * 16 + hex_value(low)?;
                output.push(decoded);
                index += 3;
            }
            byte => {
                output.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(output).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn not_found(message: &str) -> SparkProtocolResponse {
    SparkProtocolResponse::new(404)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(message.as_bytes().to_vec())
}

fn bad_request(message: &str) -> SparkProtocolResponse {
    SparkProtocolResponse::new(400)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(message.as_bytes().to_vec())
}

fn server_error(message: &str) -> SparkProtocolResponse {
    SparkProtocolResponse::new(500)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(message.as_bytes().to_vec())
}

#[cfg(not(windows))]
pub fn register(
    builder: tauri::Builder<tauri::Wry>,
    spark: SparkProtocol,
) -> tauri::Builder<tauri::Wry> {
    builder.register_asynchronous_uri_scheme_protocol(
        SPARK_PROTOCOL_SCHEME,
        move |_context, request, responder| {
            let spark = spark.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let method = request.method().as_str().to_owned();
                let uri = request.uri().to_string();
                let host = request
                    .headers()
                    .get("host")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                let response = spark.respond(&method, &uri, &host);
                let mut builder = tauri::http::Response::builder().status(response.status);
                for (name, value) in response.headers {
                    builder = builder.header(name, value);
                }
                let body = if method.eq_ignore_ascii_case("HEAD") {
                    Vec::new()
                } else {
                    response.body
                };
                responder.respond(
                    builder
                        .body(body)
                        .expect("Spark protocol response has valid headers"),
                );
            });
        },
    )
}

#[cfg(windows)]
pub mod windows {
    use std::fmt::Write as _;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::mpsc;

    use super::SparkProtocol;
    use ::windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
    use ::windows::Win32::Foundation::{E_OUTOFMEMORY, E_POINTER};
    use ::windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use ::windows::Win32::UI::Shell::SHCreateMemStream;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::*;

    pub(super) fn ensure_sta_com() -> webview2_com::Result<()> {
        // S_OK and S_FALSE both satisfy `.ok()`; a conflicting apartment
        // (RPC_E_CHANGED_MODE) surfaces as an error instead of failing later.
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(Into::into)
    }

    /// Create a WebView2 environment with `spark://` registered as a native
    /// authority-bearing, secure custom scheme so every `spark://<id>.localhost/`
    /// iframe gets its own persistent, isolated Web Storage origin.
    pub fn create_environment(
        data_directory: Option<&Path>,
    ) -> webview2_com::Result<ICoreWebView2Environment> {
        // Ensure STA COM is initialized on the UI thread before invoking WebView2
        // APIs, because `create_environment` runs before `WebviewWindowBuilder::build()`
        // where wry calls `CoInitializeEx(None, COINIT_APARTMENTTHREADED)`.
        // Do not call `CoUninitialize` here: the returned `ICoreWebView2Environment`
        // remains bound to this STA UI thread for the lifetime of the WebView.
        ensure_sta_com()?;
        let ui_scheme = crate::frontend_workbench::FRONTEND_PROTOCOL_SCHEME;
        let scheme = CoreWebView2CustomSchemeRegistration::new("spark".into());
        let options = CoreWebView2EnvironmentOptions::default();
        // Options are confined to this UI thread and configured before creating the environment.
        unsafe {
            scheme.set_has_authority_component(true);
            scheme.set_treat_as_secure(true);
            scheme.set_allowed_origins(vec![
                "spark://*.localhost".into(),
                "http://tauri.localhost".into(),
                format!("http://{ui_scheme}.localhost"),
                format!("https://{ui_scheme}.localhost"),
                "http://localhost:1422".into(),
                "http://127.0.0.1:1422".into(),
            ]);
            options.set_scheme_registrations(vec![Some(scheme.into())]);
            options.set_additional_browser_arguments(
                "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection".into(),
            );
        }
        let options: ICoreWebView2EnvironmentOptions = options.into();
        let profile_wide: Option<Vec<u16>> =
            data_directory.map(|dir| dir.as_os_str().encode_wide().chain([0]).collect());
        let (tx, rx) = mpsc::channel();
        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                let user_data_folder = match &profile_wide {
                    Some(wide) => PCWSTR(wide.as_ptr()),
                    None => PCWSTR::null(),
                };
                CreateCoreWebView2EnvironmentWithOptions(
                    PCWSTR::null(),
                    user_data_folder,
                    &options,
                    &handler,
                )
                .map_err(Into::into)
            }),
            Box::new(move |status, environment| {
                status?;
                let environment = environment.ok_or(E_POINTER)?;
                tx.send(environment).map_err(|_| E_POINTER.into())
            }),
        )?;
        rx.recv().map_err(|_| Error::SendError)
    }

    /// Attach the `WebResourceRequested` interceptor for `spark://*` and
    /// `http://spark.*.localhost/*` to the main WebView2 instance.
    pub fn serve(
        platform: tauri::webview::PlatformWebview,
        spark: SparkProtocol,
    ) -> ::windows::core::Result<()> {
        // Controller, environment, and resource callbacks all belong to the UI thread.
        unsafe {
            let webview = platform.controller().CoreWebView2()?;
            const SPARK_FILTERS: [&str; 2] = ["spark://*", "http://spark.*.localhost/*"];
            if let Ok(resources) = webview.cast::<ICoreWebView2_22>() {
                for filter in SPARK_FILTERS {
                    resources.AddWebResourceRequestedFilterWithRequestSourceKinds(
                        &HSTRING::from(filter),
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                    )?;
                }
            } else {
                for filter in SPARK_FILTERS {
                    webview.AddWebResourceRequestedFilter(
                        &HSTRING::from(filter),
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    )?;
                }
            }
            let environment = platform.environment();
            let mut token = 0;
            webview.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let request = args.Request()?;
                    let mut uri = PWSTR::null();
                    request.Uri(&mut uri)?;
                    let uri = take_pwstr(uri);
                    if !uri.starts_with("spark://")
                        && !uri
                            .strip_prefix("http://spark.")
                            .and_then(|rest| rest.split_once('/'))
                            .is_some_and(|(host, _)| host.ends_with(".localhost"))
                    {
                        return Ok(());
                    }
                    let mut method = PWSTR::null();
                    request.Method(&mut method)?;
                    let method = take_pwstr(method);
                    let response = spark.respond(&method, &uri, "");
                    let status = tauri::http::StatusCode::from_u16(response.status)
                        .unwrap_or(tauri::http::StatusCode::INTERNAL_SERVER_ERROR);
                    let mut headers = String::new();
                    for (name, value) in response.headers {
                        let _ = write!(headers, "{name}: {value}\r\n");
                    }
                    let stream = if method.eq_ignore_ascii_case("HEAD") || response.body.is_empty()
                    {
                        None
                    } else {
                        Some(SHCreateMemStream(Some(&response.body)).ok_or(E_OUTOFMEMORY)?)
                    };
                    let web_response = environment.CreateWebResourceResponse(
                        stream.as_ref(),
                        i32::from(status.as_u16()),
                        &HSTRING::from(status.canonical_reason().unwrap_or_default()),
                        &HSTRING::from(headers),
                    )?;
                    args.SetResponse(&web_response)
                })),
                &mut token,
            )?;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_compiled_spark_html_with_isolated_origin_headers_and_blocks_private_files() {
        let root = tempfile::tempdir().unwrap();
        let layout = MiniAppStorageLayout::new(root.path(), "my-spark-1");
        fs::create_dir_all(layout.app_dir().join("assets")).unwrap();
        fs::write(
            layout.compiled_path(),
            "<!doctype html><html><body><script>localStorage.setItem('k','v')</script></body></html>",
        )
        .unwrap();
        fs::write(layout.app_dir().join("assets/logo.svg"), "<svg></svg>").unwrap();
        fs::write(layout.app_dir().join("data.db"), "secret").unwrap();
        fs::write(layout.storage_path(), "{}").unwrap();

        let protocol = SparkProtocol::new(root.path().to_path_buf());

        let html = protocol.respond("GET", "spark://my-spark-1.localhost/?v=2", "");
        assert_eq!(html.status, 200);
        assert!(String::from_utf8_lossy(&html.body).contains("localStorage.setItem"));
        assert!(html
            .headers
            .iter()
            .any(|(k, v)| k == "Cross-Origin-Resource-Policy" && v == "cross-origin"));
        assert!(html
            .headers
            .iter()
            .any(|(k, v)| k == "Content-Security-Policy"
                && v.contains("frame-ancestors")
                && v.contains("media-src")));

        let win_http_html = protocol.respond("GET", "http://spark.my-spark-1.localhost/?v=2", "");
        assert_eq!(win_http_html.status, 200);
        assert!(String::from_utf8_lossy(&win_http_html.body).contains("localStorage.setItem"));

        let asset = protocol.respond("GET", "spark://my-spark-1.localhost/assets/logo.svg", "");
        assert_eq!(asset.status, 200);
        assert_eq!(asset.body, b"<svg></svg>");

        assert_eq!(
            protocol
                .respond("GET", "spark://my-spark-1.localhost/data.db", "")
                .status,
            404
        );
        assert_eq!(
            protocol
                .respond("GET", "spark://my-spark-1.localhost/storage.json", "")
                .status,
            404
        );
        assert_eq!(
            protocol
                .respond("GET", "spark://my-spark-1.localhost/assets/../data.db", "")
                .status,
            400
        );
        assert_eq!(
            protocol
                .respond("POST", "spark://my-spark-1.localhost/", "")
                .status,
            405
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn ensure_sta_com_initializes_and_is_idempotent_on_fresh_thread() {
        use ::windows::Win32::System::Com::CoUninitialize;

        let handle = std::thread::spawn(|| {
            windows::ensure_sta_com().expect("first STA COM init should succeed (S_OK)");
            windows::ensure_sta_com().expect("second STA COM init should succeed (S_FALSE)");
            unsafe {
                CoUninitialize();
                CoUninitialize();
            }
        });
        handle
            .join()
            .expect("COM init test thread should not panic");
    }
}
