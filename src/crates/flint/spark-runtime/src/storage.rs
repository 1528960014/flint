//! Spark storage - persist and load Spark data under user data dir.

use crate::customization::SparkCustomizationMetadata;
use crate::json_file::{
    init_storage_if_missing, read_optional_json_sync, update_locked_json_sync, JsonFileError,
};
use crate::model::{NpmDep, Spark, SparkMeta, SparkSource};
use crate::ports::{SparkPortError, SparkPortErrorKind, SparkPortFuture, SparkStoragePort};
use crate::storage_layout::{
    build_package_json, parse_npm_dependencies, SparkImportBundleWriteRequest, SparkImportLayout,
    SparkStorageLayout, COMPILED_HTML, DRAFTS_CLEANUP_MARKER, DRAFTS_CLEANUP_PREFIX, DRAFTS_DIR,
    DRAFT_JSON, ESM_DEPS_JSON, INDEX_HTML, META_JSON, PACKAGE_JSON, REQUIRED_SOURCE_FILES,
    STORAGE_JSON, STYLE_CSS, UI_JS, WORKER_JS,
};
use serde_json;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn storage_file_error(error: JsonFileError) -> SparkStorageError {
    if error.is_deserialization() {
        SparkStorageError::parse(error)
    } else {
        SparkStorageError::io(error)
    }
}

/// Blocking file operations shared by the UI, storage manager and worker.
/// Readers see a whole object; only a missing file stands for an empty map.
pub fn read_storage_file_sync(path: &Path) -> SparkStorageResult<serde_json::Value> {
    let map = read_optional_json_sync(path)
        .map_err(storage_file_error)?
        .unwrap_or_default();
    Ok(serde_json::Value::Object(map))
}

/// Change one key under the storage file lock. None deletes the key; Some(null)
/// stores a JSON null, so callers retain their existing wire semantics.
pub fn update_storage_file_sync(
    path: &Path,
    key: &str,
    value: Option<serde_json::Value>,
) -> SparkStorageResult<()> {
    update_locked_json_sync(path, serde_json::Map::new(), |map| match value {
        Some(value) => {
            map.insert(key.to_owned(), value);
        }
        None => {
            map.remove(key);
        }
    })
    .map(|_| ())
    .map_err(storage_file_error)
}

async fn storage_io<T: Send + 'static>(
    path: &Path,
    run: impl FnOnce(&Path) -> SparkStorageResult<T> + Send + 'static,
) -> SparkStorageResult<T> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || run(&path))
        .await
        .map_err(SparkStorageError::io)?
}

pub(crate) async fn read_storage_file(path: &Path) -> SparkStorageResult<serde_json::Value> {
    storage_io(path, read_storage_file_sync).await
}

