//! Independent top-level always-on-top Picture-in-Picture (PiP) host for Spark 3.0.
//!
//! Lazily creates a single `spark-pip` Tauri window on demand and destroys it on close so
//! Windows WebView2 never pays idle compositor overhead when PiP is inactive.

use serde::Deserialize;
use tauri::{
    AppHandle, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::spark_protocol::SparkProtocol;

pub const SPARK_PIP_WINDOW_LABEL: &str = "spark-pip";
const DEFAULT_PIP_WIDTH: f64 = 440.0;
const DEFAULT_PIP_HEIGHT: f64 = 270.0;
const MIN_PIP_WIDTH: f64 = 280.0;
const MAX_PIP_WIDTH: f64 = 960.0;
const MIN_PIP_HEIGHT: f64 = 180.0;
const MAX_PIP_HEIGHT: f64 = 640.0;
const SCREEN_MARGIN_PX: i32 = 24;
const TASKBAR_RESERVE_PX: i32 = 48;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipCorner {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

impl PipCorner {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.unwrap_or("br").trim().to_ascii_lowercase().as_str() {
            "tl" | "top_left" | "top-left" => Self::TopLeft,
            "tr" | "top_right" | "top-right" => Self::TopRight,
            "bl" | "bottom_left" | "bottom-left" => Self::BottomLeft,
            _ => Self::BottomRight,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkPipOpenRequest {
    pub app_id: String,
    pub title: Option<String>,
    pub url: String,
    pub corner: Option<String>,
    pub width: Option<f64>,
    pub height: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkPipSnapRequest {
    pub corner: String,
}

pub fn validate_pip_url(raw: &str) -> Result<tauri::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("PiP URL cannot be empty".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|e| format!("Invalid PiP URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" | "spark" => Ok(parsed),
        other => Err(format!("Unsupported PiP URL scheme: {other}")),
    }
}

pub fn compute_corner_position(
    origin_x: i32,
    origin_y: i32,
    screen_w: i32,
    screen_h: i32,
    win_w: i32,
    win_h: i32,
    corner: PipCorner,
) -> (i32, i32) {
    let left = origin_x + SCREEN_MARGIN_PX;
    let right = (origin_x + screen_w - win_w - SCREEN_MARGIN_PX).max(left);
    let top = origin_y + SCREEN_MARGIN_PX;
    let bottom = (origin_y + screen_h - win_h - SCREEN_MARGIN_PX - TASKBAR_RESERVE_PX).max(top);

    match corner {
        PipCorner::TopLeft => (left, top),
        PipCorner::TopRight => (right, top),
        PipCorner::BottomLeft => (left, bottom),
        PipCorner::BottomRight => (right, bottom),
    }
}

fn snap_window_to_corner(win: &WebviewWindow, corner: PipCorner) -> Result<(), String> {
    let Ok(Some(monitor)) = win.current_monitor() else {
        return Ok(());
    };
    let screen = monitor.size();
    let origin = monitor.position();
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let (x, y) = compute_corner_position(
        origin.x,
        origin.y,
        screen.width as i32,
        screen.height as i32,
        size.width as i32,
        size.height as i32,
        corner,
    );
    win.set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn flint_spark_pip_open(
    app: AppHandle,
    spark_protocol: State<'_, SparkProtocol>,
    request: SparkPipOpenRequest,
) -> Result<(), String> {
    let target_url = validate_pip_url(&request.url)?;
    let corner = PipCorner::parse(request.corner.as_deref());
    let title = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(request.app_id.as_str())
        .to_string();
    let width = request
        .width
        .unwrap_or(DEFAULT_PIP_WIDTH)
        .clamp(MIN_PIP_WIDTH, MAX_PIP_WIDTH);
    let height = request
        .height
        .unwrap_or(DEFAULT_PIP_HEIGHT)
        .clamp(MIN_PIP_HEIGHT, MAX_PIP_HEIGHT);

    if let Some(existing) = app.get_webview_window(SPARK_PIP_WINDOW_LABEL) {
        let _ = existing.set_title(&title);
        existing.navigate(target_url).map_err(|e| e.to_string())?;
        let _ = snap_window_to_corner(&existing, corner);
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let win = WebviewWindowBuilder::new(
        &app,
        SPARK_PIP_WINDOW_LABEL,
        WebviewUrl::External(target_url.clone()),
    )
    .title(&title)
    .inner_size(width, height)
    .decorations(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(true)
    .build()
    .map_err(|e| format!("Failed to create Spark PiP window: {e}"))?;

    #[cfg(windows)]
    {
        let protocol = spark_protocol.inner().clone();
        let _ = win.with_webview(move |platform| {
            let _ = crate::spark_protocol::windows::serve(platform, protocol);
        });
        // Re-navigate once the custom WebResourceRequested filter is attached if it is a spark origin.
        if target_url.scheme() == "spark"
            || target_url
                .host_str()
                .is_some_and(|h| h.starts_with("spark.") && h.ends_with(".localhost"))
        {
            let _ = win.navigate(target_url);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = spark_protocol;
    }

    let app_for_close = app.clone();
    win.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = crate::host_events::emit_host_event_or_tauri(
                &app_for_close,
                "spark-pip-closed",
                &(),
            );
        }
    });

    let _ = snap_window_to_corner(&win, corner);
    let _ = win.show();
    Ok(())
}

#[tauri::command]
pub fn flint_spark_pip_snap(app: AppHandle, request: SparkPipSnapRequest) -> Result<(), String> {
    let Some(win) = app.get_webview_window(SPARK_PIP_WINDOW_LABEL) else {
        return Ok(());
    };
    snap_window_to_corner(&win, PipCorner::parse(Some(&request.corner)))
}

#[tauri::command]
pub fn flint_spark_pip_close(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(SPARK_PIP_WINDOW_LABEL) {
        win.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_pip_url_schemes_safely() {
        assert!(validate_pip_url("https://www.bilibili.com/video/BV1xx").is_ok());
        assert!(validate_pip_url("http://spark.flint-cinema.localhost/?surface=pip").is_ok());
        assert!(validate_pip_url("spark://flint-cinema.localhost/?surface=pip").is_ok());
        assert!(validate_pip_url("javascript:alert(1)").is_err());
        assert!(validate_pip_url("file:///C:/Windows/System32").is_err());
        assert!(validate_pip_url("   ").is_err());
    }

    #[test]
    fn computes_four_corner_magnetic_positions_with_margins() {
        assert_eq!(
            compute_corner_position(0, 0, 1920, 1080, 440, 270, PipCorner::TopLeft),
            (24, 24)
        );
        assert_eq!(
            compute_corner_position(0, 0, 1920, 1080, 440, 270, PipCorner::TopRight),
            (1920 - 440 - 24, 24)
        );
        assert_eq!(
            compute_corner_position(0, 0, 1920, 1080, 440, 270, PipCorner::BottomLeft),
            (24, 1080 - 270 - 24 - 48)
        );
        assert_eq!(
            compute_corner_position(0, 0, 1920, 1080, 440, 270, PipCorner::BottomRight),
            (1920 - 440 - 24, 1080 - 270 - 24 - 48)
        );
    }
}
