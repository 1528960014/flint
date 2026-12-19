use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::flags::{generate_random_seed, host_default_platform, sanitize_disable_spoofing};
use super::types::{
    BrowserEngineKind, FingerprintProfile, FingerprintProfileUpsert, KernelManifest, KernelSource,
    DEFAULT_FINGERPRINT_BRAND, DEFAULT_FINGERPRINT_PROFILE_ID,
};

const ACTIVE_MANIFEST_FILE: &str = "active.json";
const PROFILES_FILE: &str = "profiles.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ProfilesDocument {
    #[serde(default = "default_doc_version")]
    version: u32,
    #[serde(default)]
    profiles: Vec<FingerprintProfile>,
}

fn default_doc_version() -> u32 {
    1
}

pub fn resolve_runtime_root(user_data_dir: &Path) -> PathBuf {
    user_data_dir.join("runtimes").join("fingerprint-chromium")
}

/// Per-engine runtime root: `<user_data_dir>/runtimes/<engine>/`.
///
/// Chromium keeps the legacy `runtimes/fingerprint-chromium` directory so
/// existing installs keep working; camoufox installs under
/// `runtimes/camoufox/<version>/` with its own `active.json`.
pub fn resolve_engine_runtime_root(
    user_data_dir: &Path,
    engine: BrowserEngineKind,
) -> PathBuf {
    match engine {
        BrowserEngineKind::Chromium => resolve_runtime_root(user_data_dir),
        BrowserEngineKind::Camoufox => user_data_dir.join("runtimes").join("camoufox"),
    }
}

pub fn resolve_profiles_root(user_data_dir: &Path) -> PathBuf {
    user_data_dir.join("fingerprint-browser")
}

pub fn sanitize_profile_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() && !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(['-', '_']).to_string();
    if trimmed.is_empty() {
        format!("profile-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
    } else {
        trimmed
    }
}

pub fn resolve_profile_user_data_dir(user_data_dir: &Path, profile_id: &str) -> PathBuf {
    let safe = sanitize_profile_id(profile_id);
    resolve_profiles_root(user_data_dir)
        .join("profiles")
        .join(safe)
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        // On Windows `rename` can fail if destination exists and is locked briefly; fallback replace.
        if path.exists() {
            let _ = std::fs::remove_file(path);
        }
        std::fs::rename(&tmp, path).map_err(|e| format!("{err}; retry failed: {e}"))?;
    }
    Ok(())
}

pub fn load_active_manifest(user_data_dir: &Path) -> Option<KernelManifest> {
    load_active_manifest_for_engine(user_data_dir, BrowserEngineKind::Chromium)
}

pub fn load_active_manifest_for_engine(
    user_data_dir: &Path,
    engine: BrowserEngineKind,
) -> Option<KernelManifest> {
    let path = resolve_engine_runtime_root(user_data_dir, engine).join(ACTIVE_MANIFEST_FILE);
    let raw = std::fs::read_to_string(path).ok()?;
    let manifest: KernelManifest = serde_json::from_str(&raw).ok()?;
    if Path::new(&manifest.executable_path).is_file() {
        Some(manifest)
    } else {
        None
    }
}

pub fn save_active_manifest(
    user_data_dir: &Path,
    manifest: &KernelManifest,
) -> Result<(), String> {
    save_active_manifest_for_engine(user_data_dir, BrowserEngineKind::Chromium, manifest)
}

pub fn save_active_manifest_for_engine(
    user_data_dir: &Path,
    engine: BrowserEngineKind,
    manifest: &KernelManifest,
) -> Result<(), String> {
    let path = resolve_engine_runtime_root(user_data_dir, engine).join(ACTIVE_MANIFEST_FILE);
    atomic_write_json(&path, manifest)
}

pub fn remove_active_manifest(user_data_dir: &Path) -> Result<(), String> {
    remove_active_manifest_for_engine(user_data_dir, BrowserEngineKind::Chromium)
}

