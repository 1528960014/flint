//! `.spark` bundle export and import.
//!
//! A `.spark` file is a ZIP archive containing `manifest.json` plus source
//! files at archive-relative paths. Export always strips user data, secrets,
//! caches, `.git`, and dependency directories before validating size limits.
//! Import is inspect-then-install: the caller shows [`SparkImportReview`] and
//! passes the approved permission set; install rechecks the archive digest and
//! writes only reviewed paths.
//!
//! Rejections are explicit: traversal, absolute paths, Windows drive paths,
//! symlinks, duplicate case-insensitive names, reserved device names, user-data
//! entries, oversized entries, invalid manifests, and missing permissions.

use super::types::{
    is_safe_spark_relative_path, is_user_data_path, validate_metadata_key, validate_spark_id,
    validate_spark_name, validate_spark_version, SparkManifest, SparkMetadataValue,
    SparkPermission, MAX_SPARK_DESCRIPTION_CHARS, MAX_SPARK_FILES, MAX_SPARK_FILE_BYTES,
    MAX_SPARK_ICON_BYTES, MAX_SPARK_TOTAL_BYTES, SPARK_BUNDLE_FORMAT_VERSION, SPARK_BUNDLE_KIND,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use zip::read::ZipArchive;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const MANIFEST_NAME: &str = "manifest.json";
const MAX_METADATA_KEYS: usize = 32;
const MAX_METADATA_STRING_BYTES: usize = 2048;

#[derive(Debug, Clone)]
pub struct SparkBundleLimits {
    pub max_files: usize,
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
    pub max_manifest_bytes: u64,
    pub max_icon_bytes: u64,
    pub max_archive_bytes: u64,
}

impl Default for SparkBundleLimits {
    fn default() -> Self {
        Self {
            max_files: MAX_SPARK_FILES,
            max_file_bytes: MAX_SPARK_FILE_BYTES,
            max_total_bytes: MAX_SPARK_TOTAL_BYTES,
            max_manifest_bytes: 1024 * 1024,
            max_icon_bytes: MAX_SPARK_ICON_BYTES,
            max_archive_bytes: 16 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SparkBundleIssueCode {
    Json,
    Shape,
    InvalidId,
    InvalidName,
    InvalidVersion,
    InvalidPath,
    DuplicatePath,
    UserData,
    MissingEntry,
    InvalidPermission,
    InvalidIcon,
    InvalidMetadata,
    SizeLimit,
    UnsupportedVersion,
    Archive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleIssue {
    pub code: SparkBundleIssueCode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub message: String,
}

impl SparkBundleIssue {
    fn new(code: SparkBundleIssueCode, path: Option<String>, message: impl Into<String>) -> Self {
        Self {
            code,
            path,
            message: message.into(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SparkBundleError {
    #[error("spark bundle io failed for {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },

    #[error("spark bundle zip failed: {0}")]
    Zip(#[from] zip::result::ZipError),

    #[error("spark bundle json failed: {0}")]
    Json(#[from] serde_json::Error),

    #[error("spark bundle validation failed with {} issue(s)", .0.len())]
    Validation(Vec<SparkBundleIssue>),

    #[error("spark bundle permissions were not approved: {missing:?}")]
    PermissionNotApproved { missing: Vec<SparkPermission> },

    #[error("spark bundle archive digest changed (expected {expected}, got {actual})")]
    HashMismatch { expected: String, actual: String },

    #[error("spark bundle destination is not empty: {0}")]
    DestinationNotEmpty(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleExportRequest {
    pub spark_id: String,
    pub source_dir: PathBuf,
    pub archive_path: PathBuf,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Relative source path or `data:image/...;base64,...` URI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub entry: String,
    #[serde(default)]
    pub permissions: Vec<SparkPermission>,
    #[serde(default)]
    pub metadata: BTreeMap<String, SparkMetadataValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleExportResult {
    pub archive_path: String,
    pub archive_sha256: String,
    pub manifest: SparkManifest,
    pub file_count: usize,
    pub total_bytes: u64,
    pub stripped_paths: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkImportFile {
    pub path: String,
    pub bytes: u64,
    pub mode: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkPermissionReview {
    pub permission: SparkPermission,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkImportReview {
    pub archive_path: String,
    pub archive_sha256: String,
    pub manifest: SparkManifest,
    pub files: Vec<SparkImportFile>,
    pub total_bytes: u64,
    pub permissions: Vec<SparkPermissionReview>,
    pub warnings: Vec<String>,
    pub requires_permission_approval: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkImportResult {
    pub spark_id: String,
    pub install_path: String,
    pub archive_sha256: String,
    pub files: Vec<String>,
    pub permissions: Vec<SparkPermission>,
}

#[derive(Debug, Clone)]
pub struct SparkBundleExporter {
    limits: SparkBundleLimits,
}

impl Default for SparkBundleExporter {
    fn default() -> Self {
        Self::new(SparkBundleLimits::default())
    }
}

impl SparkBundleExporter {
    pub fn new(limits: SparkBundleLimits) -> Self {
        Self { limits }
    }

    pub fn export(
        &self,
        request: &SparkBundleExportRequest,
    ) -> Result<SparkBundleExportResult, SparkBundleError> {
        if !request.source_dir.is_dir() {
            return Err(SparkBundleError::Io {
                path: request.source_dir.display().to_string(),
                source: std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "spark source directory does not exist",
                ),
            });
        }
        let canonical_source =
            request
                .source_dir
                .canonicalize()
                .map_err(|source| SparkBundleError::Io {
                    path: request.source_dir.display().to_string(),
                    source,
                })?;
        let absolute_archive = if request.archive_path.is_absolute() {
            request.archive_path.clone()
        } else {
            std::env::current_dir()
                .map_err(|source| SparkBundleError::Io {
                    path: request.archive_path.display().to_string(),
                    source,
                })?
                .join(&request.archive_path)
        };
        if absolute_archive.starts_with(&canonical_source) {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidPath,
                Some(request.archive_path.display().to_string()),
                "the archive must be written outside the exported source directory",
            )]));
        }
        if let Some(parent) = absolute_archive.parent() {
            fs::create_dir_all(parent).map_err(|source| SparkBundleError::Io {
                path: parent.display().to_string(),
                source,
            })?;
            let canonical_parent =
                parent
                    .canonicalize()
                    .map_err(|source| SparkBundleError::Io {
                        path: parent.display().to_string(),
                        source,
                    })?;
            if canonical_parent.starts_with(&canonical_source) {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(request.archive_path.display().to_string()),
                    "the archive must be written outside the exported source directory",
                )]));
            }
        }
        let mut warnings = Vec::new();
        if fs::symlink_metadata(&request.archive_path)
            .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidPath,
                Some(request.archive_path.display().to_string()),
                "the archive path is a directory",
            )]));
        }
        let stripped_paths =
            collect_export_source(&request.source_dir, &self.limits, &mut warnings)?;
        let files = read_export_files(&request.source_dir, &self.limits, &mut warnings)?;
        let file_sizes: BTreeMap<String, u64> = files
            .iter()
            .map(|(path, bytes)| (path.clone(), bytes.len() as u64))
            .collect();
        let mut permissions = Vec::new();
        for permission in &request.permissions {
            if !permissions.contains(permission) {
                permissions.push(*permission);
            }
        }
        let manifest = SparkManifest {
            format_version: SPARK_BUNDLE_FORMAT_VERSION,
            kind: SPARK_BUNDLE_KIND.to_string(),
            id: request.spark_id.clone(),
            name: request.name.clone(),
            version: request.version.clone(),
            description: request.description.clone(),
            icon: request.icon.clone(),
            entry: request.entry.clone(),
            permissions,
            metadata: request.metadata.clone(),
            source_revision: request.source_revision.clone(),
        };
        validate_manifest(&manifest, &file_sizes, &self.limits, &mut warnings)?;
        let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
        if manifest_bytes.len() as u64 > self.limits.max_manifest_bytes {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::SizeLimit,
                Some(MANIFEST_NAME.to_string()),
                "manifest exceeds its size limit",
            )]));
        }

        if let Some(parent) = request.archive_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|source| SparkBundleError::Io {
                    path: parent.display().to_string(),
                    source,
                })?;
            }
        }
        let temp = request
            .archive_path
            .with_file_name(format!(".spark-export-{}.tmp", uuid::Uuid::new_v4()));
        let result: Result<SparkBundleExportResult, SparkBundleError> =
            (|| -> Result<SparkBundleExportResult, SparkBundleError> {
                let file = fs::File::create(&temp).map_err(|source| SparkBundleError::Io {
                    path: temp.display().to_string(),
                    source,
                })?;
                let mut archive = ZipWriter::new(file);
                let options = SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Deflated)
                    .unix_permissions(0o644);
                archive
                    .start_file(MANIFEST_NAME, options)
                    .map_err(SparkBundleError::Zip)?;
                archive
                    .write_all(&manifest_bytes)
                    .map_err(|source| SparkBundleError::Io {
                        path: temp.display().to_string(),
                        source,
                    })?;
                let mut total_bytes = 0u64;
                for (path, bytes) in &files {
                    archive
                        .start_file(path, options)
                        .map_err(SparkBundleError::Zip)?;
                    archive
                        .write_all(bytes)
                        .map_err(|source| SparkBundleError::Io {
                            path: temp.display().to_string(),
                            source,
                        })?;
                    total_bytes = total_bytes.saturating_add(bytes.len() as u64);
                }
                let file = archive.finish().map_err(SparkBundleError::Zip)?;
                drop(file);
                let archive_size = fs::metadata(&temp)
                    .map_err(|source| SparkBundleError::Io {
                        path: temp.display().to_string(),
                        source,
                    })?
                    .len();
                if archive_size > self.limits.max_archive_bytes {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::SizeLimit,
                        Some(request.archive_path.display().to_string()),
                        "archive exceeds its size limit",
                    )]));
                }
                let archive_sha256 = sha256_file(&temp)?;
                replace_file(&temp, &request.archive_path).map_err(|source| {
                    SparkBundleError::Io {
                        path: request.archive_path.display().to_string(),
                        source,
                    }
                })?;
                let mut paths = stripped_paths.clone();
                paths.sort();
                paths.dedup();
                let mut warning_values = warnings.clone();
                warning_values.sort();
                warning_values.dedup();
                Ok(SparkBundleExportResult {
                    archive_path: request.archive_path.to_string_lossy().to_string(),
                    archive_sha256,
                    manifest: manifest.clone(),
                    file_count: files.len(),
                    total_bytes,
                    stripped_paths: paths,
                    warnings: warning_values,
                })
            })();
        match result {
            Ok(result) => Ok(result),
            Err(error) => {
                let _ = fs::remove_file(&temp);
                Err(error)
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct SparkBundleImporter {
    limits: SparkBundleLimits,
}

impl Default for SparkBundleImporter {
    fn default() -> Self {
        Self::new(SparkBundleLimits::default())
    }
}

impl SparkBundleImporter {
    pub fn new(limits: SparkBundleLimits) -> Self {
        Self { limits }
    }

    pub fn inspect(&self, archive_path: &Path) -> Result<SparkImportReview, SparkBundleError> {
        let metadata = fs::metadata(archive_path).map_err(|source| SparkBundleError::Io {
            path: archive_path.display().to_string(),
            source,
        })?;
        if metadata.len() > self.limits.max_archive_bytes {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::SizeLimit,
                Some(archive_path.display().to_string()),
                "archive exceeds its size limit",
            )]));
        }
        let archive_sha256 = sha256_file(archive_path)?;
        let file = fs::File::open(archive_path).map_err(|source| SparkBundleError::Io {
            path: archive_path.display().to_string(),
            source,
        })?;
        let mut archive = ZipArchive::new(file)?;
        let maximum_entries = self.limits.max_files.saturating_mul(2).saturating_add(64);
        if archive.len() > maximum_entries {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::SizeLimit,
                Some(archive_path.display().to_string()),
                "archive contains too many entries",
            )]));
        }
        let mut issues = Vec::new();
        let mut warnings = Vec::new();
        let mut entries: Vec<SparkImportFile> = Vec::new();
        let mut seen: BTreeSet<String> = BTreeSet::new();
        seen.insert(MANIFEST_NAME.to_string());
        let mut manifest_found = false;
        let mut total_bytes = 0u64;

        for index in 0..archive.len() {
            let entry = archive.by_index(index)?;
            let raw_name = entry.name().to_string();
            let is_dir = entry.is_dir();
            let name = if is_dir {
                raw_name.trim_end_matches('/').to_string()
            } else {
                raw_name.clone()
            };
            if name.is_empty() {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    None,
                    "archive contains an empty entry name",
                ));
                continue;
            }
            if name == MANIFEST_NAME && !is_dir {
                if manifest_found {
                    issues.push(SparkBundleIssue::new(
                        SparkBundleIssueCode::DuplicatePath,
                        Some(name),
                        "archive contains more than one manifest",
                    ));
                }
                manifest_found = true;
                continue;
            }
            if name.eq_ignore_ascii_case(MANIFEST_NAME) {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::DuplicatePath,
                    Some(name),
                    "archive contains a source entry that collides with manifest.json",
                ));
                continue;
            }
            if is_safe_spark_relative_path(&name) && !is_windows_reserved_path(&name) {
                if !is_dir && is_user_data_path(&name) {
                    issues.push(SparkBundleIssue::new(
                        SparkBundleIssueCode::UserData,
                        Some(name),
                        "user data and secrets cannot be imported from a bundle",
                    ));
                    continue;
                }
            } else {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(name),
                    "archive entry path is not a safe relative path",
                ));
                continue;
            }
            if is_dir {
                continue;
            }
            if entry.is_symlink()
                || entry
                    .unix_mode()
                    .map(|mode| mode & 0o170000 == 0o120000)
                    .unwrap_or(false)
            {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(name),
                    "symlink entries are not allowed",
                ));
                continue;
            }
            let lower = name.to_lowercase();
            let conflicts = seen.iter().any(|existing| {
                lower == existing.as_str()
                    || lower.starts_with(&format!("{existing}/"))
                    || existing.starts_with(&format!("{lower}/"))
            });
            if conflicts {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::DuplicatePath,
                    Some(name),
                    "duplicate or conflicting archive path (case-insensitive)",
                ));
                continue;
            }
            seen.insert(lower);
            if entries.len() >= self.limits.max_files {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(name),
                    "archive contains too many files",
                ));
                continue;
            }
            if entry.size() > self.limits.max_file_bytes {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(name),
                    "archive entry exceeds the per-file limit",
                ));
                continue;
            }
            total_bytes = total_bytes.saturating_add(entry.size());
            if total_bytes > self.limits.max_total_bytes {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(name),
                    "archive exceeds the total size limit",
                ));
                continue;
            }
            entries.push(SparkImportFile {
                path: name,
                bytes: entry.size(),
                mode: entry.unix_mode().unwrap_or(0o100644),
            });
        }

        if !manifest_found {
            issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::MissingEntry,
                Some(MANIFEST_NAME.to_string()),
                "archive has no manifest.json",
            ));
        }
        if !issues.is_empty() {
            return Err(SparkBundleError::Validation(issues));
        }

        let mut manifest_value: serde_json::Value = {
            let mut manifest = archive.by_name(MANIFEST_NAME)?;
            if manifest.size() > self.limits.max_manifest_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(MANIFEST_NAME.to_string()),
                    "manifest exceeds its size limit",
                )]));
            }
            let mut bytes = Vec::new();
            manifest
                .by_ref()
                .take(self.limits.max_manifest_bytes + 1)
                .read_to_end(&mut bytes)
                .map_err(|source| SparkBundleError::Io {
                    path: archive_path.display().to_string(),
                    source,
                })?;
            if bytes.len() as u64 > self.limits.max_manifest_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(MANIFEST_NAME.to_string()),
                    "manifest exceeds its size limit",
                )]));
            }
            serde_json::from_slice(&bytes).map_err(|error| {
                SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::Json,
                    Some(MANIFEST_NAME.to_string()),
                    format!("manifest is not valid JSON: {error}"),
                )])
            })?
        };
        warn_legacy_permissions(&manifest_value, &mut warnings);
        let permission_issues = normalize_manifest_permissions(&mut manifest_value);
        if !permission_issues.is_empty() {
            return Err(SparkBundleError::Validation(permission_issues));
        }
        let mut manifest: SparkManifest =
            serde_json::from_value(manifest_value).map_err(|error| {
                SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::Shape,
                    Some(MANIFEST_NAME.to_string()),
                    format!("manifest shape is invalid: {error}"),
                )])
            })?;
        manifest.normalize_permissions();
        let file_sizes: BTreeMap<String, u64> = entries
            .iter()
            .map(|file| (file.path.clone(), file.bytes))
            .collect();
        validate_manifest(&manifest, &file_sizes, &self.limits, &mut warnings)?;
        let permissions: Vec<SparkPermissionReview> = manifest
            .permissions
            .iter()
            .map(|permission| SparkPermissionReview {
                permission: *permission,
                description: permission.description().to_string(),
            })
            .collect();
        warnings.sort();
        warnings.dedup();
        Ok(SparkImportReview {
            archive_path: archive_path.to_string_lossy().to_string(),
            archive_sha256,
            manifest,
            files: entries,
            total_bytes,
            requires_permission_approval: !permissions.is_empty(),
            permissions,
            warnings,
        })
    }

    /// Install a reviewed bundle. `approved` must contain every declared
    /// permission; partial approval is rejected rather than silently widening.
    pub fn import(
        &self,
        review: &SparkImportReview,
        destination: &Path,
        approved: &[SparkPermission],
    ) -> Result<SparkImportResult, SparkBundleError> {
        let missing: Vec<SparkPermission> = review
            .manifest
            .permissions
            .iter()
            .copied()
            .filter(|permission| !approved.contains(permission))
            .collect();
        if !missing.is_empty() {
            return Err(SparkBundleError::PermissionNotApproved { missing });
        }
        let reviewed_sizes: BTreeMap<String, u64> = review
            .files
            .iter()
            .map(|file| (file.path.clone(), file.bytes))
            .collect();
        let mut review_warnings = Vec::new();
        validate_manifest(
            &review.manifest,
            &reviewed_sizes,
            &self.limits,
            &mut review_warnings,
        )?;
        let archive_path = Path::new(&review.archive_path);
        let archive_metadata =
            fs::metadata(archive_path).map_err(|source| SparkBundleError::Io {
                path: review.archive_path.clone(),
                source,
            })?;
        if archive_metadata.len() > self.limits.max_archive_bytes {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::SizeLimit,
                Some(review.archive_path.clone()),
                "archive exceeds its size limit",
            )]));
        }
        let mut archive_file =
            fs::File::open(archive_path).map_err(|source| SparkBundleError::Io {
                path: review.archive_path.clone(),
                source,
            })?;
        let actual_hash = sha256_reader(&mut archive_file, archive_path)?;
        if actual_hash != review.archive_sha256 {
            return Err(SparkBundleError::HashMismatch {
                expected: review.archive_sha256.clone(),
                actual: actual_hash,
            });
        }
        match fs::symlink_metadata(destination) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(SparkBundleError::DestinationNotEmpty(
                        destination.display().to_string(),
                    ));
                }
                let mut entries =
                    fs::read_dir(destination).map_err(|source| SparkBundleError::Io {
                        path: destination.display().to_string(),
                        source,
                    })?;
                if entries.next().is_some() {
                    return Err(SparkBundleError::DestinationNotEmpty(
                        destination.display().to_string(),
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(SparkBundleError::Io {
                    path: destination.display().to_string(),
                    source,
                })
            }
        }

        let parent = match destination.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent,
            _ => Path::new("."),
        };
        fs::create_dir_all(parent).map_err(|source| SparkBundleError::Io {
            path: parent.display().to_string(),
            source,
        })?;
        let staging = parent.join(format!(".spark-import-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&staging).map_err(|source| SparkBundleError::Io {
            path: staging.display().to_string(),
            source,
        })?;
        let result: Result<SparkImportResult, SparkBundleError> = (|| {
            archive_file
                .seek(SeekFrom::Start(0))
                .map_err(|source| SparkBundleError::Io {
                    path: review.archive_path.clone(),
                    source,
                })?;
            let mut archive = ZipArchive::new(archive_file)?;
            let mut installed = Vec::new();
            if review.files.len() > self.limits.max_files {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    None,
                    "reviewed file count exceeds the limit",
                )]));
            }
            let mut seen: BTreeSet<String> = BTreeSet::new();
            seen.insert(MANIFEST_NAME.to_string());
            let mut total_bytes = 0u64;
            for reviewed in &review.files {
                if reviewed.path.eq_ignore_ascii_case(MANIFEST_NAME) {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::InvalidPath,
                        Some(reviewed.path.clone()),
                        "manifest is not a source entry",
                    )]));
                }
                if !is_safe_spark_relative_path(&reviewed.path)
                    || is_windows_reserved_path(&reviewed.path)
                {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::InvalidPath,
                        Some(reviewed.path.clone()),
                        "reviewed install path is unsafe",
                    )]));
                }
                let lower = reviewed.path.to_lowercase();
                let conflicts = seen.iter().any(|existing| {
                    lower == existing.as_str()
                        || lower.starts_with(&format!("{existing}/"))
                        || existing.starts_with(&format!("{lower}/"))
                });
                if conflicts {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::DuplicatePath,
                        Some(reviewed.path.clone()),
                        "reviewed install paths duplicate or conflict case-insensitively",
                    )]));
                }
                seen.insert(lower);
                if reviewed.mode & 0o170000 == 0o120000 {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::InvalidPath,
                        Some(reviewed.path.clone()),
                        "reviewed install mode is a symlink",
                    )]));
                }
                if is_user_data_path(&reviewed.path) {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::UserData,
                        Some(reviewed.path.clone()),
                        "user data and secrets cannot be installed from a bundle",
                    )]));
                }
                if reviewed.bytes > self.limits.max_file_bytes {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::SizeLimit,
                        Some(reviewed.path.clone()),
                        "reviewed file exceeds the per-file limit",
                    )]));
                }
                total_bytes = total_bytes.saturating_add(reviewed.bytes);
                if total_bytes > self.limits.max_total_bytes {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::SizeLimit,
                        Some(reviewed.path.clone()),
                        "reviewed files exceed the total size limit",
                    )]));
                }
                let mut entry = archive.by_name(&reviewed.path)?;
                if entry.is_dir()
                    || entry.is_symlink()
                    || entry
                        .unix_mode()
                        .map(|mode| mode & 0o170000 == 0o120000)
                        .unwrap_or(false)
                {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::InvalidPath,
                        Some(reviewed.path.clone()),
                        "archive entry is not a regular file",
                    )]));
                }
                if entry.size() != reviewed.bytes || entry.size() > self.limits.max_file_bytes {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::SizeLimit,
                        Some(reviewed.path.clone()),
                        "archive entry size changed after review",
                    )]));
                }
                let mut bytes = Vec::with_capacity(entry.size() as usize);
                entry
                    .by_ref()
                    .take(self.limits.max_file_bytes + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|source| SparkBundleError::Io {
                        path: review.archive_path.clone(),
                        source,
                    })?;
                if bytes.len() as u64 != reviewed.bytes {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::SizeLimit,
                        Some(reviewed.path.clone()),
                        "archive entry size changed after review",
                    )]));
                }
                write_install_file(&staging, &reviewed.path, &bytes, reviewed.mode)?;
                installed.push(reviewed.path.clone());
            }
            let manifest_bytes = serde_json::to_vec_pretty(&review.manifest)?;
            if manifest_bytes.len() as u64 > self.limits.max_manifest_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(MANIFEST_NAME.to_string()),
                    "regenerated manifest exceeds its size limit",
                )]));
            }
            write_install_file(&staging, MANIFEST_NAME, &manifest_bytes, 0o100644)?;
            match fs::symlink_metadata(destination) {
                Ok(metadata) => {
                    if metadata.file_type().is_symlink() || !metadata.is_dir() {
                        return Err(SparkBundleError::DestinationNotEmpty(
                            destination.display().to_string(),
                        ));
                    }
                    let mut entries =
                        fs::read_dir(destination).map_err(|source| SparkBundleError::Io {
                            path: destination.display().to_string(),
                            source,
                        })?;
                    if entries.next().is_some() {
                        return Err(SparkBundleError::DestinationNotEmpty(
                            destination.display().to_string(),
                        ));
                    }
                    fs::remove_dir(destination).map_err(|source| SparkBundleError::Io {
                        path: destination.display().to_string(),
                        source,
                    })?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(source) => {
                    return Err(SparkBundleError::Io {
                        path: destination.display().to_string(),
                        source,
                    })
                }
            }
            fs::rename(&staging, destination).map_err(|source| SparkBundleError::Io {
                path: destination.display().to_string(),
                source,
            })?;
            Ok(SparkImportResult {
                spark_id: review.manifest.id.clone(),
                install_path: destination.to_string_lossy().to_string(),
                archive_sha256: actual_hash.clone(),
                files: installed,
                permissions: review.manifest.permissions.clone(),
            })
        })();
        match result {
            Ok(result) => Ok(result),
            Err(error) => {
                let _ = fs::remove_dir_all(&staging);
                Err(error)
            }
        }
    }
}

