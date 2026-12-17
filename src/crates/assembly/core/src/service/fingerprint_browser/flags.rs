use std::path::Path;

use super::types::{FingerprintProfile, DEFAULT_FINGERPRINT_BRAND};

pub const VALID_PLATFORMS: [&str; 3] = ["windows", "macos", "linux"];
pub const VALID_BRANDS: [&str; 4] = ["Chrome", "Edge", "Opera", "Vivaldi"];
pub const VALID_DISABLE_SPOOFING_ITEMS: [&str; 5] =
    ["font", "audio", "canvas", "clientrects", "gpu"];

/// Trusted Flint desktop WebView origins permitted to attach to loopback CDP
/// endpoints for live in-app Screencast preview (`BrowserPreviewPanel`).
pub const TRUSTED_CDP_ORIGINS: &str = "http://openbitfun-ui.localhost,https://openbitfun-ui.localhost,openbitfun-ui://localhost,http://tauri.localhost,https://tauri.localhost,tauri://localhost,http://localhost:1422,http://127.0.0.1:1422";

pub fn host_default_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "windows"
    }
}

/// Generates a non-zero 32-bit fingerprint seed without requiring extra RNG crates.
pub fn generate_random_seed() -> u32 {
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let raw = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    // Keep within positive signed 32-bit range so Chromium's `base::StringToInt`
    // parses the `--fingerprint=<seed>` flag cleanly across all platforms.
    let positive = raw & 0x7FFF_FFFF;
    if positive == 0 {
        100_001
    } else {
        positive
    }
}

/// Filters and deduplicates `--disable-spoofing` items against the Chrome 144+ allowlist.
pub fn sanitize_disable_spoofing(items: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in items {
        let lower = raw.trim().to_ascii_lowercase();
        if VALID_DISABLE_SPOOFING_ITEMS.contains(&lower.as_str()) && !out.contains(&lower) {
            out.push(lower);
        }
    }
    out
}

fn has_control_or_newline(s: &str) -> bool {
    s.chars().any(|c| c.is_control() || matches!(c, '\r' | '\n'))
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty() && !has_control_or_newline(s))
}

/// Validates an optional Chromium initial navigation URL:
/// - rejects empty strings, control characters/newlines, and `-`-prefixed flag strings;
/// - allows only `http://`, `https://`, or `about:blank` (case-insensitive).
pub fn sanitize_initial_url(value: Option<&str>) -> Option<&str> {
    let url = non_empty_trimmed(value)?;
    if url.starts_with('-') {
        return None;
    }
    if url.eq_ignore_ascii_case("about:blank") {
        return Some(url);
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let rest = if lower.starts_with("https://") {
            &url[8..]
        } else {
            &url[7..]
        };
        if !rest.is_empty() && !rest.starts_with('/') && !rest.chars().any(char::is_whitespace) {
            return Some(url);
        }
    }
    None
}

fn proxy_has_embedded_credentials(proxy: &str) -> bool {
    let after_scheme = proxy
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(proxy);
    let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
    authority.contains('@')
}

/// Builds the pure `adryfish/fingerprint-chromium` fingerprint flags for a profile.
///
/// Used both for direct Chromium launches and for `AGENT_BROWSER_ARGS` injection
/// into Slipwing / `agent-browser`.
pub fn build_fingerprint_flags(profile: &FingerprintProfile) -> Vec<String> {
    build_fingerprint_flags_with_extra_disable_spoofing(profile, &[])
}

