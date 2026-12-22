//! Built-in skills shipped with OpenBitFun.
//!
//! These skills are embedded into the `openbitfun-core` binary and installed into a
//! managed `.system` directory under the user skills root on demand.

use crate::infrastructure::get_path_manager_arc;
use crate::util::errors::OpenBitFunResult;
use fs2::FileExt;
use include_dir::{include_dir, Dir};
use log::{debug, error, warn};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::fs;
use tokio::task;

static BUILTIN_SKILLS_DIR: Dir = include_dir!("$OPENBITFUN_EMBEDDED_SKILLS_DIR");
static BUILTIN_SKILL_DIR_NAMES: OnceLock<HashSet<String>> = OnceLock::new();
include!(concat!(env!("OUT_DIR"), "/embedded_builtin_skills.rs"));

const BUILTIN_SKILLS_MANIFEST_FILE_NAME: &str = ".manifest.json";
const BUILTIN_SKILLS_INSTALL_LOCK_FILE_NAME: &str = ".system.install.lock";
const BUILTIN_SKILLS_STAGING_PREFIX: &str = ".system.tmp";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BuiltinSkillsManifest {
    bundle_hash: String,
}

struct BuiltinSkillsInstallLock {
    file: std::fs::File,
}

impl Drop for BuiltinSkillsInstallLock {
    fn drop(&mut self) {
        if let Err(error) = self.file.unlock() {
            warn!("Failed to unlock built-in skills install lock: {}", error);
        }
    }
}

fn collect_builtin_skill_dir_names() -> HashSet<String> {
    BUILTIN_SKILLS_DIR
        .dirs()
        .filter_map(|dir| {
            let rel = dir.path();
            if rel.components().count() != 1 {
                return None;
            }

            rel.file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.to_string())
        })
        .collect()
}

pub fn builtin_skill_dir_names() -> &'static HashSet<String> {
    BUILTIN_SKILL_DIR_NAMES.get_or_init(collect_builtin_skill_dir_names)
}

pub fn builtin_skills_bundle_hash() -> &'static str {
    BUILTIN_SKILLS_BUNDLE_HASH
}

pub fn is_builtin_skill_dir_name(dir_name: &str) -> bool {
    builtin_skill_dir_names().contains(dir_name)
}

fn builtin_skills_manifest_path(root: &Path) -> PathBuf {
    root.join(BUILTIN_SKILLS_MANIFEST_FILE_NAME)
}

fn builtin_skills_install_lock_path(root: &Path) -> PathBuf {
    root.join(BUILTIN_SKILLS_INSTALL_LOCK_FILE_NAME)
}

fn builtin_skills_staging_root(parent: &Path) -> PathBuf {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    parent.join(format!(
        "{}.{}.{}",
        BUILTIN_SKILLS_STAGING_PREFIX,
        std::process::id(),
        timestamp
    ))
}