fn collect_export_source(
    root: &Path,
    limits: &SparkBundleLimits,
    warnings: &mut Vec<String>,
) -> Result<Vec<String>, SparkBundleError> {
    let mut stripped = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(source) => {
                return Err(SparkBundleError::Io {
                    path: directory.display().to_string(),
                    source,
                })
            }
        };
        let mut entries = entries
            .collect::<Result<Vec<_>, std::io::Error>>()
            .map_err(|source| SparkBundleError::Io {
                path: directory.display().to_string(),
                source,
            })?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let relative_path = match path.strip_prefix(root) {
                Ok(relative) => relative,
                Err(_) => continue,
            };
            let Some(relative) = relative_path.to_str() else {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(relative_path.to_string_lossy().replace('\\', "/")),
                    "source path is not valid UTF-8",
                )]));
            };
            let relative = relative.replace('\\', "/");
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(source) => {
                    return Err(SparkBundleError::Io {
                        path: path.display().to_string(),
                        source,
                    })
                }
            };
            if metadata.file_type().is_symlink() {
                warnings.push(format!("skipped symlink: {relative}"));
                continue;
            }
            if metadata.is_dir() {
                if is_user_data_path(&relative) {
                    stripped.push(relative);
                } else {
                    stack.push(path);
                }
                continue;
            }
            if is_user_data_path(&relative) || relative.eq_ignore_ascii_case(MANIFEST_NAME) {
                stripped.push(relative);
                continue;
            }
            if !is_safe_spark_relative_path(&relative) || is_windows_reserved_path(&relative) {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(relative),
                    "source path cannot be represented in a portable bundle",
                )]));
            }
            if metadata.len() > limits.max_file_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(relative),
                    "source file exceeds the per-file limit",
                )]));
            }
        }
    }
    Ok(stripped)
}