pub(crate) async fn update_storage_file(
    path: &Path,
    key: &str,
    value: serde_json::Value,
) -> SparkStorageResult<()> {
    let key = key.to_owned();
    storage_io(path, move |path| {
        update_storage_file_sync(path, &key, Some(value))
    })
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SparkStorageErrorKind {
    NotFound,
    Validation,
    Deserialization,
    Io,
    Backend,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparkStorageError {
    kind: SparkStorageErrorKind,
    message: String,
}

impl SparkStorageError {
    pub fn new(kind: SparkStorageErrorKind, message: impl ToString) -> Self {
        Self {
            kind,
            message: message.to_string(),
        }
    }

    pub fn not_found(message: impl ToString) -> Self {
        Self::new(SparkStorageErrorKind::NotFound, message)
    }

    pub fn validation(message: impl ToString) -> Self {
        Self::new(SparkStorageErrorKind::Validation, message)
    }

    pub fn parse(message: impl ToString) -> Self {
        Self::new(SparkStorageErrorKind::Deserialization, message)
    }

    pub fn io(message: impl ToString) -> Self {
        Self::new(SparkStorageErrorKind::Io, message)
    }

    pub fn kind(&self) -> SparkStorageErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl std::fmt::Display for SparkStorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SparkStorageError {}

pub type SparkStorageResult<T> = Result<T, SparkStorageError>;

/// Spark storage service (file-based under the Spark data directory).
pub struct SparkStorage {
    miniapps_dir: PathBuf,
}

pub(crate) fn is_windows_reserved_segment(segment: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    if segment.ends_with(' ') || segment.ends_with('.') {
        return true;
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    RESERVED.contains(&stem.to_ascii_lowercase().as_str())
}

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_type().is_symlink() || (meta.file_attributes() & 0x0400 != 0)
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

pub(crate) fn is_safe_storage_segment(raw: &str) -> bool {
    if raw.is_empty()
        || raw.len() > 128
        || raw == "."
        || raw == ".."
        || raw.starts_with('.')
        || raw.ends_with(['.', ' '])
        || raw.contains(['/', '\\', ':', '\0'])
        || raw.chars().any(char::is_control)
        || is_windows_reserved_segment(raw)
    {
        return false;
    }
    let mut comps = Path::new(raw).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

fn validate_storage_segment(raw: &str, label: &str) -> SparkStorageResult<()> {
    if is_safe_storage_segment(raw) {
        Ok(())
    } else {
        Err(SparkStorageError::validation(format!(
            "Invalid {label}: contains unsafe path characters"
        )))
    }
}

impl SparkStorage {
    pub fn new(miniapps_dir: PathBuf) -> Self {
        Self { miniapps_dir }
    }

    fn layout(&self, app_id: &str) -> SparkStorageLayout {
        SparkStorageLayout::new(&self.miniapps_dir, app_id)
    }

    fn app_dir(&self, app_id: &str) -> PathBuf {
        self.layout(app_id).app_dir()
    }

    fn meta_path(&self, app_id: &str) -> PathBuf {
        self.layout(app_id).meta_path()
    }

    fn source_dir(&self, app_id: &str) -> PathBuf {
        self.layout(app_id).source_dir()
    }

    fn compiled_path(&self, app_id: &str) -> PathBuf {
        self.layout(app_id).compiled_path()
    }

    fn storage_path(&self, app_id: &str) -> PathBuf {
        self.layout(app_id).storage_path()
    }

    fn version_path(&self, app_id: &str, version: u32) -> PathBuf {
        self.layout(app_id).version_path(version)
    }

    pub fn drafts_root(&self) -> PathBuf {
        SparkStorageLayout::drafts_root(&self.miniapps_dir)
    }

    pub fn app_drafts_dir(&self, app_id: &str) -> PathBuf {
        SparkStorageLayout::app_drafts_dir(&self.miniapps_dir, app_id)
    }

    pub fn draft_dir(&self, app_id: &str, draft_id: &str) -> PathBuf {
        SparkStorageLayout::draft_dir(&self.miniapps_dir, app_id, draft_id)
    }

    fn cleanup_drafts_root(&self) -> PathBuf {
        SparkStorageLayout::cleanup_drafts_root(
            &self.miniapps_dir,
            &uuid::Uuid::new_v4().to_string(),
        )
    }

    fn cleanup_marker_path(&self, drafts_root: &Path) -> PathBuf {
        drafts_root.join(DRAFTS_CLEANUP_MARKER)
    }

    fn draft_not_found(app_id: &str, draft_id: &str) -> SparkStorageError {
        SparkStorageError::not_found(format!("Spark draft not found: {}/{}", app_id, draft_id))
    }

    fn ensure_active_drafts_root_readable(
        &self,
        app_id: &str,
        draft_id: &str,
    ) -> SparkStorageResult<()> {
        if self.cleanup_marker_path(&self.drafts_root()).exists() {
            return Err(Self::draft_not_found(app_id, draft_id));
        }
        Ok(())
    }

    fn draft_source_dir(&self, app_id: &str, draft_id: &str) -> PathBuf {
        SparkStorageLayout::draft_source_dir(&self.miniapps_dir, app_id, draft_id)
    }

    fn customization_path(&self, app_id: &str) -> PathBuf {
        self.layout(app_id).customization_path()
    }

    fn validate_import_layout(
        source_path: &Path,
        import_layout: &SparkImportLayout,
    ) -> SparkStorageResult<()> {
        if !source_path.is_dir() {
            return Err(SparkStorageError::validation(format!(
                "Not a directory: {}",
                source_path.display()
            )));
        }

        let meta_path = import_layout.meta_path();
        let source_dir = import_layout.source_dir();
        if !meta_path.exists() {
            return Err(SparkStorageError::validation(format!(
                "Missing meta.json in {}",
                source_path.display()
            )));
        }
        if !source_dir.is_dir() {
            return Err(SparkStorageError::validation(format!(
                "Missing source/ directory in {}",
                source_path.display()
            )));
        }
        for (required, path) in import_layout.required_source_file_paths() {
            if !path.exists() {
                return Err(SparkStorageError::validation(format!(
                    "Missing source/{} in {}",
                    required,
                    source_path.display()
                )));
            }
        }
        Ok(())
    }

    pub async fn read_import_meta_json(
        &self,
        source_path: impl AsRef<Path>,
    ) -> SparkStorageResult<String> {
        let source_path = source_path.as_ref();
        let import_layout = SparkImportLayout::new(source_path);
        Self::validate_import_layout(source_path, &import_layout)?;
        tokio::fs::read_to_string(import_layout.meta_path())
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read meta.json: {}", e)))
    }

    pub async fn write_import_bundle(
        &self,
        request: SparkImportBundleWriteRequest,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(&request.app_id, "app_id")?;
        let import_layout = SparkImportLayout::new(&request.source_path);
        Self::validate_import_layout(&request.source_path, &import_layout)?;

        let dest_dir = self.app_dir(&request.app_id);
        let dest_source = self.source_dir(&request.app_id);
        tokio::fs::create_dir_all(&dest_source)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to create app dir: {}", e)))?;

        tokio::fs::write(dest_dir.join(META_JSON), request.meta_json)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write meta.json: {}", e)))?;

        let source_dir = import_layout.source_dir();
        for name in REQUIRED_SOURCE_FILES {
            let from = source_dir.join(name);
            let to = dest_source.join(name);
            if from.exists() {
                tokio::fs::copy(&from, &to).await.map_err(|e| {
                    SparkStorageError::io(format!("Failed to copy {}: {}", name, e))
                })?;
            }
        }

        let esm_path = import_layout.esm_dependencies_path();
        if esm_path.exists() {
            tokio::fs::copy(&esm_path, dest_source.join(ESM_DEPS_JSON))
                .await
                .map_err(|e| {
                    SparkStorageError::io(format!("Failed to copy esm_dependencies.json: {}", e))
                })?;
        } else {
            tokio::fs::write(
                dest_source.join(ESM_DEPS_JSON),
                request.esm_dependencies_json,
            )
            .await
            .map_err(|_| SparkStorageError::io("Failed to write esm_dependencies.json"))?;
        }

        let pkg_src = import_layout.package_json_path();
        if pkg_src.exists() {
            tokio::fs::copy(&pkg_src, dest_dir.join(PACKAGE_JSON))
                .await
                .map_err(|e| {
                    SparkStorageError::io(format!("Failed to copy package.json: {}", e))
                })?;
        } else {
            tokio::fs::write(dest_dir.join(PACKAGE_JSON), request.package_json)
                .await
                .map_err(|_| SparkStorageError::io("Failed to write package.json"))?;
        }

        let storage_src = import_layout.storage_json_path();
        if storage_src.exists() {
            tokio::fs::copy(&storage_src, dest_dir.join(STORAGE_JSON))
                .await
                .map_err(|e| {
                    SparkStorageError::io(format!("Failed to copy storage.json: {}", e))
                })?;
        } else {
            tokio::fs::write(dest_dir.join(STORAGE_JSON), request.storage_json)
                .await
                .map_err(|_| SparkStorageError::io("Failed to write storage.json"))?;
        }

        tokio::fs::write(dest_dir.join(COMPILED_HTML), request.compiled_html)
            .await
            .map_err(|_| SparkStorageError::io("Failed to write placeholder compiled.html"))?;
        Ok(())
    }

    /// Write a validated import bundle from an offline owner such as the data migrator.
    ///
    /// Callers must provide an isolated destination root. Product runtime code should
    /// continue using the async port; this synchronous entrypoint exists so an offline
    /// process does not need to construct the normal Spark runtime.
    pub fn write_import_bundle_offline(
        &self,
        request: SparkImportBundleWriteRequest,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(&request.app_id, "app_id")?;
        let import_layout = SparkImportLayout::new(&request.source_path);
        Self::validate_import_layout(&request.source_path, &import_layout)?;
        let destination = self.layout(&request.app_id);
        std::fs::create_dir_all(destination.source_dir()).map_err(|error| {
            SparkStorageError::io(format!(
                "Failed to create offline import directory: {error}"
            ))
        })?;
        std::fs::write(destination.meta_path(), request.meta_json).map_err(|error| {
            SparkStorageError::io(format!("Failed to write meta.json: {error}"))
        })?;
        for name in REQUIRED_SOURCE_FILES {
            std::fs::copy(
                import_layout.source_file_path(name),
                destination.source_file_path(name),
            )
            .map_err(|error| {
                SparkStorageError::io(format!("Failed to copy source/{name}: {error}"))
            })?;
        }
        let esm_source = import_layout.esm_dependencies_path();
        if esm_source.exists() {
            std::fs::copy(&esm_source, destination.source_file_path(ESM_DEPS_JSON)).map_err(
                |error| {
                    SparkStorageError::io(format!("Failed to copy esm_dependencies.json: {error}"))
                },
            )?;
        } else {
            std::fs::write(
                destination.source_file_path(ESM_DEPS_JSON),
                request.esm_dependencies_json,
            )
            .map_err(|error| {
                SparkStorageError::io(format!("Failed to write esm_dependencies.json: {error}"))
            })?;
        }
        let package_source = import_layout.package_json_path();
        if package_source.exists() {
            std::fs::copy(package_source, destination.package_json_path()).map_err(|error| {
                SparkStorageError::io(format!("Failed to copy package.json: {error}"))
            })?;
        } else {
            std::fs::write(destination.package_json_path(), request.package_json).map_err(
                |error| SparkStorageError::io(format!("Failed to write package.json: {error}")),
            )?;
        }
        let storage_source = import_layout.storage_json_path();
        if storage_source.exists() {
            std::fs::copy(storage_source, destination.storage_path()).map_err(|error| {
                SparkStorageError::io(format!("Failed to copy storage.json: {error}"))
            })?;
        } else {
            std::fs::write(destination.storage_path(), request.storage_json).map_err(|error| {
                SparkStorageError::io(format!("Failed to write storage.json: {error}"))
            })?;
        }
        std::fs::write(destination.compiled_path(), request.compiled_html).map_err(|error| {
            SparkStorageError::io(format!("Failed to write compiled.html: {error}"))
        })
    }

    /// Validate and read an import bundle without starting the Spark runtime.
    pub fn read_import_meta_json_offline(
        &self,
        source_path: impl AsRef<Path>,
    ) -> SparkStorageResult<String> {
        let source_path = source_path.as_ref();
        let import_layout = SparkImportLayout::new(source_path);
        Self::validate_import_layout(source_path, &import_layout)?;
        std::fs::read_to_string(import_layout.meta_path()).map_err(|error| {
            SparkStorageError::io(format!("Failed to read offline import meta.json: {error}"))
        })
    }

    /// Ensure app directory and source subdir exist.
    pub async fn ensure_app_dir(&self, app_id: &str) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        let dir = self.app_dir(app_id);
        let source = self.source_dir(app_id);
        tokio::fs::create_dir_all(&dir).await.map_err(|e| {
            SparkStorageError::io(format!(
                "Failed to create Spark dir {}: {}",
                dir.display(),
                e
            ))
        })?;
        tokio::fs::create_dir_all(&source).await.map_err(|e| {
            SparkStorageError::io(format!(
                "Failed to create source dir {}: {}",
                source.display(),
                e
            ))
        })?;
        Ok(())
    }

    /// List all app IDs (directories under miniapps_dir).
    pub async fn list_app_ids(&self) -> SparkStorageResult<Vec<String>> {
        let root = &self.miniapps_dir;
        if !root.exists() {
            return Ok(Vec::new());
        }
        let mut ids = Vec::new();
        let mut read_dir = tokio::fs::read_dir(&root)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read miniapps dir: {}", e)))?;
        while let Some(entry) = read_dir
            .next_entry()
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read miniapps entry: {}", e)))?
        {
            let path = entry.path();
            if path.is_dir() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if !name.starts_with('.') {
                        ids.push(name.to_string());
                    }
                }
            }
        }
        Ok(ids)
    }

    /// Load full Spark by id (meta + source + compiled_html).
    pub async fn load(&self, app_id: &str) -> SparkStorageResult<Spark> {
        validate_storage_segment(app_id, "app_id")?;
        let meta_path = self.meta_path(app_id);
        let meta_content = tokio::fs::read_to_string(&meta_path).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SparkStorageError::not_found(format!("Spark not found: {}", app_id))
            } else {
                SparkStorageError::io(format!("Failed to read meta: {}", e))
            }
        })?;
        let meta: SparkMeta = serde_json::from_str(&meta_content)
            .map_err(|e| SparkStorageError::parse(format!("Invalid meta.json: {}", e)))?;

        let source = self.load_source(app_id).await?;
        let compiled_html = self.load_compiled_html(app_id).await?;

        Ok(Spark {
            chrome: meta.chrome,
            id: meta.id,
            name: meta.name,
            description: meta.description,
            icon: meta.icon,
            category: meta.category,
            tags: meta.tags,
            version: meta.version,
            created_at: meta.created_at,
            updated_at: meta.updated_at,
            source,
            compiled_html,
            permissions: meta.permissions,
            ai_context: meta.ai_context,
            runtime: meta.runtime,
            runtime_profile: meta.runtime_profile,
            i18n: meta.i18n,
            display_name: meta.display_name,
            spark_surfaces: meta.spark_surfaces,
        })
    }

    /// Load only metadata (for list views).
    pub async fn load_meta(&self, app_id: &str) -> SparkStorageResult<SparkMeta> {
        validate_storage_segment(app_id, "app_id")?;
        let meta_path = self.meta_path(app_id);
        let content = tokio::fs::read_to_string(&meta_path).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SparkStorageError::not_found(format!("Spark not found: {}", app_id))
            } else {
                SparkStorageError::io(format!("Failed to read meta: {}", e))
            }
        })?;
        serde_json::from_str(&content)
            .map_err(|e| SparkStorageError::parse(format!("Invalid meta.json: {}", e)))
    }

    async fn load_source(&self, app_id: &str) -> SparkStorageResult<SparkSource> {
        self.load_source_from_dirs(self.source_dir(app_id), self.app_dir(app_id))
            .await
    }

    async fn load_source_from_dirs(
        &self,
        source_dir: PathBuf,
        package_dir: PathBuf,
    ) -> SparkStorageResult<SparkSource> {
        let sd = source_dir;
        let html = tokio::fs::read_to_string(sd.join(INDEX_HTML))
            .await
            .unwrap_or_default();
        let css = tokio::fs::read_to_string(sd.join(STYLE_CSS))
            .await
            .unwrap_or_default();
        let ui_js = tokio::fs::read_to_string(sd.join(UI_JS))
            .await
            .unwrap_or_default();
        let worker_js = tokio::fs::read_to_string(sd.join(WORKER_JS))
            .await
            .unwrap_or_default();

        let esm_dependencies = if sd.join(ESM_DEPS_JSON).exists() {
            let c = tokio::fs::read_to_string(sd.join(ESM_DEPS_JSON))
                .await
                .unwrap_or_default();
            serde_json::from_str(&c).unwrap_or_default()
        } else {
            Vec::new()
        };

        let npm_dependencies = self
            .load_npm_dependencies_from_package(package_dir.join(PACKAGE_JSON))
            .await?;

        Ok(SparkSource {
            html,
            css,
            ui_js,
            esm_dependencies,
            worker_js,
            npm_dependencies,
        })
    }

    /// Load only source files and package dependencies from disk.
    pub async fn load_source_only(&self, app_id: &str) -> SparkStorageResult<SparkSource> {
        validate_storage_segment(app_id, "app_id")?;
        self.load_source(app_id).await
    }

    async fn load_npm_dependencies_from_package(
        &self,
        p: PathBuf,
    ) -> SparkStorageResult<Vec<NpmDep>> {
        if !p.exists() {
            return Ok(Vec::new());
        }
        let c = tokio::fs::read_to_string(&p)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read package.json: {}", e)))?;
        parse_npm_dependencies(&c)
            .map_err(|e| SparkStorageError::parse(format!("Invalid package.json: {}", e)))
    }

    async fn load_compiled_html(&self, app_id: &str) -> SparkStorageResult<String> {
        let p = self.compiled_path(app_id);
        tokio::fs::read_to_string(&p).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SparkStorageError::not_found(format!("Compiled HTML not found: {}", app_id))
            } else {
                SparkStorageError::io(format!("Failed to read compiled.html: {}", e))
            }
        })
    }

    /// Save full Spark (meta, source files, compiled.html).
    pub async fn save(&self, app: &Spark) -> SparkStorageResult<()> {
        validate_storage_segment(&app.id, "app_id")?;
        self.save_app_files(&self.app_dir(&app.id), &self.source_dir(&app.id), app)
            .await
    }

    async fn save_app_files(
        &self,
        app_dir: &std::path::Path,
        source_dir: &std::path::Path,
        app: &Spark,
    ) -> SparkStorageResult<()> {
        if let Some(chrome) = &app.chrome {
            chrome.validate().map_err(SparkStorageError::parse)?;
        }
        if let Some(spark_surfaces) = &app.spark_surfaces {
            spark_surfaces
                .validate()
                .map_err(SparkStorageError::validation)?;
        }
        tokio::fs::create_dir_all(app_dir).await.map_err(|e| {
            SparkStorageError::io(format!(
                "Failed to create Spark dir {}: {}",
                app_dir.display(),
                e
            ))
        })?;
        tokio::fs::create_dir_all(source_dir).await.map_err(|e| {
            SparkStorageError::io(format!(
                "Failed to create source dir {}: {}",
                source_dir.display(),
                e
            ))
        })?;
        let meta = SparkMeta::from(app);
        let meta_path = app_dir.join(META_JSON);
        let meta_json = serde_json::to_string_pretty(&meta).map_err(SparkStorageError::parse)?;
        tokio::fs::write(&meta_path, meta_json)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write meta: {}", e)))?;

        let sd = source_dir;
        tokio::fs::write(sd.join(INDEX_HTML), &app.source.html)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write index.html: {}", e)))?;
        tokio::fs::write(sd.join(STYLE_CSS), &app.source.css)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write style.css: {}", e)))?;
        tokio::fs::write(sd.join(UI_JS), &app.source.ui_js)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write ui.js: {}", e)))?;
        tokio::fs::write(sd.join(WORKER_JS), &app.source.worker_js)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write worker.js: {}", e)))?;

        let esm_json = serde_json::to_string_pretty(&app.source.esm_dependencies)
            .map_err(SparkStorageError::parse)?;
        tokio::fs::write(sd.join(ESM_DEPS_JSON), esm_json)
            .await
            .map_err(|e| {
                SparkStorageError::io(format!("Failed to write esm_dependencies.json: {}", e))
            })?;

        self.write_package_json_to_dir(app_dir, &app.id, &app.source.npm_dependencies)
            .await?;

        storage_io(&app_dir.join(STORAGE_JSON), |path| {
            init_storage_if_missing(path).map_err(storage_file_error)
        })
        .await?;

        tokio::fs::write(app_dir.join(COMPILED_HTML), &app.compiled_html)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write compiled.html: {}", e)))?;

        Ok(())
    }

    async fn write_package_json_to_dir(
        &self,
        app_dir: &std::path::Path,
        app_id: &str,
        deps: &[NpmDep],
    ) -> SparkStorageResult<()> {
        let pkg = build_package_json(app_id, deps);
        let json = serde_json::to_string_pretty(&pkg).map_err(SparkStorageError::parse)?;
        tokio::fs::write(app_dir.join(PACKAGE_JSON), json)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write package.json: {}", e)))?;
        Ok(())
    }

    pub async fn save_draft(
        &self,
        app_id: &str,
        draft_id: &str,
        app: &Spark,
        manifest: &serde_json::Value,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        validate_storage_segment(draft_id, "draft_id")?;
        self.ensure_active_drafts_root_writable().await?;
        let draft_dir = self.draft_dir(app_id, draft_id);
        let source_dir = self.draft_source_dir(app_id, draft_id);
        self.save_app_files(&draft_dir, &source_dir, app).await?;
        let manifest_json =
            serde_json::to_string_pretty(manifest).map_err(SparkStorageError::parse)?;
        tokio::fs::write(draft_dir.join(DRAFT_JSON), manifest_json)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write draft.json: {}", e)))?;
        Ok(())
    }

    pub async fn load_draft_app(&self, app_id: &str, draft_id: &str) -> SparkStorageResult<Spark> {
        validate_storage_segment(app_id, "app_id")?;
        validate_storage_segment(draft_id, "draft_id")?;
        self.ensure_active_drafts_root_readable(app_id, draft_id)?;
        let draft_dir = self.draft_dir(app_id, draft_id);
        let meta_content = tokio::fs::read_to_string(draft_dir.join(META_JSON))
            .await
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    Self::draft_not_found(app_id, draft_id)
                } else {
                    SparkStorageError::io(format!("Failed to read draft meta: {}", e))
                }
            })?;
        let meta: SparkMeta = serde_json::from_str(&meta_content)
            .map_err(|e| SparkStorageError::parse(format!("Invalid draft meta.json: {}", e)))?;
        let source = self
            .load_source_from_dirs(self.draft_source_dir(app_id, draft_id), draft_dir.clone())
            .await?;
        let compiled_html = tokio::fs::read_to_string(draft_dir.join(COMPILED_HTML))
            .await
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    SparkStorageError::not_found(format!(
                        "Spark draft compiled HTML not found: {}/{}",
                        app_id, draft_id
                    ))
                } else {
                    SparkStorageError::io(format!("Failed to read draft compiled.html: {}", e))
                }
            })?;
        Ok(Spark {
            chrome: meta.chrome,
            id: meta.id,
            name: meta.name,
            description: meta.description,
            icon: meta.icon,
            category: meta.category,
            tags: meta.tags,
            version: meta.version,
            created_at: meta.created_at,
            updated_at: meta.updated_at,
            source,
            compiled_html,
            permissions: meta.permissions,
            ai_context: meta.ai_context,
            runtime: meta.runtime,
            runtime_profile: meta.runtime_profile,
            i18n: meta.i18n,
            display_name: meta.display_name,
            spark_surfaces: meta.spark_surfaces,
        })
    }

    pub async fn load_draft_manifest(
        &self,
        app_id: &str,
        draft_id: &str,
    ) -> SparkStorageResult<serde_json::Value> {
        validate_storage_segment(app_id, "app_id")?;
        validate_storage_segment(draft_id, "draft_id")?;
        self.ensure_active_drafts_root_readable(app_id, draft_id)?;
        let path = self.draft_dir(app_id, draft_id).join(DRAFT_JSON);
        let content = tokio::fs::read_to_string(&path).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Self::draft_not_found(app_id, draft_id)
            } else {
                SparkStorageError::io(format!("Failed to read draft.json: {}", e))
            }
        })?;
        serde_json::from_str(&content)
            .map_err(|e| SparkStorageError::parse(format!("Invalid draft.json: {}", e)))
    }

    pub async fn delete_draft(&self, app_id: &str, draft_id: &str) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        validate_storage_segment(draft_id, "draft_id")?;
        let dir = self.draft_dir(app_id, draft_id);
        if dir.exists() {
            tokio::fs::remove_dir_all(&dir).await.map_err(|e| {
                SparkStorageError::io(format!("Failed to delete Spark draft: {}", e))
            })?;
        }
        Ok(())
    }

    pub async fn mark_stale_drafts_for_cleanup(&self) -> SparkStorageResult<Vec<PathBuf>> {
        let mut targets = self.collect_marked_drafts_roots().await?;
        if let Some(target) = self.isolate_active_drafts_root().await? {
            targets.push(target);
        }
        targets.sort();
        targets.dedup();
        Ok(targets)
    }

    pub async fn cleanup_marked_drafts(&self, targets: Vec<PathBuf>) -> SparkStorageResult<()> {
        for target in targets {
            let Some(canonical_target) = self.is_cleanup_safe_drafts_root(&target) else {
                continue;
            };
            if !self.cleanup_marker_path(&canonical_target).exists() {
                continue;
            }
            if canonical_target.exists() {
                tokio::fs::remove_dir_all(&canonical_target)
                    .await
                    .map_err(|e| {
                        SparkStorageError::io(format!(
                            "Failed to clean marked Spark drafts {}: {}",
                            canonical_target.display(),
                            e
                        ))
                    })?;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        Ok(())
    }

    async fn ensure_active_drafts_root_writable(&self) -> SparkStorageResult<()> {
        if self.cleanup_marker_path(&self.drafts_root()).exists() {
            let _ = self.isolate_active_drafts_root().await?;
        }
        Ok(())
    }

    async fn collect_marked_drafts_roots(&self) -> SparkStorageResult<Vec<PathBuf>> {
        let root = &self.miniapps_dir;
        if !root.exists() {
            return Ok(Vec::new());
        }
        let mut targets = Vec::new();
        let mut read_dir = tokio::fs::read_dir(&root)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read miniapps dir: {}", e)))?;
        while let Some(entry) = read_dir
            .next_entry()
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read miniapps entry: {}", e)))?
        {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if name.starts_with(DRAFTS_CLEANUP_PREFIX)
                && path.is_dir()
                && self.cleanup_marker_path(&path).exists()
            {
                targets.push(path);
            }
        }
        Ok(targets)
    }

    async fn isolate_active_drafts_root(&self) -> SparkStorageResult<Option<PathBuf>> {
        let active = self.drafts_root();
        if !active.exists() {
            return Ok(None);
        }
        self.write_cleanup_marker(&active).await?;
        let target = self.cleanup_drafts_root();
        tokio::fs::rename(&active, &target).await.map_err(|e| {
            SparkStorageError::io(format!(
                "Failed to mark Spark drafts for cleanup {} -> {}: {}",
                active.display(),
                target.display(),
                e
            ))
        })?;
        Ok(Some(target))
    }

    async fn write_cleanup_marker(&self, drafts_root: &Path) -> SparkStorageResult<()> {
        tokio::fs::create_dir_all(drafts_root).await.map_err(|e| {
            SparkStorageError::io(format!(
                "Failed to create Spark drafts dir {}: {}",
                drafts_root.display(),
                e
            ))
        })?;
        tokio::fs::write(
            self.cleanup_marker_path(drafts_root),
            "pending Spark draft cleanup\n",
        )
        .await
        .map_err(|e| SparkStorageError::io(format!("Failed to mark Spark drafts: {}", e)))?;
        Ok(())
    }

    fn is_cleanup_safe_drafts_root(&self, path: &Path) -> Option<PathBuf> {
        if path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return None;
        }
        let root_meta = std::fs::symlink_metadata(&self.miniapps_dir).ok()?;
        if !root_meta.is_dir() || is_reparse_or_symlink(&root_meta) {
            return None;
        }
        let canonical_root = dunce::canonicalize(&self.miniapps_dir).ok()?;
        let meta = std::fs::symlink_metadata(path).ok()?;
        if is_reparse_or_symlink(&meta) || !meta.is_dir() {
            return None;
        }
        let canonical_target = dunce::canonicalize(path).ok()?;
        if canonical_target == canonical_root || !canonical_target.starts_with(&canonical_root) {
            return None;
        }
        // Require direct child of miniapps_dir so no intermediate symlink/subdir can be traversed.
        if canonical_target.parent() != Some(canonical_root.as_path()) {
            return None;
        }
        let name = canonical_target.file_name().and_then(|value| value.to_str())?;
        if name == DRAFTS_DIR || name.starts_with(DRAFTS_CLEANUP_PREFIX) {
            Some(canonical_target)
        } else {
            None
        }
    }

    /// Save a version snapshot (for rollback).
    pub async fn save_version(
        &self,
        app_id: &str,
        version: u32,
        app: &Spark,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        let versions_dir = self.layout(app_id).versions_dir();
        tokio::fs::create_dir_all(&versions_dir)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to create versions dir: {}", e)))?;
        let path = self.version_path(app_id, version);
        let json = serde_json::to_string_pretty(app).map_err(SparkStorageError::parse)?;
        tokio::fs::write(&path, json)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to write version file: {}", e)))?;
        Ok(())
    }

    /// Load app storage (KV JSON). Returns empty object if missing.
    pub async fn load_app_storage(&self, app_id: &str) -> SparkStorageResult<serde_json::Value> {
        validate_storage_segment(app_id, "app_id")?;
        read_storage_file(&self.storage_path(app_id)).await
    }

    pub async fn load_draft_storage(
        &self,
        app_id: &str,
        draft_id: &str,
    ) -> SparkStorageResult<serde_json::Value> {
        validate_storage_segment(app_id, "app_id")?;
        validate_storage_segment(draft_id, "draft_id")?;
        self.ensure_active_drafts_root_readable(app_id, draft_id)?;
        let p = self.draft_dir(app_id, draft_id).join(STORAGE_JSON);
        read_storage_file(&p).await
    }

    /// Save app storage (merge with existing or replace).
    pub async fn save_app_storage(
        &self,
        app_id: &str,
        key: &str,
        value: serde_json::Value,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        self.ensure_app_dir(app_id).await?;
        update_storage_file(&self.storage_path(app_id), key, value).await
    }

    pub async fn save_draft_storage(
        &self,
        app_id: &str,
        draft_id: &str,
        key: &str,
        value: serde_json::Value,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        validate_storage_segment(draft_id, "draft_id")?;
        self.ensure_active_drafts_root_writable().await?;
        let dir = self.draft_dir(app_id, draft_id);
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to create draft dir: {}", e)))?;
        update_storage_file(&dir.join(STORAGE_JSON), key, value).await
    }

    pub async fn load_customization_metadata(
        &self,
        app_id: &str,
    ) -> SparkStorageResult<Option<SparkCustomizationMetadata>> {
        validate_storage_segment(app_id, "app_id")?;
        let path = self.customization_path(app_id);
        if !path.exists() {
            return Ok(None);
        }
        let content = tokio::fs::read_to_string(&path).await.map_err(|e| {
            SparkStorageError::io(format!("Failed to read customization metadata: {}", e))
        })?;
        serde_json::from_str(&content)
            .map(Some)
            .map_err(|e| SparkStorageError::parse(format!("Invalid customization metadata: {}", e)))
    }

    pub async fn save_customization_metadata(
        &self,
        app_id: &str,
        metadata: &SparkCustomizationMetadata,
    ) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        self.ensure_app_dir(app_id).await?;
        let json = serde_json::to_string_pretty(metadata).map_err(SparkStorageError::parse)?;
        tokio::fs::write(self.customization_path(app_id), json)
            .await
            .map_err(|e| {
                SparkStorageError::io(format!("Failed to write customization metadata: {}", e))
            })?;
        Ok(())
    }

    /// Delete Spark directory entirely.
    pub async fn delete(&self, app_id: &str) -> SparkStorageResult<()> {
        validate_storage_segment(app_id, "app_id")?;
        let dir = self.app_dir(app_id);
        if dir.exists() {
            tokio::fs::remove_dir_all(&dir)
                .await
                .map_err(|e| SparkStorageError::io(format!("Failed to delete Spark dir: {}", e)))?;
        }
        let drafts_dir = self.app_drafts_dir(app_id);
        if drafts_dir.exists() {
            tokio::fs::remove_dir_all(&drafts_dir).await.map_err(|e| {
                SparkStorageError::io(format!("Failed to delete Spark drafts: {}", e))
            })?;
        }
        Ok(())
    }

    /// List version numbers that have snapshots.
    pub async fn list_versions(&self, app_id: &str) -> SparkStorageResult<Vec<u32>> {
        validate_storage_segment(app_id, "app_id")?;
        let vdir = self.layout(app_id).versions_dir();
        if !vdir.exists() {
            return Ok(Vec::new());
        }
        let mut versions = Vec::new();
        let mut read_dir = tokio::fs::read_dir(&vdir)
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read versions dir: {}", e)))?;
        while let Some(entry) = read_dir
            .next_entry()
            .await
            .map_err(|e| SparkStorageError::io(format!("Failed to read versions entry: {}", e)))?
        {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('v') && name.ends_with(".json") {
                if let Ok(n) = name[1..name.len() - 5].parse::<u32>() {
                    versions.push(n);
                }
            }
        }
        versions.sort();
        Ok(versions)
    }

    /// Load a specific version snapshot.
    pub async fn load_version(&self, app_id: &str, version: u32) -> SparkStorageResult<Spark> {
        validate_storage_segment(app_id, "app_id")?;
        let p = self.version_path(app_id, version);
        let c = tokio::fs::read_to_string(&p).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SparkStorageError::not_found(format!("Version v{} not found", version))
            } else {
                SparkStorageError::io(format!("Failed to read version: {}", e))
            }
        })?;
        serde_json::from_str(&c)
            .map_err(|e| SparkStorageError::parse(format!("Invalid version file: {}", e)))
    }
}