pub fn remove_active_manifest_for_engine(
    user_data_dir: &Path,
    engine: BrowserEngineKind,
) -> Result<(), String> {
    let path = resolve_engine_runtime_root(user_data_dir, engine).join(ACTIVE_MANIFEST_FILE);
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Resolves the effective executable path with priority:
/// 1. Explicit `custom_executable_path` (LocalImport)
/// 2. Managed downloaded runtime (`active.json`)
/// 3. Pre-bundled package runtime (`resources/fingerprint-chromium/...`)
pub fn resolve_effective_executable_with_bundled(
    user_data_dir: &Path,
    custom_executable_path: Option<&str>,
    bundled_executable: Option<(PathBuf, Option<String>)>,
) -> Option<(PathBuf, KernelSource, Option<String>)> {
    if let Some(custom) = custom_executable_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let path = PathBuf::from(custom);
        if path.is_file() {
            return Some((path, KernelSource::LocalImport, Some("local".to_string())));
        }
    }

    if let Some(manifest) = load_active_manifest(user_data_dir) {
        return Some((
            PathBuf::from(&manifest.executable_path),
            manifest.source,
            Some(manifest.version),
        ));
    }

    if let Some((bundled_path, version)) = bundled_executable {
        if bundled_path.is_file() {
            return Some((
                bundled_path,
                KernelSource::Bundled,
                version.or_else(|| Some("bundled".to_string())),
            ));
        }
    }

    None
}

/// Resolves the effective executable path, preferring an explicit valid
/// `custom_executable_path` over the managed downloaded kernel.
pub fn resolve_effective_executable(
    user_data_dir: &Path,
    custom_executable_path: Option<&str>,
) -> Option<(PathBuf, KernelSource, Option<String>)> {
    resolve_effective_executable_with_bundled(user_data_dir, custom_executable_path, None)
}

#[derive(Debug, Clone)]
pub struct FingerprintProfileStore {
    user_data_dir: PathBuf,
}

impl FingerprintProfileStore {
    pub fn new(user_data_dir: PathBuf) -> Self {
        Self { user_data_dir }
    }

    fn profiles_file(&self) -> PathBuf {
        resolve_profiles_root(&self.user_data_dir).join(PROFILES_FILE)
    }

    fn load_doc(&self) -> ProfilesDocument {
        let path = self.profiles_file();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return ProfilesDocument::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    fn save_doc(&self, doc: &ProfilesDocument) -> Result<(), String> {
        atomic_write_json(&self.profiles_file(), doc)
    }

    fn make_default_profile() -> FingerprintProfile {
        let now = chrono::Utc::now().to_rfc3339();
        FingerprintProfile {
            id: DEFAULT_FINGERPRINT_PROFILE_ID.to_string(),
            name: "Agent 默认环境".to_string(),
            description: "Slipwing 与智能体默认使用的独立指纹环境".to_string(),
            seed: generate_random_seed(),
            platform: Some(host_default_platform().to_string()),
            platform_version: None,
            brand: DEFAULT_FINGERPRINT_BRAND.to_string(),
            brand_version: None,
            hardware_concurrency: None,
            timezone: None,
            lang: None,
            accept_lang: None,
            proxy_server: None,
            disable_spoofing: Vec::new(),
            created_at: now.clone(),
            updated_at: now,
        }
    }

    /// Ensures the built-in default profile exists and returns all profiles.
    pub fn ensure_default_and_list(&self) -> Result<Vec<FingerprintProfile>, String> {
        let mut doc = self.load_doc();
        if !doc
            .profiles
            .iter()
            .any(|p| p.id == DEFAULT_FINGERPRINT_PROFILE_ID)
        {
            doc.profiles.insert(0, Self::make_default_profile());
            self.save_doc(&doc)?;
        }
        Ok(doc.profiles)
    }

    pub fn get_profile(&self, profile_id: &str) -> Result<Option<FingerprintProfile>, String> {
        let profiles = self.ensure_default_and_list()?;
        Ok(profiles.into_iter().find(|p| p.id == profile_id))
    }

    pub fn resolve_default_profile(&self, preferred_id: &str) -> Result<FingerprintProfile, String> {
        let profiles = self.ensure_default_and_list()?;
        if let Some(found) = profiles.iter().find(|p| p.id == preferred_id) {
            return Ok(found.clone());
        }
        if let Some(builtin) = profiles
            .iter()
            .find(|p| p.id == DEFAULT_FINGERPRINT_PROFILE_ID)
        {
            return Ok(builtin.clone());
        }
        profiles
            .into_iter()
            .next()
            .ok_or_else(|| "No fingerprint profile available".to_string())
    }

    pub fn upsert_profile(
        &self,
        input: FingerprintProfileUpsert,
    ) -> Result<FingerprintProfile, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("Profile name cannot be empty".to_string());
        }