fn read_export_files(
    root: &Path,
    limits: &SparkBundleLimits,
    warnings: &mut Vec<String>,
) -> Result<BTreeMap<String, Vec<u8>>, SparkBundleError> {
    let mut files = BTreeMap::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        let mut entries = fs::read_dir(&directory)
            .map_err(|source| SparkBundleError::Io {
                path: directory.display().to_string(),
                source,
            })?
            .collect::<Result<Vec<_>, std::io::Error>>()
            .map_err(|source| SparkBundleError::Io {
                path: directory.display().to_string(),
                source,
            })?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let relative_path = match path.strip_prefix(root) {
                Ok(relative) => relative,
                Err(_) => continue,
            };
            let Some(relative) = relative_path.to_str() else {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(relative_path.to_string_lossy().replace('\\', "/")),
                    "source path is not valid UTF-8",
                )]));
            };
            let relative = relative.replace('\\', "/");
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(source) => {
                    return Err(SparkBundleError::Io {
                        path: path.display().to_string(),
                        source,
                    })
                }
            };
            if metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                if !is_user_data_path(&relative) {
                    stack.push(path);
                }
                continue;
            }
            if is_user_data_path(&relative) || relative.eq_ignore_ascii_case(MANIFEST_NAME) {
                continue;
            }
            if !is_safe_spark_relative_path(&relative) || is_windows_reserved_path(&relative) {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidPath,
                    Some(relative),
                    "source path cannot be represented in a portable bundle",
                )]));
            }
            let lower = relative.to_lowercase();
            let conflicts = seen.iter().any(|existing| {
                lower == existing.as_str()
                    || lower.starts_with(&format!("{existing}/"))
                    || existing.starts_with(&format!("{lower}/"))
            });
            if conflicts {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::DuplicatePath,
                    Some(relative),
                    "source contains duplicate or conflicting case-insensitive paths",
                )]));
            }
            seen.insert(lower);
            if files.len() >= limits.max_files {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(relative),
                    "source contains too many files",
                )]));
            }
            if metadata.len() > limits.max_file_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(relative),
                    "source file exceeds the per-file limit",
                )]));
            }
            let bytes = fs::read(&path).map_err(|source| SparkBundleError::Io {
                path: path.display().to_string(),
                source,
            })?;
            let actual_bytes = bytes.len() as u64;
            if actual_bytes > limits.max_file_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(relative),
                    "source file exceeds the per-file limit",
                )]));
            }
            if total.saturating_add(actual_bytes) > limits.max_total_bytes {
                return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                    SparkBundleIssueCode::SizeLimit,
                    Some(relative),
                    "source exceeds the total size limit",
                )]));
            }
            total = total.saturating_add(actual_bytes);
            if actual_bytes != metadata.len() {
                warnings.push(format!("file changed while reading: {relative}"));
            }
            files.insert(relative, bytes);
        }
    }
    Ok(files)
}

