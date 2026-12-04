use std::path::PathBuf;

use base64::{engine::general_purpose, Engine as _};
use openbitfun_services_core::process_manager::create_tokio_command;
use serde_json::{json, to_value};
use tempfile::{tempdir, TempDir};

use super::{identity::credential_identity, presence, AcpClientConfig, AntigravityAuth};

fn test_home() -> (TempDir, AntigravityAuth, AcpClientConfig) {
    let dir = tempdir().unwrap();
    let native_dir = dir.path().join("native");
    let mut auth = AntigravityAuth::new(dir.path());
    auth.native_dir = Some(native_dir);
    let config = serde_json::from_value(json!({
        "command": dir.path().join("missing-agy"),
        "env": {
            "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
            "GOOGLE_APPLICATION_CREDENTIALS": dir.path().join("absent-adc.json"),
        },
    }))
    .unwrap();
    (dir, auth, config)
}

fn id_token(issuer: &str, email_verified: bool) -> String {
    let claims = json!({
        "iss": issuer,
        "sub": "test-subject",
        "email": "google@example.com",
        "email_verified": email_verified,
        "name": "Google User",
    });
    format!(
        "header.{}.signature",
        general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string())
    )
}

#[test]
fn credential_documents_project_only_google_display_metadata() {
    let token = id_token("https://accounts.google.com", true);
    for document in [
        json!({"token": {"access_token": "private-access"}, "id_token": token}),
        json!({"access_token": "private-access", "refresh_token": "private-refresh", "id_token": token}),
        json!({"token": {"access_token": "private-access", "id_token": token}}),
    ] {
        let bytes = document.to_string();
        for wrapped in [
            bytes.clone(),
            format!(
                "go-keyring-base64:{}",
                general_purpose::STANDARD.encode(&bytes)
            ),
            format!("go-keyring-encoded:{}", hex::encode(&bytes)),
        ] {
            assert_eq!(
                to_value(credential_identity(wrapped.as_bytes())).unwrap(),
                json!({"email": "google@example.com", "display_name": "Google User"}),
            );
        }
    }
    for token in [
        id_token("https://example.com", true),
        id_token("accounts.google.com", false),
        "bad.jwt".into(),
    ] {
        let document = json!({"id_token": token, "access_token": "private-access"});
        assert!(credential_identity(document.to_string().as_bytes())
            .email
            .is_none());
    }
    let windows = br#"{"auth_method":"consumer","id_token_email":"stored@example.com","token":{"access_token":"private-access","refresh_token":"private-refresh"}}"#;
    assert_eq!(
        to_value(credential_identity(windows)).unwrap(),
        json!({"email": "stored@example.com"})
    );
}

#[tokio::test]
async fn passive_snapshot_ignores_host_native_credentials_and_stays_isolated() {
    let (_dir, auth, mut config) = test_home();
    let missing = to_value(auth.snapshot(&config, None).await.unwrap()).unwrap();
    assert_eq!(missing["status"], "cli_missing");
    assert_eq!(missing["backendAvailable"], true);
    assert!(!auth.root.exists());

    // This executable cannot be agy; status must rely only on filesystem facts.
    config.command = std::env::current_exe()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    let out = to_value(auth.snapshot(&config, None).await.unwrap()).unwrap();
    assert_eq!(out["status"], "signed_out");

    // Writing a token to the host native ~/.gemini directory must NEVER leak
    // into Flint's isolated account list.
    let app_data = auth.native_dir.as_ref().unwrap().join(presence::APP_DATA);
    tokio::fs::create_dir_all(&app_data).await.unwrap();
    tokio::fs::write(
        app_data.join(presence::TOKEN_FILE),
        br#"{"token":{"access_token":"opaque-token"},"id_token_email":"native@example.com"}"#,
    )
    .await
    .unwrap();
    let isolated = to_value(auth.snapshot(&config, None).await.unwrap()).unwrap();
    assert_eq!(isolated["status"], "signed_out");
    assert!(isolated["activeAccountId"].is_null());
    assert_eq!(isolated["accounts"], json!([]));
    assert_eq!(isolated["adcAvailable"], false);
    assert!(isolated["flow"].is_null());
    assert!(!isolated.to_string().contains("opaque-token"));
    assert!(!isolated.to_string().contains("native@example.com"));
    assert!(!auth.root.exists());
    assert_eq!(
        auth.switch(&config, "native").await.err(),
        Some("antigravity.account_not_found")
    );
}

