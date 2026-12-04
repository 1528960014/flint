use std::path::Path;

use base64::{engine::general_purpose, Engine as _};
use serde::{Deserialize, Serialize};
use tokio::{fs, io::AsyncReadExt};

pub(super) const MAX_METADATA_BYTES: usize = 64 * 1024;

#[derive(Clone, Default, Deserialize, Serialize)]
pub(super) struct GoogleIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) display_name: Option<String>,
}

#[derive(Deserialize)]
struct StoredLogin<'a> {
    #[serde(borrow)]
    id_token: Option<&'a str>,
    #[serde(borrow)]
    token: Option<TokenIdentity<'a>>,
    id_token_email: Option<String>,
    email: Option<String>,
    #[serde(alias = "name")]
    display_name: Option<String>,
}

#[derive(Deserialize)]
struct TokenIdentity<'a> {
    id_token: Option<&'a str>,
}

#[derive(Deserialize)]
struct GoogleClaims {
    iss: String,
    sub: String,
    email: Option<String>,
    email_verified: Option<bool>,
    name: Option<String>,
}

fn valid_email(email: &str) -> bool {
    email.len() <= 254
        && !email.contains(|ch: char| ch.is_whitespace() || ch.is_control())
        && email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty() && !domain.contains('@') && domain.contains('.')
        })
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 256 && !name.contains(char::is_control)
}

fn google_claims(token: &str) -> Option<GoogleClaims> {
    let (header, rest) = token.split_once('.')?;
    let (payload, signature) = rest.split_once('.')?;
    if header.is_empty() || signature.is_empty() || signature.contains('.') {
        return None;
    }
    let payload = general_purpose::URL_SAFE_NO_PAD.decode(payload).ok()?;
    let claims: GoogleClaims = serde_json::from_slice(&payload).ok()?;
    // Unverified JWT claims are display metadata only, never authorization.
    (matches!(
        claims.iss.as_str(),
        "accounts.google.com" | "https://accounts.google.com"
    ) && !claims.sub.trim().is_empty())
    .then_some(claims)
}

pub(super) fn credential_identity(bytes: &[u8]) -> GoogleIdentity {
    fn decode(bytes: &[u8]) -> Option<GoogleIdentity> {
        let text = std::str::from_utf8(bytes).ok()?.trim();
        let decoded;
        let json = if let Some(encoded) = text.strip_prefix("go-keyring-base64:") {
            decoded = general_purpose::STANDARD.decode(encoded).ok()?;
            &decoded
        } else if let Some(encoded) = text.strip_prefix("go-keyring-encoded:") {
            decoded = hex::decode(encoded).ok()?;
            &decoded
        } else {
            text.as_bytes()
        };
        // Deserialize only identity fields; serde skips the access/refresh tokens.
        let login: StoredLogin<'_> = serde_json::from_slice(json).ok()?;
        let claims = login
            .id_token
            .or_else(|| login.token.and_then(|token| token.id_token))
            .and_then(google_claims);
        let (email, name) = claims.map_or((None, None), |claims| {
            let email = claims.email.filter(|_| claims.email_verified == Some(true));
            (email, claims.name)
        });
        Some(GoogleIdentity {
            email: email
                .filter(|email| valid_email(email))
                .or_else(|| login.id_token_email.filter(|email| valid_email(email)))
                .or_else(|| login.email.filter(|email| valid_email(email))),
            display_name: name
                .filter(|name| valid_name(name))
                .or_else(|| login.display_name.filter(|name| valid_name(name))),
        })
    }

    if bytes.len() > MAX_METADATA_BYTES {
        return GoogleIdentity::default();
    }
    decode(bytes).unwrap_or_default()
}

pub(super) async fn read_metadata_file(path: &Path) -> Option<Vec<u8>> {
    if !fs::metadata(path).await.ok()?.is_file() {
        return None;
    }
    let mut file = fs::File::open(path)
        .await
        .ok()?
        .take((MAX_METADATA_BYTES + 1) as u64);
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).await.ok()?;
    (bytes.len() <= MAX_METADATA_BYTES).then_some(bytes)
}

#[cfg(test)]
#[allow(dead_code)]
#[derive(Default, Deserialize)]
pub(super) struct GoogleAccountIndex {
    #[serde(default)]
    active: Option<String>,
    #[serde(default)]
    old: Vec<String>,
}

#[cfg(test)]
#[allow(dead_code)]
impl GoogleAccountIndex {
    pub(super) async fn read(home: &Path) -> Self {
        read_metadata_file(&home.join("google_accounts.json"))
            .await
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub(super) fn emails(self) -> impl Iterator<Item = String> {
        self.active
            .into_iter()
            .chain(self.old)
            .filter(|email| valid_email(email))
    }
}
