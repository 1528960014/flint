//! Bounded parallel text reads, without interpreting shell syntax.

use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

pub const NAME: &str = "read_files";
const MAX_FILES: usize = 8;
const MAX_BYTES: usize = 4096;
const CONCURRENCY: usize = 4;

pub fn spec() -> Value {
    json!({
        "type": "function", "name": NAME,
        "description": "Read independent UTF-8 file prefixes in parallel without running Bash. Results stay in the given order. Use workspace-relative paths; links, directories, and binary files are not supported. Use bash for ranges or other reads.",
        "parameters": {
            "type": "object", "additionalProperties": false,
            "required": ["paths", "description"],
            "properties": {
                "paths": {"type":"array", "minItems":1, "maxItems":MAX_FILES,
                          "items":{"type":"string", "maxLength":1024}},
                "description": {"type":"string", "minLength":1, "maxLength":160,
                                "description":"Briefly explain what you are reading and why."}
            }
        }
    })
}

pub fn parse(args: &Value) -> Result<Vec<String>, &'static str> {
    let paths = args
        .get("paths")
        .and_then(Value::as_array)
        .filter(|paths| (1..=MAX_FILES).contains(&paths.len()))
        .ok_or("read_files: paths must contain 1–8 workspace-relative paths")?;
    if !args
        .get("description")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty() && s.chars().take(161).count() <= 160)
    {
        return Err("read_files: provide a short description (up to 160 characters)");
    }
    paths
        .iter()
        .map(|value| {
            let s = value
                .as_str()
                .ok_or("read_files: every path must be a string")?;
            if s.len() > 4096
                || s.chars().any(char::is_control)
                || s.contains(':')
                || s.contains('\\')
                || s.split('/')
                    .any(|part| part.is_empty() || part == "." || part == ".." || reserved(part))
            {
                return Err(
                    "read_files: use relative paths with '/' and no parent or device components",
                );
            }
            Ok(s.to_owned())
        })
        .collect()
}

pub(crate) fn reserved(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    part.ends_with(['.', ' '])
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
}

pub async fn run(
    root: PathBuf,
    paths: Vec<String>,
    cancel: &CancellationToken,
) -> Option<Value> {
    let root = tokio::select! {
        biased;
        _ = cancel.cancelled() => return None,
        result = tokio::task::spawn_blocking(move || Root::open(&root)) => match result {
            Ok(Ok(root)) => Arc::new(root),
            _ => return Some(json!({"error":"Cannot open the workspace directory"})),
        },
    };
    let reads = stream::iter(paths.into_iter().map(|path| {
        let root = Arc::clone(&root);
        async move {
            let result = tokio::task::spawn_blocking(move || read_one(&root, path)).await;
            result.unwrap_or_else(|_| json!({"error":"File reader stopped unexpectedly"}))
        }
    }))
    .buffered(CONCURRENCY)
    .collect::<Vec<_>>();
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        rows = reads => Some(json!({"files":rows})),
    }
}

fn read_one(root: &Root, path: String) -> Value {
    let result = (|| -> io::Result<(String, bool)> {
        let file = root.file(Path::new(&path))?;
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a regular file",
            ));
        }
        let mut bytes = Vec::new();
        file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes)?;
        let truncated = bytes.len() > MAX_BYTES;
        bytes.truncate(MAX_BYTES);
        if bytes.contains(&0) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "not UTF-8 text"));
        }
        if let Err(err) = std::str::from_utf8(&bytes) {
            if !truncated || err.error_len().is_some() {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "not UTF-8 text"));
            }
            bytes.truncate(err.valid_up_to());
        }
        Ok((
            String::from_utf8(bytes).map_err(io::Error::other)?,
            truncated,
        ))
    })();
    match result {
        Ok((text, truncated)) => json!({"path":path,"text":text,"truncated":truncated}),
        Err(err) => json!({"path":path,"error":err.to_string()}),
    }
}

#[cfg(unix)]
pub(crate) struct Root(File);

#[cfg(unix)]
impl Root {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY)
            .open(path)
            .map(Self)
    }

    pub(crate) fn open_no_follow(path: &Path) -> io::Result<Self> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(path)
            .map(Self)
    }

    pub(crate) fn file(&self, path: &Path) -> io::Result<File> {
        use std::os::unix::{
            ffi::OsStrExt,
            io::{AsRawFd, FromRawFd},
        };
        let mut directory = self.0.try_clone()?;
        let mut parts = path.components().peekable();
        while let Some(part) = parts.next() {
            let std::path::Component::Normal(name) = part else {
                return Err(io::Error::from(io::ErrorKind::InvalidInput));
            };
            let name = std::ffi::CString::new(name.as_bytes()).map_err(io::Error::other)?;
            let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
            if parts.peek().is_some() {
                flags |= libc::O_DIRECTORY;
            }
            // SAFETY: the directory fd and NUL-terminated name are live during the call.
            let fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: openat returned a new owned descriptor.
            directory = unsafe { File::from_raw_fd(fd) };
        }
        Ok(directory)
    }
}

#[cfg(windows)]
pub(crate) struct Root(PathBuf);

#[cfg(windows)]
impl Root {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        let path = std::fs::canonicalize(path)?;
        if !path.is_dir() {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        Ok(Self(path))
    }

    pub(crate) fn file(&self, path: &Path) -> io::Result<File> {
        self.open_entry(path, false)
    }

