use std::{
    collections::HashMap,
    ffi::OsString,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use openbitfun_services_core::native_credentials;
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

async fn fallback_marker(home: &Path) -> Presence {
    let mut entries = match fs::read_dir(home.join(APP_DATA)).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Presence::Absent,
        Err(_) => return Presence::Locked,
    };
    loop {
        match entries.next_entry().await {
            Ok(Some(entry))
                if entry
                    .file_name()
                    .as_encoded_bytes()
                    .starts_with(b"keyring-marker-") =>
            {
                return file_presence(&entry.path()).await;
            }
            Ok(Some(_)) => {}
            Ok(None) => return Presence::Absent,
            Err(_) => return Presence::Locked,
        }
    }
}

pub(super) async fn google_presence(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    isolated: bool,
) -> Presence {
    google_login(home, env, isolated, false).await.0
}

pub(super) async fn google_login(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    isolated: bool,
    read_identity: bool,
) -> (Presence, GoogleIdentity) {
    let Some(home) = home else {
        return (Presence::Locked, GoogleIdentity::default());
    };
    let file = file_token(home).await;
    let forced_file = isolated
        || matches!(
            env_value(env, FORCE_FILE_STORE)
                .as_deref()
                .and_then(|value| value.to_str()),
            Some("1" | "true" | "TRUE")
        );
    if !forced_file {
        let marker = fallback_marker(home).await;
        // Normal native launches prefer the keyring; an old fallback file may
        // belong to a different account. A fallback marker makes the file primary.
        if marker != Presence::Present || file != Presence::Present {
            let (presence, identity) = keyring_login(read_identity).await;
            if presence == Presence::Present || file == Presence::Absent {
                return (presence, identity);
            }
        }
    }
    let identity = if read_identity && file == Presence::Present {
        file_identity(home).await
    } else {
        GoogleIdentity::default()
    };
    (file, identity)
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

async fn keyring_login(read_identity: bool) -> (Presence, GoogleIdentity) {
    let project = read_identity.then_some(credential_identity as fn(&[u8]) -> GoogleIdentity);
    let (presence, identity) = native_credentials::observe("gemini", "antigravity", project).await;
    (presence, identity.unwrap_or_default())
}