#[tokio::test]
async fn list_resolves_isolated_profiles_attaches_disk_usage_cache_and_migrates_legacy_native_active() {
    let (dir, auth, config) = test_home();
    let native = auth.native_dir.as_ref().unwrap();
    tokio::fs::create_dir_all(native).await.unwrap();
    tokio::fs::write(
        native.join("google_accounts.json"),
        br#"{"active":"not-signed-in@example.com","old":["old@example.com"]}"#,
    )
    .await
    .unwrap();

    let mut legacy_accounts = Vec::new();
    let mut ids = Vec::new();
    for email in ["first@example.com", "second@example.com"] {
        let id = uuid::Uuid::new_v4();
        ids.push(id.to_string());
        let home = dir.path().join(id.to_string());
        let app_data = home.join(presence::APP_DATA);
        tokio::fs::create_dir_all(&app_data).await.unwrap();
        tokio::fs::write(
            app_data.join(presence::TOKEN_FILE),
            json!({"id_token_email": email, "access_token": "secret"}).to_string(),
        )
        .await
        .unwrap();
        legacy_accounts.push(json!({"id": id, "gemini_dir": home, "auth_kind": "google_oauth"}));
    }
    // Legacy vault pointing to "native" must cleanly fall back to the first isolated account.
    let legacy = json!({"accounts": legacy_accounts, "active_account_id": "native"}).to_string();
    auth.vault()
        .set("registry-v1", legacy.as_bytes())
        .await
        .unwrap();

    // Pre-seed passive disk usage cache for the first account.
    let usage_cache = json!({
        ids[0].clone(): {
            "status": "ok",
            "accountId": ids[0].clone(),
            "accountEmail": "first@example.com",
            "groups": [{
                "name": "Gemini Models",
                "buckets": [{
                    "id": "gemini-5h",
                    "name": "Five Hour Limit Remaining",
                    "window": "5h",
                    "remainingPercent": 72.5,
                    "usedPercent": 27.5
                }]
            }],
            "checkedAt": "2026-12-04T12:00:00Z",
            "cached": true
        }
    });
    tokio::fs::write(auth.usage_cache_path(), usage_cache.to_string())
        .await
        .unwrap();

    let out = to_value(auth.list(&config).await.unwrap()).unwrap();
    assert_eq!(out["accounts"].as_array().unwrap().len(), 2);
    assert_eq!(out["accounts"][0]["email"], "first@example.com");
    assert_eq!(out["accounts"][0]["active"], true);
    assert_eq!(out["activeAccountId"], ids[0]);
    assert_eq!(
        out["accounts"][0]["usage"]["groups"][0]["buckets"][0]["remainingPercent"],
        72.5
    );
    assert!(out["accounts"][1]["usage"].is_null());
    assert_eq!(out["accounts"][1]["email"], "second@example.com");
    assert_eq!(out["accounts"][1]["active"], false);
    assert_eq!(out["cachedGoogleEmails"], json!([]));
    assert!(!out.to_string().contains("secret"));
    assert!(!out.to_string().contains("not-signed-in@example.com"));
    assert_eq!(
        auth.vault().get("registry-v1").await.unwrap().unwrap(),
        legacy.as_bytes()
    );
    // Old readers ignore the additive identity metadata when opening a newer vault.
    #[derive(serde::Deserialize)]
    struct OldAccount {
        #[serde(flatten)]
        credential: super::Credential,
    }
    let mut registry = auth.read_registry().await.unwrap();
    registry.accounts[1].identity.email = Some("persisted@example.com".into());
    let saved = to_value(&registry.accounts[1]).unwrap();
    let old: OldAccount = serde_json::from_value(saved.clone()).unwrap();
    assert!(matches!(old.credential, super::Credential::GoogleOauth));
    let reopened: super::SavedAccount = serde_json::from_value(saved).unwrap();
    assert_eq!(
        reopened.identity.email.as_deref(),
        Some("persisted@example.com")
    );
}