fn build_fingerprint_flags_with_extra_disable_spoofing(
    profile: &FingerprintProfile,
    extra_disable_spoofing: &[&str],
) -> Vec<String> {
    let seed = if profile.seed == 0 {
        100_001
    } else {
        profile.seed & 0x7FFF_FFFF
    };
    let mut args = vec![format!("--fingerprint={seed}")];

    if let Some(platform) = non_empty_trimmed(profile.platform.as_deref()) {
        let lower = platform.to_ascii_lowercase();
        if VALID_PLATFORMS.contains(&lower.as_str()) {
            args.push(format!("--fingerprint-platform={lower}"));
        }
    }

    if let Some(version) = non_empty_trimmed(profile.platform_version.as_deref()) {
        args.push(format!("--fingerprint-platform-version={version}"));
    }

    let brand =
        non_empty_trimmed(Some(profile.brand.as_str())).unwrap_or(DEFAULT_FINGERPRINT_BRAND);
    args.push(format!("--fingerprint-brand={brand}"));

    if let Some(brand_version) = non_empty_trimmed(profile.brand_version.as_deref()) {
        args.push(format!("--fingerprint-brand-version={brand_version}"));
    }

    if let Some(cores) = profile.hardware_concurrency.filter(|c| *c > 0 && *c <= 128) {
        args.push(format!("--fingerprint-hardware-concurrency={cores}"));
    }

    if let Some(tz) = non_empty_trimmed(profile.timezone.as_deref()) {
        args.push(format!("--timezone={tz}"));
    }

    if let Some(lang) = non_empty_trimmed(profile.lang.as_deref()) {
        args.push(format!("--lang={lang}"));
    }

    if let Some(accept_lang) = non_empty_trimmed(profile.accept_lang.as_deref()) {
        args.push(format!("--accept-lang={accept_lang}"));
    }

    let mut disabled = sanitize_disable_spoofing(&profile.disable_spoofing);
    for &extra in extra_disable_spoofing {
        let lower = extra.trim().to_ascii_lowercase();
        if VALID_DISABLE_SPOOFING_ITEMS.contains(&lower.as_str()) && !disabled.contains(&lower) {
            disabled.push(lower);
        }
    }
    if !disabled.is_empty() {
        args.push(format!("--disable-spoofing={}", disabled.join(",")));
    }

    args
}

/// Builds the full Chromium argument vector for launching a managed profile directly.
pub fn build_chromium_launch_args(
    profile: &FingerprintProfile,
    user_data_dir: &Path,
    cdp_port: Option<u16>,
    headless: bool,
    initial_url: Option<&str>,
) -> Vec<String> {
    // `adryfish/fingerprint-chromium` 150 crashes its renderer against anti-bot Canvas/WebGL
    // probes (e.g. Tencent `txCaptcha.html` / TDID ~3.5s after load):
    // - `canvas` spoofing crashes both headed and headless tabs;
    // - `gpu` spoofing additionally crashes under headless SwiftShader.
    // Disabling `canvas` (and `gpu` in headless mode) avoids the crash while preserving all
    // other fingerprint spoofing (`seed`, `platform`, `brand`, `font`, `audio`, `clientrects`).
    let extra_disable: &[&str] = if headless {
        &["gpu", "canvas"]
    } else {
        &["canvas"]
    };
    let mut args = build_fingerprint_flags_with_extra_disable_spoofing(profile, extra_disable);

    args.push(format!("--user-data-dir={}", user_data_dir.display()));
    args.push("--no-first-run".to_string());
    args.push("--no-default-browser-check".to_string());

    if let Some(proxy) = non_empty_trimmed(profile.proxy_server.as_deref()) {
        // Native Chromium `--proxy-server` rejects embedded user:pass credentials.
        if !proxy_has_embedded_credentials(proxy) {
            args.push(format!("--proxy-server={proxy}"));
        }
    }

    if let Some(port) = cdp_port {
        args.push(format!("--remote-debugging-port={port}"));
        args.push("--remote-debugging-address=127.0.0.1".to_string());
        args.push(format!("--remote-allow-origins={TRUSTED_CDP_ORIGINS}"));
    }

    if headless {
        args.push("--headless=new".to_string());
    }

    if let Some(url) = sanitize_initial_url(initial_url) {
        args.push("--".to_string());
        args.push(url.to_string());
    }

    args
}