fn validate_manifest(
    manifest: &SparkManifest,
    files: &BTreeMap<String, u64>,
    limits: &SparkBundleLimits,
    warnings: &mut Vec<String>,
) -> Result<(), SparkBundleError> {
    let mut issues = Vec::new();
    if manifest.format_version != SPARK_BUNDLE_FORMAT_VERSION {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::UnsupportedVersion,
            None,
            format!(
                "unsupported bundle format version {}",
                manifest.format_version
            ),
        ));
    }
    if manifest.kind != SPARK_BUNDLE_KIND {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::Shape,
            None,
            format!("bundle kind must be {SPARK_BUNDLE_KIND}"),
        ));
    }
    if !validate_spark_id(&manifest.id) {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidId,
            None,
            "spark id must match ^[a-z0-9][a-z0-9._-]{0,63}$, without a trailing dot or a reserved Windows name",
        ));
    }
    if !validate_spark_name(&manifest.name) {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidName,
            None,
            "spark name is empty, too long, or contains control characters",
        ));
    }
    if !validate_spark_version(&manifest.version) {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidVersion,
            None,
            "spark version must be semver-like (major.minor.patch)",
        ));
    }
    if manifest.description.as_ref().map_or(false, |value| {
        value.chars().count() > MAX_SPARK_DESCRIPTION_CHARS
    }) {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::Shape,
            None,
            "spark description is too long",
        ));
    }
    if !is_safe_spark_relative_path(&manifest.entry) || is_windows_reserved_path(&manifest.entry) {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidPath,
            Some(manifest.entry.clone()),
            "entry must be a safe relative path",
        ));
    } else if !files.contains_key(&manifest.entry) {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::MissingEntry,
            Some(manifest.entry.clone()),
            "entry file is missing from the bundle",
        ));
    }
    if let Some(icon) = &manifest.icon {
        if icon.starts_with("data:") {
            if !icon.starts_with("data:image/") || icon.len() as u64 > limits.max_icon_bytes {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidIcon,
                    None,
                    "icon data URI must be an image below the icon size limit",
                ));
            }
        } else if !is_safe_spark_relative_path(icon)
            || is_windows_reserved_path(icon)
            || !files.contains_key(icon)
        {
            issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidIcon,
                Some(icon.clone()),
                "icon file must exist in the bundle",
            ));
        } else if !is_image_extension(icon) {
            issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidIcon,
                Some(icon.clone()),
                "icon must use a supported image extension",
            ));
        } else if files.get(icon).copied().unwrap_or(0) > limits.max_icon_bytes {
            issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::SizeLimit,
                Some(icon.clone()),
                "icon exceeds its size limit",
            ));
        }
    }
    if manifest.permissions.len() > 7 {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidPermission,
            None,
            "manifest declares an unsupported permission count",
        ));
    }
    if manifest.metadata.len() > MAX_METADATA_KEYS {
        issues.push(SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidMetadata,
            None,
            "manifest has too many metadata keys",
        ));
    }
    for (key, value) in &manifest.metadata {
        if !validate_metadata_key(key) {
            issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidMetadata,
                Some(key.clone()),
                "metadata key is invalid",
            ));
        }
        if let SparkMetadataValue::String(value) = value {
            if value.len() > MAX_METADATA_STRING_BYTES {
                issues.push(SparkBundleIssue::new(
                    SparkBundleIssueCode::InvalidMetadata,
                    Some(key.clone()),
                    "metadata string is too long",
                ));
            }
        }
    }
    if manifest
        .source_revision
        .as_ref()
        .map_or(false, |revision| revision.len() > 128)
    {
        warnings.push("sourceRevision is longer than 128 characters".to_string());
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(SparkBundleError::Validation(issues))
    }
}