#[tokio::test]
async fn adc_is_selectable_without_creating_a_google_account_row() {
    let (dir, auth, mut config) = test_home();
    config.command = std::env::current_exe()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    tokio::fs::write(dir.path().join("absent-adc.json"), b"private-adc")
        .await
        .unwrap();
    let snapshot = to_value(auth.snapshot(&config, None).await.unwrap()).unwrap();
    assert_eq!(snapshot["status"], "signed_in");
    assert_eq!(snapshot["authKind"], "vertex");
    assert_eq!(snapshot["adcAvailable"], true);
    assert_eq!(snapshot["activeAccountId"], "adc");
    assert_eq!(snapshot["accounts"], json!([]));
    assert!(!snapshot.to_string().contains("private-adc"));

    let keyed = to_value(
        auth.set_api_key(&config, "private-gemini-key", None)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(keyed["authKind"], "api_key");
    assert_eq!(keyed["adcAvailable"], true);
    assert_eq!(keyed["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(keyed["accounts"][0]["authKind"], "api_key");

    let adc = to_value(auth.switch(&config, "adc").await.unwrap()).unwrap();
    assert_eq!(adc["authKind"], "vertex");
    assert_eq!(adc["activeAccountId"], "adc");
    assert_eq!(adc["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(adc["accounts"][0]["active"], false);
}

#[tokio::test]
async fn locked_adc_probe_does_not_report_signed_out() {
    let (_dir, auth, mut config) = test_home();
    config.env.insert(
        "GOOGLE_APPLICATION_CREDENTIALS".into(),
        "relative-adc.json".into(),
    );
    config.command = std::env::current_exe()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    let snapshot = to_value(auth.snapshot(&config, None).await.unwrap()).unwrap();
    assert_eq!(snapshot["status"], "checking");
    assert!(snapshot["error"]
        .as_str()
        .unwrap()
        .starts_with("antigravity.secret_store_unavailable:"));
}

#[tokio::test]
async fn account_selection_survives_reopen_and_only_selected_key_reaches_acp_environment() {
    let (dir, auth, mut config) = test_home();
    config.command = std::env::current_exe()
        .unwrap()
        .into_os_string()
        .into_string()
        .unwrap();
    let first_key = "flint-test-secret-first";
    let second_key = "flint-test-secret-second";
    let first = to_value(auth.set_api_key(&config, first_key, None).await.unwrap()).unwrap();
    let first_id = first["activeAccountId"].as_str().unwrap();
    let first_home = PathBuf::from(first["accounts"][0]["geminiDir"].as_str().unwrap());
    assert_eq!(first["status"], "signed_in");
    assert_eq!(first["accounts"][0]["authKind"], "api_key");
    assert!(!first.to_string().contains(first_key));

    let second = to_value(auth.set_api_key(&config, second_key, None).await.unwrap()).unwrap();
    let second_id = second["activeAccountId"].as_str().unwrap();
    assert_ne!(first_id, second_id);
    assert!(!second.to_string().contains(first_key));
    assert!(!second.to_string().contains(second_key));
    assert_eq!(
        auth.remove(&config, second_id).await.err(),
        Some("antigravity.account_in_use")
    );
    let vault = tokio::fs::read_to_string(auth.vault_path()).await.unwrap();
    assert!(!vault.contains(first_key));
    assert!(!vault.contains(second_key));

    let switched = to_value(auth.switch(&config, first_id).await.unwrap()).unwrap();
    assert_eq!(switched["activeAccountId"], first_id);
    drop(auth);
    let reopened = AntigravityAuth::new(dir.path());
    let launch = reopened.launch_account(&config).await.unwrap().unwrap();
    assert_eq!(launch.home(), Some(first_home.as_path()));
    let mut cmd = create_tokio_command("agy");
    launch.apply(&mut cmd);
    let cmd = cmd.as_std();
    let env = |name: &str| {
        cmd.get_envs()
            .find_map(|(key, value)| (key == name).then_some(value).flatten())
    };
    assert_eq!(env("GEMINI_HOME"), Some(first_home.as_os_str()));
    assert_eq!(
        env("GEMINI_API_KEY").and_then(|value| value.to_str()),
        Some(first_key)
    );
    assert_eq!(
        env(presence::FORCE_FILE_STORE).and_then(|value| value.to_str()),
        Some("1")
    );
    assert!(env("ANTIGRAVITY_CREDENTIAL_SCOPE")
        .and_then(|value| value.to_str())
        .is_some_and(|scope| scope.starts_with("flint-")));
    let settings: serde_json::Value = serde_json::from_slice(
        &tokio::fs::read(first_home.join(presence::APP_DATA).join("settings.json"))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(settings["modelProvider"], "gemini");
    assert!(!settings.to_string().contains(first_key));

    let removed = to_value(reopened.remove(&config, second_id).await.unwrap()).unwrap();
    assert!(!removed["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|account| account["id"] == second_id));
    let temporary_vaults = std::fs::read_dir(&reopened.root)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("accounts.tmp-")
        })
        .count();
    assert_eq!(temporary_vaults, 0);
}

#[tokio::test]
async fn unreadable_vault_refuses_status_and_mutation_without_overwriting_it() {
    let (_dir, auth, config) = test_home();
    tokio::fs::create_dir_all(&auth.root).await.unwrap();
    let corrupt = b"not an account vault";
    tokio::fs::write(auth.vault_path(), corrupt).await.unwrap();
    assert_eq!(
        auth.snapshot(&config, None).await.err(),
        Some("antigravity.vault_unreadable")
    );
    assert_eq!(
        auth.set_api_key(&config, "nonempty-key", None).await.err(),
        Some("antigravity.vault_unreadable")
    );
    assert_eq!(tokio::fs::read(auth.vault_path()).await.unwrap(), corrupt);
    assert!(!auth.root.join("accounts.key").exists());
}

#[tokio::test]
async fn native_and_unmanaged_nonempty_homes_cannot_be_claimed_for_isolated_credentials() {
    let (dir, auth, config) = test_home();
    let native = auth.native_dir.as_ref().unwrap();
    let unmanaged = dir.path().join("unmanaged");
    tokio::fs::create_dir(&unmanaged).await.unwrap();
    tokio::fs::write(unmanaged.join("existing"), b"keep")
        .await
        .unwrap();
    for home in [native.as_path(), unmanaged.as_path()] {
        let error = auth
            .set_api_key(&config, "first-key", home.to_str())
            .await
            .err()
            .unwrap();
        assert!(error.starts_with("antigravity.switch_unverified"));
    }
    assert!(!native.exists());
    assert_eq!(
        tokio::fs::read(unmanaged.join("existing")).await.unwrap(),
        b"keep"
    );
    assert!(!auth.vault_path().exists());
}