/// Builds the Slipwing / `agent-browser` environment variables that route `clean`
/// and `space` browser runs through the managed fingerprint Chromium kernel.
pub fn build_slipwing_browser_env(
    executable_path: &Path,
    profile: &FingerprintProfile,
) -> Vec<(String, String)> {
    let exe = executable_path.to_string_lossy().to_string();
    // Slipwing's background runs always pass `--headless=new --enable-unsafe-swiftshader`.
    // Disable `gpu` and `canvas` spoofing so SwiftShader WebGL/Canvas anti-bot probes don't crash the renderer tab.
    let fp_flags = build_fingerprint_flags_with_extra_disable_spoofing(profile, &["gpu", "canvas"]);
    let mut env = vec![
        ("AGENT_BROWSER_EXECUTABLE_PATH".to_string(), exe.clone()),
        ("AGENT_DESKTOP_SPACE_CHROME".to_string(), exe),
        // `agent-browser` parses newline-separated args without splitting commas inside values
        // (crucial for `--accept-lang=zh-CN,zh` and `--disable-spoofing=font,gpu`).
        ("AGENT_BROWSER_ARGS".to_string(), fp_flags.join("\n")),
        (
            "AGENT_BROWSER_NO_VERSION_CHECK".to_string(),
            "1".to_string(),
        ),
    ];

    if let Some(proxy) = non_empty_trimmed(profile.proxy_server.as_deref()) {
        env.push(("AGENT_BROWSER_PROXY".to_string(), proxy.to_string()));
    }

    env
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn sample_profile() -> FingerprintProfile {
        FingerprintProfile {
            id: "agent-default".to_string(),
            name: "Agent Default".to_string(),
            description: String::new(),
            seed: 42_019,
            platform: Some("windows".to_string()),
            platform_version: Some("10.0.0".to_string()),
            brand: "Chrome".to_string(),
            brand_version: None,
            hardware_concurrency: Some(8),
            timezone: Some("Asia/Shanghai".to_string()),
            lang: Some("zh-CN".to_string()),
            accept_lang: Some("zh-CN,zh,en-US,en".to_string()),
            proxy_server: Some("http://127.0.0.1:7890".to_string()),
            disable_spoofing: vec!["GPU".to_string(), "invalid".to_string(), "gpu".to_string()],
            created_at: "2026-12-07T00:00:00Z".to_string(),
            updated_at: "2026-12-07T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn builds_chrome_144_fingerprint_flags_cleanly() {
        let flags = build_fingerprint_flags(&sample_profile());
        assert!(flags.contains(&"--fingerprint=42019".to_string()));
        assert!(flags.contains(&"--fingerprint-platform=windows".to_string()));
        assert!(flags.contains(&"--fingerprint-platform-version=10.0.0".to_string()));
        assert!(flags.contains(&"--fingerprint-brand=Chrome".to_string()));
        assert!(flags.contains(&"--fingerprint-hardware-concurrency=8".to_string()));
        assert!(flags.contains(&"--timezone=Asia/Shanghai".to_string()));
        assert!(flags.contains(&"--lang=zh-CN".to_string()));
        assert!(flags.contains(&"--accept-lang=zh-CN,zh,en-US,en".to_string()));
        assert!(flags.contains(&"--disable-spoofing=gpu".to_string()));
    }

    #[test]
    fn launch_args_omit_authenticated_proxy_for_direct_chromium_but_keep_for_slipwing() {
        let mut profile = sample_profile();
        profile.proxy_server = Some("http://alice:secret@127.0.0.1:7890".to_string());

        let direct = build_chromium_launch_args(
            &profile,
            &PathBuf::from("C:/tmp/profile"),
            Some(9222),
            true,
            Some("https://example.com"),
        );
        assert!(!direct.iter().any(|arg| arg.starts_with("--proxy-server=")));
        assert!(direct.contains(&"--remote-debugging-port=9222".to_string()));
        assert!(direct
            .iter()
            .any(|arg| arg.starts_with("--remote-allow-origins=http://openbitfun-ui.localhost")));
        assert!(direct.contains(&"--headless=new".to_string()));
        assert_eq!(
            direct.last().map(String::as_str),
            Some("https://example.com")
        );

        let env = build_slipwing_browser_env(&PathBuf::from("C:/fp/chrome.exe"), &profile);
        let env_map: std::collections::HashMap<_, _> = env.into_iter().collect();
        assert_eq!(
            env_map.get("AGENT_BROWSER_PROXY").map(String::as_str),
            Some("http://alice:secret@127.0.0.1:7890")
        );
        assert_eq!(
            env_map
                .get("AGENT_DESKTOP_SPACE_CHROME")
                .map(String::as_str),
            Some("C:/fp/chrome.exe")
        );
        // Comma-containing flags remain intact when newline-delimited.
        let args = env_map.get("AGENT_BROWSER_ARGS").unwrap();
        assert!(args
            .lines()
            .any(|line| line == "--accept-lang=zh-CN,zh,en-US,en"));
    }

    #[test]
    fn launch_and_slipwing_apply_crash_guard_spoofing_disables() {
        let mut profile = sample_profile();
        profile.disable_spoofing.clear();

        let headed = build_chromium_launch_args(
            &profile,
            &PathBuf::from("C:/tmp/profile"),
            Some(9222),
            false,
            None,
        );
        assert!(headed.contains(&"--disable-spoofing=canvas".to_string()));

        let headless = build_chromium_launch_args(
            &profile,
            &PathBuf::from("C:/tmp/profile"),
            Some(9222),
            true,
            None,
        );
        assert!(headless.contains(&"--disable-spoofing=gpu,canvas".to_string()));

        let env = build_slipwing_browser_env(&PathBuf::from("C:/fp/chrome.exe"), &profile);
        let args = env
            .into_iter()
            .find(|(k, _)| k == "AGENT_BROWSER_ARGS")
            .map(|(_, v)| v)
            .unwrap();
        assert!(args
            .lines()
            .any(|line| line == "--disable-spoofing=gpu,canvas"));
    }

    #[test]
    fn random_seed_stays_positive_32bit() {
        for _ in 0..32 {
            let seed = generate_random_seed();
            assert!(seed > 0);
            assert!(seed <= i32::MAX as u32);
        }
    }

    #[test]
    fn security_rejects_control_chars_and_newline_arg_injection_in_flags() {
        let mut profile = sample_profile();
        profile.lang = Some("zh-CN\n--gpu-launcher=calc.exe".to_string());
        profile.accept_lang = Some("zh-CN\r\n--load-extension=/tmp/evil".to_string());
        profile.timezone = Some("Asia/Shanghai\n--no-sandbox".to_string());
        profile.platform_version = Some("10.0.0\0--evil".to_string());
        profile.brand = "Chrome\n--disable-web-security".to_string();
        profile.brand_version = Some("150\n--evil".to_string());
        profile.proxy_server = Some("http://127.0.0.1:7890\n--evil".to_string());

        let flags = build_fingerprint_flags(&profile);
        assert!(flags.iter().all(|f| !f.contains('\n') && !f.contains('\r') && !f.contains('\0')));
        assert!(!flags.iter().any(|f| f.contains("--gpu-launcher")));
        assert!(!flags.iter().any(|f| f.contains("--load-extension")));
        assert!(!flags.iter().any(|f| f.contains("--no-sandbox")));
        assert!(!flags.iter().any(|f| f.contains("--disable-web-security")));
        assert!(flags.contains(&"--fingerprint-brand=Chrome".to_string()));

        let env = build_slipwing_browser_env(&PathBuf::from("C:/fp/chrome.exe"), &profile);
        let env_map: std::collections::HashMap<_, _> = env.into_iter().collect();
        assert!(!env_map.contains_key("AGENT_BROWSER_PROXY"));
        let args = env_map.get("AGENT_BROWSER_ARGS").unwrap();
        assert!(!args.lines().any(|line| line.starts_with("--gpu-launcher")));
        assert!(args.lines().any(|line| line == "--disable-spoofing=gpu,canvas"));
    }

    #[test]
    fn security_initial_url_allows_http_https_about_blank_and_blocks_flags_or_schemes() {
        let profile = sample_profile();

        // Allowed URLs get separated with `--`
        for allowed in ["https://example.com/a?b=1", "http://127.0.0.1:8080", "about:blank"] {
            let args = build_chromium_launch_args(
                &profile,
                &PathBuf::from("C:/tmp/profile"),
                Some(9222),
                true,
                Some(allowed),
            );
            let len = args.len();
            assert_eq!(args[len - 2], "--");
            assert_eq!(args[len - 1], allowed);
            assert!(args.contains(&"--disable-spoofing=gpu,canvas".to_string()));
        }

        // Disallowed URLs (CLI flag injection, dangerous schemes, newline injection) are dropped
        for blocked in [
            "--gpu-launcher=calc.exe",
            "-flag",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "chrome://settings",
            "https://example.com\n--no-sandbox",
            "https://example.com --no-sandbox",
        ] {
            let args = build_chromium_launch_args(
                &profile,
                &PathBuf::from("C:/tmp/profile"),
                Some(9222),
                false,
                Some(blocked),
            );
            assert!(!args.iter().any(|a| a == blocked), "blocked URL leaked: {blocked}");
            assert!(!args.contains(&"--".to_string()));
            assert!(args.iter().any(|a| a.starts_with("--disable-spoofing=") && a.contains("canvas")));
        }
    }
}