fn normalize_manifest_permissions(value: &mut serde_json::Value) -> Vec<SparkBundleIssue> {
    let mut issues = Vec::new();
    let Some(values) = value
        .get_mut("permissions")
        .and_then(serde_json::Value::as_array_mut)
    else {
        return issues;
    };
    for (index, value) in values.iter_mut().enumerate() {
        let Some(text) = value.as_str() else {
            issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidPermission,
                None,
                format!("manifest permission at index {index} is not a string"),
            ));
            continue;
        };
        let text = text.to_string();
        match SparkPermission::parse(&text) {
            Some(permission) => {
                *value = serde_json::Value::String(permission.as_str().to_string());
            }
            None => issues.push(SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidPermission,
                Some(text.clone()),
                format!("unknown spark permission: {text}"),
            )),
        }
    }
    issues
}

fn warn_legacy_permissions(value: &serde_json::Value, warnings: &mut Vec<String>) {
    let Some(values) = value.get("permissions").and_then(|value| value.as_array()) else {
        return;
    };
    for value in values {
        let Some(raw) = value.as_str() else {
            continue;
        };
        if let Some(permission) = SparkPermission::parse(raw) {
            if permission.as_str() != raw {
                warnings.push(format!(
                    "permission {raw} was normalized to {}",
                    permission.as_str()
                ));
            }
        }
    }
}