        let mut doc = self.load_doc();
        if !doc
            .profiles
            .iter()
            .any(|p| p.id == DEFAULT_FINGERPRINT_PROFILE_ID)
        {
            doc.profiles.insert(0, Self::make_default_profile());
        }

        let now = chrono::Utc::now().to_rfc3339();
        let target_id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(sanitize_profile_id)
            .unwrap_or_else(|| {
                format!(
                    "profile-{}",
                    &uuid::Uuid::new_v4().simple().to_string()[..8]
                )
            });

        let clean_opt = |field: &str, opt: Option<String>| -> Result<Option<String>, String> {
            match opt {
                None => Ok(None),
                Some(raw) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        return Ok(None);
                    }
                    if trimmed
                        .chars()
                        .any(|c| c.is_control() || matches!(c, '\r' | '\n'))
                    {
                        return Err(format!(
                            "Fingerprint profile field '{field}' must not contain control characters or newlines"
                        ));
                    }
                    Ok(Some(trimmed.to_string()))
                }
            }
        };

        let has_platform = input.platform.is_some();
        let has_platform_version = input.platform_version.is_some();
        let has_brand_version = input.brand_version.is_some();
        let has_timezone = input.timezone.is_some();
        let has_lang = input.lang.is_some();
        let has_accept_lang = input.accept_lang.is_some();
        let has_proxy_server = input.proxy_server.is_some();

        let platform_opt = clean_opt("platform", input.platform)?;
        let platform_version_opt = clean_opt("platform_version", input.platform_version)?;
        let brand_opt = clean_opt("brand", input.brand)?;
        let brand_version_opt = clean_opt("brand_version", input.brand_version)?;
        let timezone_opt = clean_opt("timezone", input.timezone)?;
        let lang_opt = clean_opt("lang", input.lang)?;
        let accept_lang_opt = clean_opt("accept_lang", input.accept_lang)?;
        let proxy_server_opt = clean_opt("proxy_server", input.proxy_server)?;

        let existing_idx = doc.profiles.iter().position(|p| p.id == target_id);
        let profile = if let Some(idx) = existing_idx {
            let prev = doc.profiles[idx].clone();
            let updated = FingerprintProfile {
                id: prev.id,
                name,
                description: input
                    .description
                    .map(|s| s.trim().to_string())
                    .unwrap_or(prev.description),
                seed: input
                    .seed
                    .map(|s| if s == 0 { generate_random_seed() } else { s & 0x7FFF_FFFF })
                    .unwrap_or(prev.seed),
                platform: if has_platform {
                    platform_opt
                } else {
                    prev.platform
                },
                platform_version: if has_platform_version {
                    platform_version_opt
                } else {
                    prev.platform_version
                },
                brand: brand_opt.unwrap_or(prev.brand),
                brand_version: if has_brand_version {
                    brand_version_opt
                } else {
                    prev.brand_version
                },
                hardware_concurrency: input.hardware_concurrency.or(prev.hardware_concurrency),
                timezone: if has_timezone {
                    timezone_opt
                } else {
                    prev.timezone
                },
                lang: if has_lang {
                    lang_opt
                } else {
                    prev.lang
                },
                accept_lang: if has_accept_lang {
                    accept_lang_opt
                } else {
                    prev.accept_lang
                },
                proxy_server: if has_proxy_server {
                    proxy_server_opt
                } else {
                    prev.proxy_server
                },
                disable_spoofing: input
                    .disable_spoofing
                    .map(|items| sanitize_disable_spoofing(&items))
                    .unwrap_or(prev.disable_spoofing),
                created_at: prev.created_at,
                updated_at: now,
            };
            doc.profiles[idx] = updated.clone();
            updated
        } else {
            let created = FingerprintProfile {
                id: target_id,
                name,
                description: input
                    .description
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default(),
                seed: input
                    .seed
                    .map(|s| if s == 0 { generate_random_seed() } else { s & 0x7FFF_FFFF })
                    .unwrap_or_else(generate_random_seed),
                platform: platform_opt.or_else(|| Some(host_default_platform().to_string())),
                platform_version: platform_version_opt,
                brand: brand_opt.unwrap_or_else(|| DEFAULT_FINGERPRINT_BRAND.to_string()),
                brand_version: brand_version_opt,
                hardware_concurrency: input.hardware_concurrency,
                timezone: timezone_opt,
                lang: lang_opt,
                accept_lang: accept_lang_opt,
                proxy_server: proxy_server_opt,
                disable_spoofing: input
                    .disable_spoofing
                    .map(|items| sanitize_disable_spoofing(&items))
                    .unwrap_or_default(),
                created_at: now.clone(),
                updated_at: now,
            };
            doc.profiles.push(created.clone());
            created
        };

        self.save_doc(&doc)?;
        Ok(profile)
    }

    pub fn delete_profile(&self, profile_id: &str, remove_data_dir: bool) -> Result<(), String> {
        if profile_id == DEFAULT_FINGERPRINT_PROFILE_ID {
            return Err("Cannot delete the built-in default profile".to_string());
        }
        let mut doc = self.load_doc();
        let before = doc.profiles.len();
        doc.profiles.retain(|p| p.id != profile_id);
        if doc.profiles.len() == before {
            return Err(format!("Fingerprint profile not found: {profile_id}"));
        }
        self.save_doc(&doc)?;
        if remove_data_dir {
            let dir = resolve_profile_user_data_dir(&self.user_data_dir, profile_id);
            if dir.exists() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
        Ok(())
    }

    pub fn user_data_dir_for(&self, profile_id: &str) -> PathBuf {
        resolve_profile_user_data_dir(&self.user_data_dir, profile_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "flint-fp-browser-test-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn profile_store_creates_default_and_handles_crud() {
        let tmp = TempDir::new();
        let store = FingerprintProfileStore::new(tmp.0.clone());

        let initial = store.ensure_default_and_list().unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].id, DEFAULT_FINGERPRINT_PROFILE_ID);
        assert!(initial[0].seed > 0);

        let created = store
            .upsert_profile(FingerprintProfileUpsert {
                id: Some("Account Alpha".to_string()),
                name: "账号 A".to_string(),
                seed: Some(777_888),
                brand: Some("Edge".to_string()),
                timezone: Some("America/New_York".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(created.id, "account-alpha");
        assert_eq!(created.seed, 777_888);
        assert_eq!(created.brand, "Edge");

        let list = store.ensure_default_and_list().unwrap();
        assert_eq!(list.len(), 2);

        // Built-in default is protected
        assert!(store
            .delete_profile(DEFAULT_FINGERPRINT_PROFILE_ID, false)
            .is_err());

        store.delete_profile(&created.id, true).unwrap();
        assert_eq!(store.ensure_default_and_list().unwrap().len(), 1);
    }

    #[test]
    fn engine_runtime_roots_and_manifests_stay_isolated() {
        let tmp = TempDir::new();

        assert_eq!(
            resolve_engine_runtime_root(&tmp.0, BrowserEngineKind::Chromium),
            tmp.0.join("runtimes").join("fingerprint-chromium")
        );
        assert_eq!(
            resolve_engine_runtime_root(&tmp.0, BrowserEngineKind::Camoufox),
            tmp.0.join("runtimes").join("camoufox")
        );

        let camoufox_manifest = KernelManifest {
            version: "1350.5.1".to_string(),
            tag: "v1350.5.1".to_string(),
            executable_path: tmp
                .0
                .join("runtimes")
                .join("camoufox")
                .join("1350.5.1")
                .join("camoufox.exe")
                .to_string_lossy()
                .to_string(),
            install_dir: tmp
                .0
                .join("runtimes")
                .join("camoufox")
                .join("1350.5.1")
                .to_string_lossy()
                .to_string(),
            source: KernelSource::ManagedRelease,
            source_url: Some("https://github.com/daijro/camoufox/releases/download/v1350.5.1/camoufox-1350.5.1-win64.zip".to_string()),
            sha256: None,
            installed_at: "2026-12-18T00:00:00Z".to_string(),
        };
        std::fs::create_dir_all(std::path::Path::new(&camoufox_manifest.executable_path).parent().unwrap()).unwrap();
        std::fs::write(&camoufox_manifest.executable_path, b"fake-camoufox").unwrap();

        save_active_manifest_for_engine(&tmp.0, BrowserEngineKind::Camoufox, &camoufox_manifest)
            .unwrap();
        assert!(tmp.0.join("runtimes").join("camoufox").join("active.json").is_file());

        let loaded = load_active_manifest_for_engine(&tmp.0, BrowserEngineKind::Camoufox).unwrap();
        assert_eq!(loaded, camoufox_manifest);

        // Chromium root stays untouched (no active.json yet).
        assert!(load_active_manifest_for_engine(&tmp.0, BrowserEngineKind::Chromium).is_none());

        remove_active_manifest_for_engine(&tmp.0, BrowserEngineKind::Camoufox).unwrap();
        assert!(load_active_manifest_for_engine(&tmp.0, BrowserEngineKind::Camoufox).is_none());
    }

    #[test]
    fn effective_executable_prefers_custom_over_managed_manifest() {
        let tmp = TempDir::new();
        let managed = tmp.0.join("managed-chrome.exe");
        let custom = tmp.0.join("custom-chrome.exe");
        std::fs::write(&managed, b"exe").unwrap();
        std::fs::write(&custom, b"exe").unwrap();

        save_active_manifest(
            &tmp.0,
            &KernelManifest {
                version: "150.0.7871.186".to_string(),
                tag: "150.0.7871.186".to_string(),
                executable_path: managed.to_string_lossy().to_string(),
                install_dir: tmp.0.to_string_lossy().to_string(),
                source: KernelSource::ManagedRelease,
                source_url: None,
                sha256: None,
                installed_at: "2026-12-07T00:00:00Z".to_string(),
            },
        )
        .unwrap();

        let (exe1, src1, ver1) = resolve_effective_executable(&tmp.0, None).unwrap();
        assert_eq!(exe1, managed);
        assert_eq!(src1, KernelSource::ManagedRelease);
        assert_eq!(ver1.as_deref(), Some("150.0.7871.186"));

        let (exe2, src2, _) =
            resolve_effective_executable(&tmp.0, Some(custom.to_str().unwrap())).unwrap();
        assert_eq!(exe2, custom);
        assert_eq!(src2, KernelSource::LocalImport);
    }

    #[test]
    fn security_upsert_profile_rejects_control_chars_and_newlines() {
        let tmp = TempDir::new();
        let store = FingerprintProfileStore::new(tmp.0.clone());

        for mut bad in [
            FingerprintProfileUpsert {
                name: "Bad Lang".to_string(),
                lang: Some("zh-CN\n--gpu-launcher=calc.exe".to_string()),
                ..Default::default()
            },
            FingerprintProfileUpsert {
                name: "Bad Proxy".to_string(),
                proxy_server: Some("http://127.0.0.1:7890\r\n--no-sandbox".to_string()),
                ..Default::default()
            },
            FingerprintProfileUpsert {
                name: "Bad Timezone".to_string(),
                timezone: Some("Asia/Shanghai\0evil".to_string()),
                ..Default::default()
            },
            FingerprintProfileUpsert {
                name: "Bad Brand".to_string(),
                brand: Some("Chrome\n--disable-web-security".to_string()),
                ..Default::default()
            },
        ] {
            let err = store
                .upsert_profile(std::mem::take(&mut bad))
                .expect_err("control characters must be rejected");
            assert!(
                err.contains("control characters or newlines"),
                "unexpected error: {err}"
            );
        }

        // Valid profile with whitespace padding succeeds and trims cleanly.
        let ok = store
            .upsert_profile(FingerprintProfileUpsert {
                name: "Clean".to_string(),
                lang: Some("  zh-CN  ".to_string()),
                accept_lang: Some("zh-CN,zh,en-US".to_string()),
                proxy_server: Some("http://127.0.0.1:7890".to_string()),
                ..Default::default()
            })
            .expect("valid profile should save");
        assert_eq!(ok.lang.as_deref(), Some("zh-CN"));
    }
}