async fn read_installed_manifest(root: &Path) -> OpenBitFunResult<Option<BuiltinSkillsManifest>> {
    let path = builtin_skills_manifest_path(root);
    match fs::read_to_string(&path).await {
        Ok(content) => match serde_json::from_str::<BuiltinSkillsManifest>(&content) {
            Ok(manifest) => Ok(Some(manifest)),
            Err(error) => {
                warn!(
                    "Invalid built-in skills manifest at {}: {}",
                    path.display(),
                    error
                );
                Ok(None)
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

async fn write_installed_manifest(root: &Path) -> OpenBitFunResult<()> {
    let path = builtin_skills_manifest_path(root);
    let manifest = BuiltinSkillsManifest {
        bundle_hash: builtin_skills_bundle_hash().to_string(),
    };
    let content = serde_json::to_vec_pretty(&manifest)?;
    fs::write(path, content).await?;
    Ok(())
}

async fn acquire_install_lock(
    user_skills_root: &Path,
) -> OpenBitFunResult<BuiltinSkillsInstallLock> {
    let lock_path = builtin_skills_install_lock_path(user_skills_root);

    // Use an OS-backed advisory file lock so parallel test processes and app
    // instances serialize built-in skill installation across the shared
    // `.system` directory.
    let file = task::spawn_blocking(move || -> OpenBitFunResult<std::fs::File> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)?;
        file.lock_exclusive()?;
        Ok(file)
    })
    .await
    .map_err(|error| {
        crate::util::errors::OpenBitFunError::io(format!(
            "Failed to join built-in skills install lock task: {}",
            error
        ))
    })??;

    Ok(BuiltinSkillsInstallLock { file })
}

async fn install_builtin_skills_to_staging(
    staging_root: &Path,
) -> OpenBitFunResult<(usize, usize)> {
    let mut installed = 0usize;
    let mut updated = 0usize;

    for skill_dir in BUILTIN_SKILLS_DIR.dirs() {
        let rel = skill_dir.path();
        if rel.components().count() != 1 {
            continue;
        }

        let stats = sync_dir(skill_dir, staging_root).await?;
        installed += stats.installed;
        updated += stats.updated;
    }

    write_installed_manifest(staging_root).await?;
    Ok((installed, updated))
}

pub async fn ensure_builtin_skills_installed() -> OpenBitFunResult<()> {
    let pm = get_path_manager_arc();
    ensure_builtin_skills_installed_at(&pm.user_skills_dir()).await
}

pub async fn ensure_builtin_skills_installed_at(user_skills_root: &Path) -> OpenBitFunResult<()> {
    let dest_root = user_skills_root.join(".system");

    // Create the parent user skills directory before taking the shared install
    // lock so every contender points at the same stable path.
    if let Err(e) = fs::create_dir_all(&user_skills_root).await {
        error!(
            "Failed to create user skills directory: path={}, error={}",
            user_skills_root.display(),
            e
        );
        return Err(e.into());
    }

    let _install_lock = acquire_install_lock(&user_skills_root).await?;

    if let Some(manifest) = read_installed_manifest(&dest_root).await? {
        if manifest.bundle_hash == builtin_skills_bundle_hash() {
            return Ok(());
        }
    }

    let staging_root = builtin_skills_staging_root(user_skills_root);
    fs::create_dir(&staging_root).await?;
    // A packaged Windows parent can virtualize a newly created AppData child
    // onto another volume even when the logical parent already exists on C:.
    // Publish both paths through the created directory's physical parent.
    let staging_root = fs::canonicalize(&staging_root).await?;
    let publish_parent = staging_root.parent().ok_or_else(|| {
        crate::util::errors::OpenBitFunError::io("Built-in skills staging parent is unavailable")
    })?;
    let dest_root = publish_parent.join(".system");

    let publish_result = async {
        let (installed, updated) = install_builtin_skills_to_staging(&staging_root).await?;

        publish_staged_skills(&staging_root, &dest_root).await?;

        if installed > 0 || updated > 0 {
            debug!(
                "Built-in skills synchronized: installed={}, updated={}, dest_root={}",
                installed,
                updated,
                dest_root.display()
            );
        }

        Ok(())
    }
    .await;

    if let Err(error) = fs::remove_dir_all(&staging_root).await {
        if error.kind() != std::io::ErrorKind::NotFound {
            warn!(
                "Failed to remove built-in skills staging directory {}: {}",
                staging_root.display(),
                error
            );
        }
    }

    publish_result
}

async fn publish_staged_skills(staging_root: &Path, dest_root: &Path) -> OpenBitFunResult<()> {
    // Only replace the managed bundle, with a rollback copy on the same volume.
    let parent = staging_root.parent().ok_or_else(|| {
        crate::util::errors::OpenBitFunError::io("Built-in skills staging parent is unavailable")
    })?;
    if !staging_root.is_absolute() || dest_root != parent.join(".system") {
        return Err(crate::util::errors::OpenBitFunError::validation(
            "Built-in skills publication paths do not share the managed parent".to_string(),
        ));
    }
    if let Ok(metadata) = fs::symlink_metadata(dest_root).await {
        if metadata.file_type().is_symlink() {
            return Err(crate::util::errors::OpenBitFunError::validation(
                "The managed built-in skills directory must not be a symbolic link".to_string(),
            ));
        }
    }
    let name = staging_root.file_name().ok_or_else(|| {
        crate::util::errors::OpenBitFunError::io("Built-in skills staging name is unavailable")
    })?;
    let backup = parent.join(format!("{}.previous", name.to_string_lossy()));
    let previous = match fs::rename(dest_root, &backup).await {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(error.into()),
    };
    if let Err(error) = fs::rename(staging_root, dest_root).await {
        if previous {
            if let Err(restore_error) = fs::rename(&backup, dest_root).await {
                error!(
                    "Failed to restore built-in skills bundle: backup={}, destination={}, error={}",
                    backup.display(),
                    dest_root.display(),
                    restore_error
                );
            }
        }
        return Err(error.into());
    }
    if previous {
        if let Err(error) = fs::remove_dir_all(&backup).await {
            warn!(
                "Failed to remove previous built-in skills bundle: path={}, error={}",
                backup.display(),
                error
            );
        }
    }
    Ok(())
}

#[derive(Default)]
struct SyncStats {
    installed: usize,
    updated: usize,
}

async fn sync_dir(dir: &Dir<'_>, dest_root: &Path) -> OpenBitFunResult<SyncStats> {
    let mut files: Vec<&include_dir::File<'_>> = Vec::new();
    collect_files(dir, &mut files);

    let mut stats = SyncStats::default();
    for file in files.into_iter() {
        let dest_path = safe_join(dest_root, file.path())?;
        let desired = desired_file_content(file, &dest_path).await?;

        if let Ok(current) = fs::read(&dest_path).await {
            if current == desired {
                continue;
            }
        }

        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).await?;
        }
        let existed = dest_path.exists();
        fs::write(&dest_path, desired).await?;
        if existed {
            stats.updated += 1;
        } else {
            stats.installed += 1;
        }
    }

    Ok(stats)
}

fn collect_files<'a>(dir: &'a Dir<'a>, out: &mut Vec<&'a include_dir::File<'a>>) {
    for file in dir.files() {
        out.push(file);
    }

    for sub in dir.dirs() {
        collect_files(sub, out);
    }
}

