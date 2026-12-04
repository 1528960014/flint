//! Bounded local Character Pack (scene-graph) IO. Hosts provide destination roots.
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Cursor, Read},
    path::{Component, Path, PathBuf},
};

const MANIFEST_LIMIT: u64 = 512 * 1024;
const ASSET_LIMIT: u64 = 8 * 1024 * 1024;
const ARCHIVE_LIMIT: u64 = 64 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 2048;
const MAX_PACKAGES: usize = 64;
const RECEIPT: &str = ".flint-character-pack-import.json";

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterPack {
    pub id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub source: String,
    pub package_path: String,
    pub character_count: u32,
    pub states: Vec<String>,
    pub has_textures: bool,
    pub encoding: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    schema_version: u32,
    source_key: String,
    fingerprint: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    format_version: u32,
    id: String,
    display_name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default = "default_encoding")]
    encoding: String,
    #[serde(default)]
    states: Vec<String>,
    #[serde(default)]
    has_textures: bool,
    #[serde(default)]
    character_count: u32,
    #[serde(default)]
    characters: Vec<serde_json::Value>,
}

fn default_encoding() -> String {
    "deflate-raw".into()
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn source_key(path: &Path) -> Result<String> {
    let canonical = dunce::canonicalize(path).map_err(|e| e.to_string())?;
    let identity = canonical.to_string_lossy().into_owned();
    #[cfg(windows)]
    let identity = identity.to_lowercase();
    Ok(hash(identity.as_bytes()))
}

fn sanitize_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "custom-pack".into()
    } else {
        trimmed.into()
    }
}

fn relative_resource(value: &str) -> Result<PathBuf> {
    if value.contains(':') || value.contains('\\') {
        return Err("Invalid character pack resource path".into());
    }
    let path = PathBuf::from(value);
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Character pack resource must stay inside its package".into());
    }
    Ok(path)
}

fn is_allowed_pack_file(rel: &Path) -> bool {
    let s = rel.to_string_lossy();
    if s == "manifest.json" {
        return true;
    }
    let mut comps = rel.components();
    let Some(Component::Normal(first)) = comps.next() else {
        return false;
    };
    let first = first.to_string_lossy();
    let ext = rel
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match first.as_ref() {
        "anims" => ext == "deflate" || ext == "json",
        "textures" => matches!(ext.as_str(), "webp" | "png" | "jpg" | "jpeg" | "svg"),
        _ => false,
    }
}

fn read_bounded(reader: impl Read, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("Character pack resource exceeds its size limit".into());
    }
    Ok(bytes)
}

fn read_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err("Character pack resource must be a regular file".into());
    }
    read_bounded(fs::File::open(path).map_err(|e| e.to_string())?, limit)
}

fn parse_manifest(bytes: &[u8]) -> Result<RawManifest> {
    let parsed: RawManifest = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    if parsed.format_version != 1 {
        return Err(format!(
            "Unsupported character pack formatVersion: {}",
            parsed.format_version
        ));
    }
    if parsed.encoding != "deflate-raw" && parsed.encoding != "json" {
        return Err(format!(
            "Unsupported character pack encoding: {}",
            parsed.encoding
        ));
    }
    let count = if parsed.character_count > 0 {
        parsed.character_count
    } else {
        parsed.characters.len() as u32
    };
    if count == 0 {
        return Err("Character pack contains no characters".into());
    }
    Ok(RawManifest {
        character_count: count,
        ..parsed
    })
}

fn dto_from_dir(dir: &Path, source: &str) -> Result<CharacterPack> {
    let manifest_bytes = read_file(&dir.join("manifest.json"), MANIFEST_LIMIT)?;
    let parsed = parse_manifest(&manifest_bytes)?;
    let display_name = if parsed.display_name.trim().is_empty() {
        parsed.id.clone()
    } else {
        parsed.display_name.trim().to_string()
    };
    let description = parsed
        .description
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty());
    Ok(CharacterPack {
        id: sanitize_id(&parsed.id),
        display_name,
        description,
        source: source.into(),
        package_path: dir.to_string_lossy().into_owned(),
        character_count: parsed.character_count,
        states: parsed.states,
        has_textures: parsed.has_textures,
        encoding: parsed.encoding,
    })
}

fn directories(root: &Path) -> Result<Vec<PathBuf>> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut paths = Vec::new();
    for (index, entry) in fs::read_dir(root).map_err(|e| e.to_string())?.enumerate() {
        if index >= 4096 {
            return Err("Character pack directory entry limit reached".into());
        }
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            paths.push(entry.path());
        }
    }
    paths.sort();
    Ok(paths)
}