impl SparkStoragePort for SparkStorage {
    fn list_app_ids(&self) -> SparkPortFuture<'_, Vec<String>> {
        Box::pin(async move { self.list_app_ids().await.map_err(map_miniapp_port_error) })
    }

    fn load(&self, app_id: String) -> SparkPortFuture<'_, Spark> {
        Box::pin(async move { self.load(&app_id).await.map_err(map_miniapp_port_error) })
    }

    fn load_meta(&self, app_id: String) -> SparkPortFuture<'_, SparkMeta> {
        Box::pin(async move {
            self.load_meta(&app_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn load_source(&self, app_id: String) -> SparkPortFuture<'_, SparkSource> {
        Box::pin(async move {
            self.load_source_only(&app_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn save(&self, app: Spark) -> SparkPortFuture<'_, ()> {
        Box::pin(async move { self.save(&app).await.map_err(map_miniapp_port_error) })
    }

    fn save_version(&self, app_id: String, version: u32, app: Spark) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            self.save_version(&app_id, version, &app)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn load_app_storage(&self, app_id: String) -> SparkPortFuture<'_, serde_json::Value> {
        Box::pin(async move {
            self.load_app_storage(&app_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn save_app_storage(
        &self,
        app_id: String,
        key: String,
        value: serde_json::Value,
    ) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            self.save_app_storage(&app_id, &key, value)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn load_draft_app(&self, app_id: String, draft_id: String) -> SparkPortFuture<'_, Spark> {
        Box::pin(async move {
            self.load_draft_app(&app_id, &draft_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn load_draft_manifest(
        &self,
        app_id: String,
        draft_id: String,
    ) -> SparkPortFuture<'_, serde_json::Value> {
        Box::pin(async move {
            self.load_draft_manifest(&app_id, &draft_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn save_draft(
        &self,
        app_id: String,
        draft_id: String,
        app: Spark,
        manifest: serde_json::Value,
    ) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            self.save_draft(&app_id, &draft_id, &app, &manifest)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn delete_draft(&self, app_id: String, draft_id: String) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            self.delete_draft(&app_id, &draft_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn load_customization_metadata(
        &self,
        app_id: String,
    ) -> SparkPortFuture<'_, Option<SparkCustomizationMetadata>> {
        Box::pin(async move {
            self.load_customization_metadata(&app_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn save_customization_metadata(
        &self,
        app_id: String,
        metadata: SparkCustomizationMetadata,
    ) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            self.save_customization_metadata(&app_id, &metadata)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn delete(&self, app_id: String) -> SparkPortFuture<'_, ()> {
        Box::pin(async move { self.delete(&app_id).await.map_err(map_miniapp_port_error) })
    }

    fn list_versions(&self, app_id: String) -> SparkPortFuture<'_, Vec<u32>> {
        Box::pin(async move {
            self.list_versions(&app_id)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn load_version(&self, app_id: String, version: u32) -> SparkPortFuture<'_, Spark> {
        Box::pin(async move {
            self.load_version(&app_id, version)
                .await
                .map_err(map_miniapp_port_error)
        })
    }
}

impl crate::ports::MiniAppImportPort for SparkStorage {
    fn read_import_meta_json(&self, source_path: PathBuf) -> SparkPortFuture<'_, String> {
        Box::pin(async move {
            self.read_import_meta_json(&source_path)
                .await
                .map_err(map_miniapp_port_error)
        })
    }

    fn write_import_bundle(
        &self,
        request: SparkImportBundleWriteRequest,
    ) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            self.write_import_bundle(request)
                .await
                .map_err(map_miniapp_port_error)
        })
    }
}

fn map_miniapp_port_error(error: SparkStorageError) -> SparkPortError {
    let kind = match error.kind() {
        SparkStorageErrorKind::NotFound => SparkPortErrorKind::NotFound,
        SparkStorageErrorKind::Validation => SparkPortErrorKind::InvalidInput,
        SparkStorageErrorKind::Deserialization => SparkPortErrorKind::Deserialization,
        SparkStorageErrorKind::Io => SparkPortErrorKind::Io,
        SparkStorageErrorKind::Backend => SparkPortErrorKind::Backend,
    };
    SparkPortError::new(kind, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::customization::{
        SparkCustomizationMetadata, SparkCustomizationOrigin, SparkCustomizationOriginKind,
    };
    use std::fs;
    use std::path::{Path, PathBuf};

    struct TestTempDir {
        path: PathBuf,
    }

    impl TestTempDir {
        fn new(prefix: &str) -> Self {
            let path = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).expect("test root should be created");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[tokio::test]
    async fn storage_port_adapter_preserves_existing_file_lifecycle() {
        let root = TestTempDir::new("openbitfun-Spark-storage-port");
        let miniapps_dir = root.path().join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);
        let port: &dyn SparkStoragePort = &storage;
        let app = sample_app("demo_app");

        port.save(app.clone()).await.unwrap();

        let ids = port.list_app_ids().await.unwrap();
        assert_eq!(ids, vec!["demo_app".to_string()]);

        let meta = port.load_meta("demo_app".to_string()).await.unwrap();
        assert_eq!(meta.name, "Demo");

        let source = port.load_source("demo_app".to_string()).await.unwrap();
        assert_eq!(source.ui_js, "console.log('ui');");

        let loaded = port.load("demo_app".to_string()).await.unwrap();
        assert_eq!(loaded.compiled_html, "<html></html>");

        port.save_app_storage(
            "demo_app".to_string(),
            "answer".to_string(),
            serde_json::json!(42),
        )
        .await
        .unwrap();
        let app_storage = port.load_app_storage("demo_app".to_string()).await.unwrap();
        assert_eq!(app_storage["answer"], 42);

        port.save_version("demo_app".to_string(), 1, app)
            .await
            .unwrap();
        assert_eq!(
            port.list_versions("demo_app".to_string()).await.unwrap(),
            vec![1]
        );
        assert_eq!(
            port.load_version("demo_app".to_string(), 1)
                .await
                .unwrap()
                .id,
            "demo_app"
        );

        port.delete("demo_app".to_string()).await.unwrap();
        assert!(port.list_app_ids().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn concurrent_storage_owners_merge_keys_and_preserve_legacy_json() {
        let root = TestTempDir::new("openbitfun-Spark-storage-concurrency");
        let path = root.path().join("storage.json");
        fs::write(&path, r#"{"legacy":{"nested":[1,true,null]}}"#).unwrap();
        let mut writes = Vec::new();
        for index in 0..24 {
            let path = path.clone();
            writes.push(tokio::spawn(async move {
                let key = format!("key-{index}");
                let value = serde_json::json!([index, {"unicode": "茶", "bool": false}, null]);
                if index % 2 == 0 {
                    // Worker path.
                    update_storage_file(&path, &key, value).await.unwrap();
                } else {
                    // The blocking UI RPC path.
                    tokio::task::spawn_blocking(move || {
                        update_storage_file_sync(&path, &key, Some(value))
                    })
                    .await
                    .unwrap()
                    .unwrap();
                }
            }));
        }
        // An unlocked reader must never see a missing, partial or reset object.
        for _ in 0..24 {
            let map = read_storage_file(&path).await.unwrap();
            assert_eq!(map["legacy"], serde_json::json!({"nested":[1,true,null]}));
        }
        for task in writes {
            task.await.unwrap();
        }
        let value = read_storage_file(&path).await.unwrap();
        assert_eq!(value.as_object().unwrap().len(), 25);
        for index in 0..24 {
            assert_eq!(
                value[format!("key-{index}")],
                serde_json::json!([index, {"unicode":"茶","bool":false}, null])
            );
        }
    }

    #[tokio::test]
    async fn storage_round_trips_json_null_and_distinguishes_deletion() {
        let root = TestTempDir::new("spark-storage-values");
        let path = root.path().join(STORAGE_JSON);
        assert_eq!(
            read_storage_file(&path).await.unwrap(),
            serde_json::json!({})
        );
        update_storage_file(&path, "literal", serde_json::Value::Null)
            .await
            .unwrap();
        update_storage_file_sync(&path, "drop", Some(serde_json::json!(false))).unwrap();
        update_storage_file_sync(&path, "drop", None).unwrap();
        assert_eq!(
            read_storage_file(&path).await.unwrap(),
            serde_json::json!({"literal": null})
        );
    }

    #[tokio::test]
    async fn invalid_storage_is_reported_without_overwriting_original_bytes() {
        let root = TestTempDir::new("openbitfun-Spark-storage-corrupt");
        let path = root.path().join("storage.json");
        for source in ["", "   ", "{partial", "[1,2]", "null", "42", r#""text""#] {
            fs::write(&path, source).unwrap();
            assert_eq!(
                read_storage_file(&path).await.unwrap_err().kind(),
                SparkStorageErrorKind::Deserialization
            );
            assert_eq!(
                update_storage_file(&path, "new", serde_json::json!(1))
                    .await
                    .unwrap_err()
                    .kind(),
                SparkStorageErrorKind::Deserialization
            );
            assert!(update_storage_file_sync(&path, "old", None).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), source);
        }
    }

    #[tokio::test]
    async fn storage_adapter_uses_product_domain_layout_contract() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-layout-port-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir.clone());
        let app = sample_app("layout_app");
        let layout = SparkStorageLayout::new(&miniapps_dir, "layout_app");

        storage.save(&app).await.unwrap();
        assert!(layout.storage_path().is_file());
        assert_eq!(
            fs::read_to_string(layout.storage_path()).unwrap(),
            "{}".to_string()
        );
        storage
            .save_app_storage("layout_app", "answer", serde_json::json!(42))
            .await
            .unwrap();
        storage.save_version("layout_app", 7, &app).await.unwrap();

        assert!(layout.app_dir().is_dir());
        assert!(layout.meta_path().is_file());
        assert!(layout.compiled_path().is_file());
        assert!(layout.package_json_path().is_file());
        assert!(layout.source_file_path(INDEX_HTML).is_file());
        assert!(layout.source_file_path(STYLE_CSS).is_file());
        assert!(layout.source_file_path(UI_JS).is_file());
        assert!(layout.source_file_path(WORKER_JS).is_file());
        assert!(layout.source_file_path(ESM_DEPS_JSON).is_file());
        assert!(layout.version_path(7).is_file());
    }

    #[tokio::test]
    async fn import_bundle_io_preserves_copy_and_fallback_contract() {
        let root = TestTempDir::new("openbitfun-Spark-import-bundle-io");
        let miniapps_dir = root.path().join("miniapps");
        let import_root = root.path().join("import-source");
        let import_source_dir = import_root.join("source");
        fs::create_dir_all(&import_source_dir).unwrap();

        let template_app = sample_app("template-id");
        let meta_json = serde_json::to_string_pretty(&SparkMeta::from(&template_app)).unwrap();
        fs::write(import_root.join(META_JSON), &meta_json).unwrap();
        fs::write(import_source_dir.join(INDEX_HTML), "<div id=\"app\"></div>").unwrap();
        fs::write(import_source_dir.join(STYLE_CSS), "body { color: blue; }").unwrap();
        fs::write(
            import_source_dir.join(UI_JS),
            "document.getElementById('app').textContent = 'imported';",
        )
        .unwrap();
        fs::write(import_source_dir.join(WORKER_JS), "").unwrap();

        let storage = SparkStorage::new(miniapps_dir.clone());
        let read_meta = storage.read_import_meta_json(&import_root).await.unwrap();
        assert_eq!(read_meta, meta_json);

        storage
            .write_import_bundle(SparkImportBundleWriteRequest {
                source_path: import_root,
                app_id: "imported-app".to_string(),
                meta_json,
                esm_dependencies_json: "[]".to_string(),
                package_json: "{\"name\":\"Spark-imported-app\"}".to_string(),
                storage_json: "{}".to_string(),
                compiled_html: "<html>placeholder</html>".to_string(),
            })
            .await
            .unwrap();

        let layout = SparkStorageLayout::new(&miniapps_dir, "imported-app");
        assert_eq!(
            fs::read_to_string(layout.source_file_path(STYLE_CSS)).unwrap(),
            "body { color: blue; }"
        );
        assert_eq!(
            fs::read_to_string(layout.source_file_path(ESM_DEPS_JSON)).unwrap(),
            "[]"
        );
        assert_eq!(
            fs::read_to_string(layout.package_json_path()).unwrap(),
            "{\"name\":\"Spark-imported-app\"}"
        );
        assert_eq!(fs::read_to_string(layout.storage_path()).unwrap(), "{}");
        assert_eq!(
            fs::read_to_string(layout.compiled_path()).unwrap(),
            "<html>placeholder</html>"
        );
    }

    #[tokio::test]
    async fn saving_app_files_preserves_existing_storage_json() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-storage-preserve-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);
        let app = sample_app("storage_app");

        storage.save(&app).await.unwrap();
        storage
            .save_app_storage("storage_app", "answer", serde_json::json!(42))
            .await
            .unwrap();
        storage.save(&app).await.unwrap();

        assert_eq!(
            storage
                .load_app_storage("storage_app")
                .await
                .unwrap()
                .get("answer"),
            Some(&serde_json::json!(42))
        );
    }

    #[tokio::test]
    async fn draft_storage_is_hidden_and_isolated_from_active_storage() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-draft-storage-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);
        let app = sample_app("demo_app");

        storage.save(&app).await.unwrap();
        storage
            .save_app_storage("demo_app", "answer", serde_json::json!(42))
            .await
            .unwrap();
        storage
            .save_draft_storage("demo_app", "draft_one", "answer", serde_json::json!(7))
            .await
            .unwrap();

        assert_eq!(
            storage
                .load_app_storage("demo_app")
                .await
                .unwrap()
                .get("answer"),
            Some(&serde_json::json!(42))
        );
        assert_eq!(
            storage
                .load_draft_storage("demo_app", "draft_one")
                .await
                .unwrap()
                .get("answer"),
            Some(&serde_json::json!(7))
        );
        assert_eq!(storage.list_app_ids().await.unwrap(), vec!["demo_app"]);

        let draft_dir = storage.app_drafts_dir("demo_app");
        assert!(draft_dir.exists());
        storage.delete("demo_app").await.unwrap();
        assert!(!draft_dir.exists());
    }

    #[tokio::test]
    async fn mark_stale_drafts_moves_sandboxes_off_the_active_read_path() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-stale-drafts-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);
        let app = sample_app("demo_app");

        storage.save(&app).await.unwrap();
        storage
            .save_draft_storage("demo_app", "stale_draft", "answer", serde_json::json!(7))
            .await
            .unwrap();

        assert!(storage.drafts_root().exists());
        let cleanup_targets = storage.mark_stale_drafts_for_cleanup().await.unwrap();

        assert_eq!(cleanup_targets.len(), 1);
        assert!(cleanup_targets[0].exists());
        assert!(storage.cleanup_marker_path(&cleanup_targets[0]).exists());
        assert!(!storage.drafts_root().exists());
        assert!(storage.load("demo_app").await.is_ok());
        assert_eq!(
            storage
                .load_draft_storage("demo_app", "stale_draft")
                .await
                .unwrap(),
            serde_json::json!({})
        );
    }

    #[tokio::test]
    async fn draft_reads_skip_marked_active_root() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-marked-draft-read-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);

        storage
            .save_draft_storage("demo_app", "stale_draft", "answer", serde_json::json!(7))
            .await
            .unwrap();
        storage
            .write_cleanup_marker(&storage.drafts_root())
            .await
            .unwrap();

        let error = storage
            .load_draft_storage("demo_app", "stale_draft")
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            SparkStorageError {
                kind: SparkStorageErrorKind::NotFound,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn cleanup_marked_drafts_removes_quarantined_sandboxes_later() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-clean-marked-drafts-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);

        storage
            .save_draft_storage("demo_app", "stale_draft", "answer", serde_json::json!(7))
            .await
            .unwrap();
        let cleanup_targets = storage.mark_stale_drafts_for_cleanup().await.unwrap();
        let cleanup_root = cleanup_targets[0].clone();

        storage
            .cleanup_marked_drafts(cleanup_targets)
            .await
            .unwrap();

        assert!(!cleanup_root.exists());
        assert!(!storage.drafts_root().exists());
    }

    #[tokio::test]
    async fn saving_new_draft_isolates_marked_active_root_first() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-marked-draft-write-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);

        storage
            .save_draft_storage("demo_app", "stale_draft", "answer", serde_json::json!(7))
            .await
            .unwrap();
        storage
            .write_cleanup_marker(&storage.drafts_root())
            .await
            .unwrap();

        storage
            .save_draft_storage("demo_app", "fresh_draft", "answer", serde_json::json!(9))
            .await
            .unwrap();

        assert_eq!(
            storage
                .load_draft_storage("demo_app", "fresh_draft")
                .await
                .unwrap()
                .get("answer"),
            Some(&serde_json::json!(9))
        );
        assert!(!storage.cleanup_marker_path(&storage.drafts_root()).exists());
    }

    #[tokio::test]
    async fn customization_metadata_roundtrips() {
        let root = std::env::temp_dir().join(format!(
            "openbitfun-Spark-customization-meta-{}",
            uuid::Uuid::new_v4()
        ));
        let miniapps_dir = root.join("miniapps");
        let storage = SparkStorage::new(miniapps_dir);
        let app = sample_app("builtin-demo");
        storage.save(&app).await.unwrap();

        let metadata = SparkCustomizationMetadata {
            origin: SparkCustomizationOrigin {
                kind: SparkCustomizationOriginKind::Builtin,
                builtin_id: Some("builtin-demo".to_string()),
                builtin_version: Some(3),
            },
            local_override: true,
            last_applied_draft_id: Some("draft_one".to_string()),
            available_builtin_update: None,
            declined_builtin_updates: Vec::new(),
            updated_at: 123,
        };

        storage
            .save_customization_metadata("builtin-demo", &metadata)
            .await
            .unwrap();

        assert_eq!(
            storage
                .load_customization_metadata("builtin-demo")
                .await
                .unwrap(),
            Some(metadata)
        );
    }

    #[tokio::test]
    async fn chrome_survives_disk_draft_version_and_legacy_roundtrips() {
        let root = TestTempDir::new("openbitfun-Spark-chrome");
        let storage = SparkStorage::new(root.path().join("miniapps"));
        let mut app = sample_app("chrome-app");
        storage.save(&app).await.unwrap();
        assert!(storage.load(&app.id).await.unwrap().chrome.is_none());
        app.chrome = Some(
            serde_json::from_value(
                serde_json::json!({"titlebar":{"title":"Window", "showIcon":false}}),
            )
            .unwrap(),
        );
        storage.save(&app).await.unwrap();
        storage
            .save_draft(&app.id, "draft", &app, &serde_json::json!({}))
            .await
            .unwrap();
        storage.save_version(&app.id, 1, &app).await.unwrap();
        assert_eq!(storage.load(&app.id).await.unwrap().chrome, app.chrome);
        assert_eq!(
            storage
                .load_draft_app(&app.id, "draft")
                .await
                .unwrap()
                .chrome,
            app.chrome
        );
        assert_eq!(
            storage.load_version(&app.id, 1).await.unwrap().chrome,
            app.chrome
        );
        let original = fs::read(storage.meta_path(&app.id)).unwrap();
        app.chrome.as_mut().unwrap().titlebar.surface = "invalid-css".into();
        assert!(storage.save(&app).await.is_err());
        assert_eq!(fs::read(storage.meta_path(&app.id)).unwrap(), original);
    }

    fn sample_app(id: &str) -> Spark {
        Spark {
            chrome: None,
            id: id.to_string(),
            name: "Demo".to_string(),
            description: "Demo app".to_string(),
            icon: "sparkles".to_string(),
            category: "tools".to_string(),
            tags: vec!["demo".to_string()],
            version: 1,
            created_at: 1,
            updated_at: 2,
            source: SparkSource {
                html: "<div id=\"app\"></div>".to_string(),
                css: "body {}".to_string(),
                ui_js: "console.log('ui');".to_string(),
                esm_dependencies: Vec::new(),
                worker_js: "export default {};".to_string(),
                npm_dependencies: vec![NpmDep {
                    name: "lodash".to_string(),
                    version: "^4.17.21".to_string(),
                }],
            },
            compiled_html: "<html></html>".to_string(),
            permissions: Default::default(),
            ai_context: None,
            runtime: Default::default(),
            runtime_profile: Default::default(),
            i18n: None,
            display_name: None,
            spark_surfaces: None,
        }
    }

    #[tokio::test]
    async fn security_rejects_path_traversal_in_app_id_draft_id_and_cleanup_targets() {
        let root = TestTempDir::new("openbitfun-Spark-traversal");
        let miniapps_dir = root.path().join("miniapps");
        let victim_dir = root.path().join("victim");
        fs::create_dir_all(&miniapps_dir).unwrap();
        fs::create_dir_all(&victim_dir).unwrap();
        fs::write(victim_dir.join(DRAFTS_CLEANUP_MARKER), "keep").unwrap();
        let storage = SparkStorage::new(miniapps_dir.clone());

        for bad_id in [
            "..",
            "../victim",
            "a/b",
            "a\\b",
            ".hidden",
            "C:evil",
            "bad.",
            "CON",
            "nul",
            "PRN.txt",
            "COM1",
            "lpt9",
        ] {
            assert_eq!(
                storage.load(bad_id).await.unwrap_err().kind(),
                SparkStorageErrorKind::Validation,
                "load should reject '{bad_id}'"
            );
            assert_eq!(
                storage.delete(bad_id).await.unwrap_err().kind(),
                SparkStorageErrorKind::Validation,
                "delete should reject '{bad_id}'"
            );
            assert_eq!(
                storage.delete_draft("demo_app", bad_id).await.unwrap_err().kind(),
                SparkStorageErrorKind::Validation,
                "delete_draft should reject draft_id '{bad_id}'"
            );
            assert_eq!(
                storage.load_app_storage(bad_id).await.unwrap_err().kind(),
                SparkStorageErrorKind::Validation,
                "load_app_storage should reject '{bad_id}'"
            );
        }
        assert!(victim_dir.exists());

        let escaped = miniapps_dir.join("..").join("victim");
        storage.cleanup_marked_drafts(vec![escaped]).await.unwrap();
        assert!(victim_dir.exists());
    }
}
