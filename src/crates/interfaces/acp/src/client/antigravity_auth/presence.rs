use std::{
    collections::HashMap,
    ffi::OsString,
    io::ErrorKind,
    path::{Path, PathBuf},
};

pub(super) use openbitfun_services_core::native_credentials::Presence;
use tokio::fs;

use super::identity::{credential_identity, read_metadata_file, GoogleIdentity};

pub(super) const APP_DATA: &str = "antigravity-cli";
pub(super) const TOKEN_FILE: &str = "antigravity-oauth-token";
pub(super) const FORCE_FILE_STORE: &str = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";

async fn file_presence(path: &Path) -> Presence {
    match fs::metadata(path).await {
        Ok(entry) if entry.is_file() => Presence::Present,
        Ok(_) => Presence::Absent,
        Err(error) if error.kind() == ErrorKind::NotFound => Presence::Absent,
        Err(_) => Presence::Locked,
    }
}

pub(super) async fn file_token(home: &Path) -> Presence {
    file_presence(&home.join(APP_DATA).join(TOKEN_FILE)).await
}

pub(super) async fn file_identity(home: &Path) -> GoogleIdentity {
    read_metadata_file(&home.join(APP_DATA).join(TOKEN_FILE))
        .await
        .map_or_else(GoogleIdentity::default, |bytes| credential_identity(&bytes))
}

pub(super) async fn google_presence(
    home: Option<&Path>,
    _env: &HashMap<String, String>,
    _isolated: bool,
) -> Presence {
    let Some(home) = home else {
        return Presence::Locked;
    };
    file_token(home).await
}

pub(super) async fn adc_presence(env: &HashMap<String, String>) -> Presence {
    let explicit = env_value(env, "GOOGLE_APPLICATION_CREDENTIALS").map(PathBuf::from);
    if let Some(path) = explicit.filter(|path| !path.as_os_str().is_empty()) {
        // Passive probes never resolve relative paths against the desktop cwd.
        return if path.is_absolute() {
            file_presence(&path).await
        } else {
            Presence::Locked
        };
    }
    let config_dir = env_value(env, "CLOUDSDK_CONFIG")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            #[cfg(windows)]
            {
                std::env::var_os("APPDATA").map(|path| PathBuf::from(path).join("gcloud"))
            }
            #[cfg(not(windows))]
            {
                dirs::home_dir().map(|home| home.join(".config/gcloud"))
            }
        });
    match config_dir {
        Some(dir) if dir.is_absolute() => {
            file_presence(&dir.join("application_default_credentials.json")).await
        }
        _ => Presence::Locked,
    }
}

fn env_value(env: &HashMap<String, String>, name: &str) -> Option<OsString> {
    env.get(name)
        .or_else(|| {
            if cfg!(windows) {
                env.iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value)
            } else {
                None
            }
        })
        .map(OsString::from)
        .or_else(|| std::env::var_os(name))
}