/// Scan managed user character pack directories.
pub fn list(root: &Path) -> Vec<CharacterPack> {
    let Ok(dirs) = directories(root) else {
        return Vec::new();
    };
    let mut packs = Vec::new();
    for dir in dirs {
        if !dir.join("manifest.json").is_file() {
            continue;
        }
        if let Ok(dto) = dto_from_dir(&dir, "user") {
            packs.push(dto);
        }
    }
    packs.sort_by(|a, b| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()));
    packs
}

fn collect_dir_files(
    root: &Path,
    current: &Path,
    out: &mut Vec<(PathBuf, Vec<u8>)>,
    total: &mut u64,
) -> Result<()> {
    for entry in fs::read_dir(current).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Err("Symlinks are not allowed in character packs".into());
        }
        if meta.is_dir() {
            collect_dir_files(root, &path, out, total)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_path_buf();
            if !is_allowed_pack_file(&rel) {
                continue;
            }
            if out.len() >= MAX_ARCHIVE_ENTRIES {
                return Err("Character pack has too many files".into());
            }
            let bytes = read_file(&path, ASSET_LIMIT)?;
            *total += bytes.len() as u64;
            if *total > ARCHIVE_LIMIT {
                return Err("Character pack exceeds size limit".into());
            }
            out.push((rel, bytes));
        }
    }
    Ok(())
}

fn load_source_files(source: &Path) -> Result<(Vec<(PathBuf, Vec<u8>)>, String)> {
    let mut files = Vec::new();
    let mut total_bytes: u64 = 0;

    if source.is_dir() {
        let canonical = dunce::canonicalize(source).map_err(|e| e.to_string())?;
        collect_dir_files(&canonical, &canonical, &mut files, &mut total_bytes)?;
    } else {
        let archive_bytes = read_file(source, ARCHIVE_LIMIT)?;
        let mut archive =
            zip::ZipArchive::new(Cursor::new(archive_bytes)).map_err(|e| e.to_string())?;
        if archive.len() > MAX_ARCHIVE_ENTRIES {
            return Err("Character pack archive has too many entries".into());
        }
        let mut manifest_prefix: Option<PathBuf> = None;
        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|e| e.to_string())?;
            if entry.is_dir() {
                continue;
            }
            let rel = relative_resource(entry.name())?;
            if rel.file_name().is_some_and(|n| n == "manifest.json") {
                if manifest_prefix.is_some() {
                    return Err(
                        "Character pack archive must contain exactly one manifest.json".into(),
                    );
                }
                manifest_prefix = Some(rel.parent().unwrap_or(Path::new("")).to_path_buf());
            }
        }
        let prefix = manifest_prefix.ok_or("Character pack archive is missing manifest.json")?;
        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|e| e.to_string())?;
            if entry.is_dir() {
                continue;
            }
            let raw_rel = relative_resource(entry.name())?;
            let Ok(stripped) = raw_rel.strip_prefix(&prefix) else {
                continue;
            };
            let rel = stripped.to_path_buf();
            if !is_allowed_pack_file(&rel) {
                continue;
            }
            let bytes = read_bounded(entry, ASSET_LIMIT)?;
            total_bytes += bytes.len() as u64;
            if total_bytes > ARCHIVE_LIMIT {
                return Err("Character pack exceeds size limit".into());
            }
            files.push((rel, bytes));
        }
    }

    files.sort_by(|a, b| a.0.cmp(&b.0));
    let manifest_bytes = files
        .iter()
        .find(|(p, _)| p == Path::new("manifest.json"))
        .map(|(_, b)| b.as_slice())
        .ok_or("Character pack is missing manifest.json")?;
    let _ = parse_manifest(manifest_bytes)?;

    let mut digest = Sha256::new();
    for (rel, bytes) in &files {
        digest.update(rel.to_string_lossy().as_bytes());
        digest.update((bytes.len() as u64).to_le_bytes());
        digest.update(bytes);
    }
    Ok((files, format!("{:x}", digest.finalize())))
}