fn safe_join(root: &Path, relative: &Path) -> OpenBitFunResult<PathBuf> {
    if relative.is_absolute() {
        return Err(crate::util::errors::OpenBitFunError::validation(format!(
            "Unexpected absolute path in built-in skills: {}",
            relative.display()
        )));
    }

    // Prevent `..` traversal even though include_dir should only contain clean relative paths.
    for c in relative.components() {
        if matches!(c, std::path::Component::ParentDir) {
            return Err(crate::util::errors::OpenBitFunError::validation(format!(
                "Unexpected parent dir component in built-in skills path: {}",
                relative.display()
            )));
        }
    }

    Ok(root.join(relative))
}

async fn desired_file_content(
    file: &include_dir::File<'_>,
    _dest_path: &Path,
) -> OpenBitFunResult<Vec<u8>> {
    Ok(file.contents().to_vec())
}

#[cfg(test)]
mod tests {
    use super::BUILTIN_SKILLS_DIR;
    use crate::service::skills::contracts::{SkillData, SkillLocation};

    #[tokio::test]
    async fn installation_reuses_a_complete_manifest_without_rewriting_the_bundle() {
        let root = tempfile::tempdir().unwrap();
        super::ensure_builtin_skills_installed_at(root.path())
            .await
            .unwrap();
        let installed = root.path().join(".system");
        let marker = installed.join("cache-reuse-marker");
        tokio::fs::write(&marker, b"retained").await.unwrap();
        super::ensure_builtin_skills_installed_at(root.path())
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(marker).await.unwrap(), b"retained");
        assert!(installed.join("commit-push-pr/SKILL.md").is_file());
        assert_eq!(
            super::read_installed_manifest(&installed)
                .await
                .unwrap()
                .unwrap()
                .bundle_hash,
            super::builtin_skills_bundle_hash()
        );
    }

    #[tokio::test]
    async fn publication_replaces_retired_files_and_preserves_the_old_bundle_on_failure() {
        let root = tempfile::tempdir().unwrap();
        let parent = tokio::fs::canonicalize(root.path()).await.unwrap();
        let dest = parent.join(".system");
        tokio::fs::create_dir(&dest).await.unwrap();
        tokio::fs::write(dest.join("old"), b"old bundle")
            .await
            .unwrap();
        let missing = parent.join(".system.tmp.missing");
        assert!(super::publish_staged_skills(&missing, &dest).await.is_err());
        assert_eq!(
            tokio::fs::read(dest.join("old")).await.unwrap(),
            b"old bundle"
        );
        let staging = parent.join(".system.tmp.new");
        tokio::fs::create_dir(&staging).await.unwrap();
        tokio::fs::write(staging.join("new"), b"new bundle")
            .await
            .unwrap();
        super::publish_staged_skills(&staging, &dest).await.unwrap();
        assert_eq!(
            tokio::fs::read(dest.join("new")).await.unwrap(),
            b"new bundle"
        );
        assert!(!dest.join("old").exists());
        assert!(!parent.join(".system.tmp.new.previous").exists());
    }

    fn embedded_skill_text(path: &str) -> &'static str {
        BUILTIN_SKILLS_DIR
            .get_file(path)
            .unwrap_or_else(|| panic!("Missing embedded built-in skill file: {path}"))
            .contents_utf8()
            .unwrap_or_else(|| panic!("Built-in skill file is not UTF-8: {path}"))
    }

    #[test]
    fn embeds_expected_zero_baggage_builtin_skills() {
        let expected = [
            "commit-push-pr",
            "fingerprint-browser",
            "plan-work",
            "ppt-design",
            "spark-dev",
            "systematic-debugging",
            "test-and-review",
            "verify-before-completion",
            "writing-skills",
        ];
        let actual = super::builtin_skill_dir_names();
        assert_eq!(actual.len(), expected.len());
        for name in expected {
            assert!(actual.contains(name), "missing built-in skill {name}");
            let text = embedded_skill_text(&format!("{name}/SKILL.md"));
            let lower = text
                .to_ascii_lowercase()
                .replace(".openbitfun/generated-images", "");
            assert!(
                !lower.contains("openbitfun") && !lower.contains(concat!("bit", "fun-ai")),
                "built-in skill {name} must not contain upstream brand residue"
            );
            let parsed = SkillData::from_markdown(
                format!("/flint-system/{name}"),
                text,
                SkillLocation::User,
                true,
            )
            .unwrap_or_else(|err| panic!("built-in skill {name} should parse: {err}"));
            assert_eq!(parsed.name, name);
        }
    }

    #[test]
    fn retired_and_redistribution_restricted_skills_are_not_embedded() {
        for skill in [
            "docx",
            "pdf",
            "pptx",
            "xlsx",
            "agent-browser",
            "create-agent",
            "debug",
            "find-skills",
            "generate-image",
            "miniapp-dev",
            "multitask",
            "openbitfun-frontend-dev",
            "openbitfun-skin-designer",
            "plan",
            "visualize",
        ] {
            assert!(
                BUILTIN_SKILLS_DIR.get_dir(skill).is_none(),
                "retired or restricted skill {skill} must not be embedded"
            );
        }
    }
}