    pub(crate) fn open_entry(&self, path: &Path, allow_dir: bool) -> io::Result<File> {
        use std::os::windows::{
            ffi::OsStringExt,
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            GetFinalPathNameByHandleW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        let mut resolved = self.0.clone();
        for part in path.components() {
            let std::path::Component::Normal(name) = part else {
                return Err(io::Error::from(io::ErrorKind::InvalidInput));
            };
            resolved.push(name);
            let meta = std::fs::symlink_metadata(&resolved)?;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "links are not supported",
                ));
            }
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        if allow_dir {
            // Keep a verified directory pinned against replacement during enumeration.
            options
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
        }
        let file = options.open(&resolved)?;
        let meta = file.metadata()?;
        if !(meta.is_file() || allow_dir && meta.is_dir())
            || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a regular file",
            ));
        }
        // Check the opened handle before reading, including if a parent was swapped after validation.
        let mut name = vec![0u16; 32768];
        // SAFETY: the file handle and buffer are valid, and the capacity is passed in UTF-16 units.
        let count = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                name.as_mut_ptr(),
                name.len() as u32,
                0,
            )
        };
        if count == 0 || count as usize >= name.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cannot verify opened file path",
            ));
        }
        let actual = PathBuf::from(std::ffi::OsString::from_wide(&name[..count as usize]));
        if !windows_paths_match_ignoring_case(&actual, &resolved) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "opened file does not match the requested path",
            ));
        }
        Ok(file)
    }
}

#[cfg(windows)]
fn windows_paths_match_ignoring_case(actual: &Path, expected: &Path) -> bool {
    let mut a_parts = actual.components();
    let mut e_parts = expected.components();
    loop {
        match (a_parts.next(), e_parts.next()) {
            (None, None) => return true,
            (Some(a), Some(e)) => {
                if !a
                    .as_os_str()
                    .to_string_lossy()
                    .to_uppercase()
                    .eq(&e.as_os_str().to_string_lossy().to_uppercase())
                {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_relative_paths_before_reads() {
        for path in [
            "/tmp/x", "../x", "a/../x", "C:x", "a//b", "NUL.txt", "x/COM1", "x.",
        ] {
            assert!(
                parse(&json!({"paths":[path],"description":"Read"})).is_err(),
                "{path}"
            );
        }
        assert_eq!(
            parse(&json!({"paths":["src/a.rs"],"description":"Read"})).unwrap(),
            ["src/a.rs"]
        );
    }

    #[tokio::test]
    async fn preserves_order_and_bounds_even_with_partial_failures() {
        let root = tempfile::tempdir().unwrap();
        let long = format!("{}中文", "a".repeat(MAX_BYTES - 1));
        std::fs::write(root.path().join("long"), long).unwrap();
        std::fs::write(root.path().join("short"), "sample").unwrap();
        std::fs::write(root.path().join("binary"), [0u8, 1]).unwrap();
        let cancel = CancellationToken::new();
        let paths = ["long", "missing", "short", "binary"]
            .map(str::to_owned)
            .to_vec();
        let result = run(root.path().to_path_buf(), paths.clone(), &cancel)
            .await
            .unwrap();
        let rows = result["files"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .map(|r| r["path"].as_str().unwrap())
                .collect::<Vec<_>>(),
            paths
        );
        assert_eq!(rows[0]["truncated"], true);
        assert_eq!(rows[0]["text"].as_str().unwrap().len(), MAX_BYTES - 1);
        assert!(rows[1]["error"].is_string());
        assert_eq!(rows[2]["text"], "sample");
        assert!(rows[3]["error"].is_string());
        cancel.cancel();
        assert!(run(root.path().to_path_buf(), paths, &cancel)
            .await
            .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_leaf_or_parent_symlinks() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("root");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(parent.path().join("outside"), "not in workspace").unwrap();
        std::os::unix::fs::symlink(parent.path(), root.join("parent")).unwrap();
        std::os::unix::fs::symlink(parent.path().join("outside"), root.join("link")).unwrap();
        let root = Root::open(&root).unwrap();
        assert!(root.file(Path::new("parent/outside")).is_err());
        assert!(root.file(Path::new("link")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn allows_ntfs_case_insensitive_paths_and_rejects_junctions() {
        let parent = tempfile::tempdir().unwrap();
        let root_dir = parent.path().join("root");
        std::fs::create_dir_all(root_dir.join("SubDir")).unwrap();
        std::fs::write(root_dir.join("README.md"), "hello readme").unwrap();
        std::fs::write(root_dir.join("SubDir/MixedCase.txt"), "hello mixed").unwrap();

        let outside = parent.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "not in workspace").unwrap();

        let junc = root_dir.join("junc");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junc)
            .arg(&outside)
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J must succeed without admin");

        let root = Root::open(&root_dir).unwrap();
        let mut s = String::new();
        root.file(Path::new("readme.md"))
            .unwrap()
            .read_to_string(&mut s)
            .unwrap();
        assert_eq!(s, "hello readme");

        s.clear();
        root.file(Path::new("subdir/mixedcase.txt"))
            .unwrap()
            .read_to_string(&mut s)
            .unwrap();
        assert_eq!(s, "hello mixed");

        assert!(root.file(Path::new("junc/secret.txt")).is_err());
    }
}