/// Validate and import a character pack (.zip or directory) into `root`.
pub fn import(root: &Path, source: &Path) -> Result<CharacterPack> {
    let (files, fingerprint) = load_source_files(source)?;
    let key = source_key(source)?;

    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let root = dunce::canonicalize(root).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".import.lock"))
        .map_err(|e| e.to_string())?;
    FileExt::lock_exclusive(&lock).map_err(|e| e.to_string())?;

    let installed = directories(&root)?;
    for dir in &installed {
        if dir.join(RECEIPT).is_file() {
            if let Ok(bytes) = read_file(&dir.join(RECEIPT), MANIFEST_LIMIT) {
                if let Ok(receipt) = serde_json::from_slice::<Receipt>(&bytes) {
                    if receipt.schema_version == 2 && receipt.fingerprint == fingerprint {
                        if let Ok(dto) = dto_from_dir(dir, "user") {
                            return Ok(dto);
                        }
                    }
                }
            }
        }
    }
    if installed.len() >= MAX_PACKAGES {
        return Err("Character pack limit reached".into());
    }

    let staging = root.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
    let destination = root.join(format!("pack-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;

    let publish = (|| {
        for (rel, bytes) in &files {
            let dest = staging.join(rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&dest, bytes).map_err(|e| e.to_string())?;
        }
        let receipt = Receipt {
            schema_version: 2,
            source_key: key,
            fingerprint,
        };
        fs::write(
            staging.join(RECEIPT),
            serde_json::to_vec(&receipt).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        let _ = dto_from_dir(&staging, "user")?;
        fs::rename(&staging, &destination).map_err(|e| e.to_string())?;
        dto_from_dir(&destination, "user")
    })();

    if publish.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    publish
}

/// Safely remove an installed user character pack directory inside `root`.
pub fn delete(root: &Path, package_path: &Path) -> Result<()> {
    let canonical_root = dunce::canonicalize(root).map_err(|e| e.to_string())?;
    let canonical_pkg = dunce::canonicalize(package_path).map_err(|e| e.to_string())?;
    if !canonical_pkg.starts_with(&canonical_root) || canonical_pkg == canonical_root {
        return Err("Refused to delete character pack outside managed directory".into());
    }
    if canonical_pkg.parent() != Some(canonical_root.as_path()) {
        return Err("Character pack path must be a direct child of the managed directory".into());
    }
    fs::remove_dir_all(&canonical_pkg).map_err(|e| e.to_string())
}

/// Safely read a single asset inside an installed user character pack.
pub fn read_asset(root: &Path, package_path: &Path, relative_path: &str) -> Result<Vec<u8>> {
    let canonical_root = dunce::canonicalize(root).map_err(|e| e.to_string())?;
    let canonical_pkg = dunce::canonicalize(package_path).map_err(|e| e.to_string())?;
    if !canonical_pkg.starts_with(&canonical_root) || canonical_pkg == canonical_root {
        return Err("Refused to read character pack outside managed directory".into());
    }
    let rel = relative_resource(relative_path)?;
    if !is_allowed_pack_file(&rel) {
        return Err("Refused to read unsupported character pack asset".into());
    }
    let target = dunce::canonicalize(canonical_pkg.join(&rel)).map_err(|e| e.to_string())?;
    if !target.starts_with(&canonical_pkg) {
        return Err("Character pack asset escapes its package".into());
    }
    read_file(&target, ASSET_LIMIT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_sample_pack(dir: &Path, id: &str) {
        fs::create_dir_all(dir.join("anims/char00")).unwrap();
        let manifest = serde_json::json!({
            "formatVersion": 1,
            "id": id,
            "displayName": "Sample Pack",
            "description": "Test vector pack",
            "encoding": "json",
            "states": ["idle"],
            "hasTextures": false,
            "characterCount": 1,
            "characters": [{"index": 0, "accent": "#FF8844", "variants": {"idle": [0]}}]
        });
        fs::write(
            dir.join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("anims/char00/idle-0.json"),
            br#"{"duration":4,"vb":[0,0,100,100],"nodes":[]}"#,
        )
        .unwrap();
    }

    #[test]
    fn imports_directory_reads_assets_and_deletes() {
        let temp = tempfile::tempdir().unwrap();
        let src = temp.path().join("src-pack");
        let root = temp.path().join("installed");
        write_sample_pack(&src, "sample");

        let pkg = import(&root, &src).unwrap();
        assert_eq!(pkg.id, "sample");
        assert_eq!(pkg.character_count, 1);

        let listed = list(&root);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "sample");

        let anim =
            read_asset(&root, Path::new(&pkg.package_path), "anims/char00/idle-0.json").unwrap();
        assert!(String::from_utf8_lossy(&anim).contains("\"duration\":4"));
        assert!(read_asset(&root, Path::new(&pkg.package_path), "../secret.txt").is_err());

        delete(&root, Path::new(&pkg.package_path)).unwrap();
        assert!(list(&root).is_empty());
    }

    #[test]
    fn imports_zip_archive() {
        let temp = tempfile::tempdir().unwrap();
        let zip_path = temp.path().join("pack.zip");
        let root = temp.path().join("installed");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("manifest.json", opts).unwrap();
            zw.write_all(br##"{"formatVersion":1,"id":"zipped","displayName":"Zipped","encoding":"deflate-raw","states":["idle"],"hasTextures":false,"characterCount":1,"characters":[{"index":0,"accent":"#123456","variants":{"idle":[0]}}]}"##).unwrap();
            zw.start_file("anims/char00/idle-0.json.deflate", opts)
                .unwrap();
            zw.write_all(&[1, 2, 3, 4]).unwrap();
            zw.finish().unwrap();
        }
        let pkg = import(&root, &zip_path).unwrap();
        assert_eq!(pkg.id, "zipped");
        assert_eq!(pkg.encoding, "deflate-raw");
    }
}