fn is_image_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

fn is_windows_reserved_path(path: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    path.split('/').any(|segment| {
        let trimmed =
            segment.trim_end_matches(|character: char| character == ' ' || character == '.');
        let stem = trimmed.split('.').next().unwrap_or(trimmed);
        trimmed.is_empty()
            || RESERVED.contains(&stem.to_ascii_lowercase().as_str())
            || segment.ends_with(' ')
            || segment.ends_with('.')
    })
}

fn write_install_file(
    root: &Path,
    relative: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), SparkBundleError> {
    if !is_safe_spark_relative_path(relative) || is_windows_reserved_path(relative) {
        return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
            SparkBundleIssueCode::InvalidPath,
            Some(relative.to_string()),
            "install path is unsafe",
        )]));
    }
    let components: Vec<&str> = relative.split('/').collect();
    let mut current = root.to_path_buf();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if !metadata.is_dir() || metadata.file_type().is_symlink() {
                    return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                        SparkBundleIssueCode::InvalidPath,
                        Some(relative.to_string()),
                        "install parent is not a safe directory",
                    )]));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|source| SparkBundleError::Io {
                    path: current.display().to_string(),
                    source,
                })?;
            }
            Err(source) => {
                return Err(SparkBundleError::Io {
                    path: current.display().to_string(),
                    source,
                })
            }
        }
    }
    let mut target = root.to_path_buf();
    for component in &components {
        target.push(component);
    }
    if let Ok(metadata) = fs::symlink_metadata(&target) {
        if metadata.file_type().is_symlink() {
            fs::remove_file(&target).map_err(|source| SparkBundleError::Io {
                path: target.display().to_string(),
                source,
            })?;
        } else if metadata.is_dir() {
            return Err(SparkBundleError::Validation(vec![SparkBundleIssue::new(
                SparkBundleIssueCode::InvalidPath,
                Some(relative.to_string()),
                "install target is a directory",
            )]));
        }
    }
    let parent = target.parent().ok_or_else(|| SparkBundleError::Io {
        path: relative.to_string(),
        source: std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent"),
    })?;
    let temp = parent.join(format!(".spark-install-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(|source| SparkBundleError::Io {
        path: temp.display().to_string(),
        source,
    })?;
    if let Err(source) = apply_install_mode(&temp, mode) {
        let _ = fs::remove_file(&temp);
        return Err(SparkBundleError::Io {
            path: temp.display().to_string(),
            source,
        });
    }
    replace_file(&temp, &target).map_err(|source| SparkBundleError::Io {
        path: target.display().to_string(),
        source,
    })
}

fn apply_install_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
        fs::set_permissions(path, fs::Permissions::from_mode(permissions))?;
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
    Ok(())
}

fn replace_file(temp: &Path, target: &Path) -> std::io::Result<()> {
    match fs::rename(temp, target) {
        Ok(()) => Ok(()),
        Err(_) if target.exists() => {
            let parent = target.parent().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing target parent")
            })?;
            let backup = parent.join(format!(".spark-install-{}.bak", uuid::Uuid::new_v4()));
            if let Err(error) = fs::rename(target, &backup) {
                let _ = fs::remove_file(temp);
                return Err(error);
            }
            match fs::rename(temp, target) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                    Ok(())
                }
                Err(error) => {
                    let _ = fs::rename(&backup, target);
                    let _ = fs::remove_file(temp);
                    Err(error)
                }
            }
        }
        Err(error) => Err(error),
    }
}

fn sha256_file(path: &Path) -> Result<String, SparkBundleError> {
    let mut file = fs::File::open(path).map_err(|source| SparkBundleError::Io {
        path: path.display().to_string(),
        source,
    })?;
    sha256_reader(&mut file, path)
}

fn sha256_reader(reader: &mut impl Read, path: &Path) -> Result<String, SparkBundleError> {
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|source| SparkBundleError::Io {
                path: path.display().to_string(),
                source,
            })?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}
