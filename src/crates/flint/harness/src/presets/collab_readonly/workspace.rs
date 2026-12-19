//! A local, read-only project capability. Never delegate searches to a general workspace:
//! filtering results after grep would already have read forbidden files (and ignore rules).
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    shell::ShellRunResult, ExecCommandRequest, GrepMatch, WorkspaceDirEntry, WorkspaceError,
    WorkspacePort, WorkspaceStat,
};
use regex::Regex;
use tokio_util::sync::CancellationToken;

use super::RoomExecutionContext;
use crate::tools::read_files_core::{reserved, Root};

type Result<T, E = WorkspaceError> = std::result::Result<T, E>;
const MAX_FILE: u64 = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 50_000;

fn denied() -> WorkspaceError {
    WorkspaceError::InvalidPath("access denied by Collab project isolation".into())
}

pub(super) fn validate_root(path: &Path) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Ok(());
    }
    let invalid = "Collab project must be an absolute, existing, non-link directory";
    if !path.is_absolute() || path.parent().is_none() || path.components().any(|c| c == Component::ParentDir) {
        return Err(invalid.into());
    }
    let meta = fs::symlink_metadata(path).map_err(|_| invalid)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid.into());
        }
    }
    if !meta.is_dir() || meta.is_symlink() {
        return Err(invalid.into());
    }
    Ok(())
}

fn allowed_part(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    !part.is_empty()
        && !part.starts_with(['.', '~'])
        && !part.contains([':', '\\', '/', '~'])
        && !part.chars().any(char::is_control)
        && !reserved(part)
        && !matches!(lower.as_str(), "identity.json" | "kubeconfig" | "authorized_keys" | "known_hosts")
        && !["id_rsa", "id_dsa", "id_ed25519", "id_ecdsa", "private_key", "private-key", "secret", "credential", "password", "token.", "memory-credentials"].iter().any(|prefix| lower.starts_with(prefix))
        && ![".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".env"].iter().any(|suffix| lower.ends_with(suffix))
}

/// Use the same grammar in the hook, the port and on each filesystem entry. Only
/// project-relative POSIX strings are accepted, never drive, UNC, ADS or device paths.
pub(super) fn check_relative(raw: &str) -> Result<()> {
    if raw.len() > 4096 || !raw.split('/').all(|p| p == "." || allowed_part(p)) {
        return Err(denied());
    }
    Ok(())
}

fn relative(path: &Path) -> Result<String> {
    let raw = path.to_str().ok_or_else(denied)?;
    check_relative(raw)?;
    Ok(raw.split('/').filter(|p| *p != ".").collect::<Vec<_>>().join("/"))
}

#[cfg(unix)]
fn single_link(_file: &File, meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.nlink() == 1
}

#[cfg(windows)]
fn single_link(file: &File, _meta: &fs::Metadata) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle and writable information buffer are live for the call.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    ok != 0 && info.nNumberOfLinks == 1
}

struct Project {
    root: Root,
    #[cfg(windows)]
    path: PathBuf,
}

impl Project {
    fn open(path: &Path) -> Result<Self> {
        #[cfg(unix)]
        let root = Root::open_no_follow(path)?;
        #[cfg(windows)]
        let root = Root::open(path)?;
        Ok(Self {
            root,
            #[cfg(windows)]
            path: path.canonicalize()?,
        })
    }

    // Called only with normalized paths from relative() or checked directory children.
    fn entry(&self, rel: &str) -> Result<(File, WorkspaceStat)> {
        #[cfg(unix)]
        let file = self.root.file(Path::new(rel))?;
        #[cfg(windows)]
        let file = self.root.open_entry(Path::new(rel), true)?;
        let meta = file.metadata()?;
        if !meta.is_dir() && !(meta.is_file() && single_link(&file, &meta)) {
            return Err(denied());
        }
        Ok((file, WorkspaceStat {
            exists: true, is_dir: meta.is_dir(), is_file: meta.is_file(), size_bytes: meta.len(),
        }))
    }

    fn bytes(file: File, stat: &WorkspaceStat) -> Result<Vec<u8>> {
        if !stat.is_file || stat.size_bytes > MAX_FILE {
            return Err(denied());
        }
        let mut bytes = Vec::new();
        file.take(MAX_FILE + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_FILE {
            return Err(denied());
        }
        Ok(bytes)
    }

    #[cfg(unix)]
    fn names(&self, dir: &File, _rel: &str, remaining: &mut usize) -> Result<Vec<String>> {
        use std::ffi::CStr;
        use std::os::fd::AsRawFd;
        // An independent descriptor keeps concurrent root listings from sharing offsets.
        // SAFETY: dir stays open, and the string is NUL-terminated.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), c".".as_ptr(), libc::O_DIRECTORY | libc::O_RDONLY | libc::O_CLOEXEC) };
        if fd < 0 { return Err(denied()); }
        // SAFETY: fd is owned here; on success closedir takes responsibility for it.
        let stream = unsafe { libc::fdopendir(fd) };
        if stream.is_null() {
            // SAFETY: fdopendir failed without taking ownership.
            unsafe { libc::close(fd); }
            return Err(denied());
        }
        let mut names = Vec::new();
        loop {
            // SAFETY: stream is private to this loop. Copy the name before readdir advances.
            let item = unsafe { libc::readdir(stream) };
            if item.is_null() { break; }
            // SAFETY: a successful readdir provides a NUL-terminated d_name.
            let name = unsafe { CStr::from_ptr((*item).d_name.as_ptr()) };
            if matches!(name.to_bytes(), b"." | b"..") { continue; }
            if *remaining == 0 { break; }
            *remaining -= 1;
            if let Ok(name) = name.to_str() { names.push(name.to_owned()); }
        }
        // SAFETY: the stream and fd are no longer used.
        unsafe { libc::closedir(stream); }
        Ok(names)
    }

    #[cfg(windows)]
    fn names(&self, _dir: &File, rel: &str, remaining: &mut usize) -> Result<Vec<String>> {
        let mut names = Vec::new();
        for item in fs::read_dir(self.path.join(rel))?.take(*remaining) {
            *remaining -= 1;
            if let Ok(name) = item?.file_name().into_string() { names.push(name); }
        }
        Ok(names)
    }

    fn list(&self, rel: &str, remaining: &mut usize) -> Result<Vec<WorkspaceDirEntry>> {
        let (dir, stat) = self.entry(rel)?;
        if !stat.is_dir { return Err(denied()); }
        let mut entries = Vec::new();
        for name in self.names(&dir, rel, remaining)? {
            if !allowed_part(&name) { continue; }
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let Ok((_, stat)) = self.entry(&path) else { continue };
            entries.push(WorkspaceDirEntry { name, path, is_dir: stat.is_dir, size_bytes: stat.size_bytes });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    fn visit_files(&self, start: String, mut visit: impl FnMut(&str) -> bool) -> Result<()> {
        if self.entry(&start)?.1.is_file {
            visit(&start);
            return Ok(());
        }
        let mut stack = vec![start];
        let mut remaining = MAX_ENTRIES;
        while let Some(dir) = stack.pop() {
            if remaining == 0 {
                break;
            }
            for child in self.list(&dir, &mut remaining)? {
                if child.is_dir {
                    if !flint_kernel::ports::skip_search_dir(&child.name) {
                        stack.push(child.path);
                    }
                } else if !visit(&child.path) {
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

fn compile_glob_regex(pattern: &str) -> Result<Regex> {
    let norm = pattern
        .split('/')
        .filter(|p| *p != ".")
        .collect::<Vec<_>>()
        .join("/");
    let mut re = String::with_capacity(norm.len() * 2 + 4);
    re.push('^');
    let bytes = norm.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'*' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                if i + 2 < bytes.len() && bytes[i + 2] == b'/' {
                    re.push_str("(?:.*/)?");
                    i += 3;
                } else {
                    re.push_str(".*");
                    i += 2;
                }
            } else {
                re.push_str("[^/]*");
                i += 1;
            }
        } else if bytes[i] == b'?' {
            re.push_str("[^/]");
            i += 1;
        } else {
            let ch = norm[i..].chars().next().ok_or_else(denied)?;
            re.push_str(&regex::escape(&ch.to_string()));
            i += ch.len_utf8();
        }
    }
    re.push('$');
    Regex::new(&re).map_err(|_| denied())
}

struct CollabWorkspacePort {
    root_path: PathBuf,
    project: Option<Arc<Project>>,
}

impl CollabWorkspacePort {
    fn require_project(&self) -> Result<Arc<Project>> {
        self.project.clone().ok_or_else(denied)
    }
}

/// Construct a capability-scoped, read-only, non-executing `WorkspacePort` bound strictly to
/// `ctx.workspace_root` (or completely closed to all filesystem access when `workspace_root` is empty).
pub fn collab_workspace_port(ctx: &RoomExecutionContext) -> std::result::Result<Arc<dyn WorkspacePort>, String> {
    ctx.validate()?;
    if ctx.workspace_root.as_os_str().is_empty() {
        return Ok(Arc::new(CollabWorkspacePort {
            root_path: PathBuf::new(),
            project: None,
        }));
    }
    let project = Project::open(&ctx.workspace_root)
        .map_err(|e| format!("failed to open authorized Collab project root: {e}"))?;
    Ok(Arc::new(CollabWorkspacePort {
        root_path: ctx.workspace_root.clone(),
        project: Some(Arc::new(project)),
    }))
}

#[async_trait]
impl WorkspacePort for CollabWorkspacePort {
    fn root_path(&self) -> &Path {
        &self.root_path
    }

    fn is_remote(&self) -> bool {
        false
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>> {
        let project = self.require_project()?;
        let rel = relative(path)?;
        if rel.is_empty() {
            return Err(denied());
        }
        tokio::task::spawn_blocking(move || {
            let (file, stat) = project.entry(&rel)?;
            Project::bytes(file, &stat)
        })
        .await
        .map_err(|_| denied())?
    }

    async fn write_file(&self, _path: &Path, _content: &[u8]) -> Result<()> {
        Err(denied())
    }

    async fn remove_file(&self, _path: &Path) -> Result<()> {
        Err(denied())
    }

    async fn stat(&self, path: &Path) -> Result<WorkspaceStat> {
        let project = self.require_project()?;
        let rel = relative(path)?;
        tokio::task::spawn_blocking(move || match project.entry(&rel) {
            Ok((_, stat)) => Ok(stat),
            Err(WorkspaceError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                Ok(WorkspaceStat {
                    exists: false,
                    is_dir: false,
                    is_file: false,
                    size_bytes: 0,
                })
            }
            Err(err) => Err(err),
        })
        .await
        .map_err(|_| denied())?
    }

    async fn read_dir(&self, path: &Path) -> Result<Vec<WorkspaceDirEntry>> {
        let project = self.require_project()?;
        let rel = if path.as_os_str().is_empty() {
            String::new()
        } else {
            relative(path)?
        };
        tokio::task::spawn_blocking(move || {
            let mut remaining = MAX_ENTRIES;
            project.list(&rel, &mut remaining)
        })
        .await
        .map_err(|_| denied())?
    }

    // Always use the pinned project handle and its no-follow traversal, even
    // when the enclosing host session normally permits unrestricted reads.
    async fn glob_with_policy(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_results: usize,
        _policy: flint_kernel::config::BashPermissionPolicy,
        _cancel: tokio_util::sync::CancellationToken,
    ) -> Result<Vec<String>> {
        self.glob(pattern, subdir, max_results).await
    }

    async fn glob(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_results: usize,
    ) -> Result<Vec<String>> {
        let project = self.require_project()?;
        let trimmed = pattern.trim();
        check_relative(trimmed)?;
        let start = subdir.map(relative).transpose()?.unwrap_or_default();
        let pattern = trimmed.to_owned();
        let limit = max_results.clamp(1, 5_000);
        tokio::task::spawn_blocking(move || {
            let re = compile_glob_regex(&pattern)?;
            let mut out = Vec::new();
            let prefix = format!("{start}/");
            project.visit_files(start, |rel| {
                let candidate = rel.strip_prefix(&prefix).unwrap_or_else(|| {
                    if prefix == "/" { rel } else { rel.rsplit('/').next().unwrap_or(rel) }
                });
                if re.is_match(candidate) {
                    out.push(rel.to_string());
                }
                out.len() < limit
            })?;
            out.sort();
            Ok(out)
        })
        .await
        .map_err(|_| denied())?
    }

    async fn grep(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<Vec<GrepMatch>> {
        let project = self.require_project()?;
        if pattern.is_empty() || pattern.len() > 2048 {
            return Err(denied());
        }
        let pattern = pattern.to_owned();
        let start = match subdir {
            Some(p) if !p.as_os_str().is_empty() => relative(p)?,
            _ => String::new(),
        };
        let limit = max_matches.clamp(1, 2_000);
        tokio::task::spawn_blocking(move || {
            let re = Regex::new(&pattern).map_err(|_| denied())?;
            let mut matches = Vec::new();
            project.visit_files(start, |rel| {
                if matches.len() >= limit {
                    return false;
                }
                let Ok((file, stat)) = project.entry(rel) else {
                    return true;
                };
                let Ok(bytes) = Project::bytes(file, &stat) else {
                    return true;
                };
                if bytes.contains(&0) {
                    return true;
                }
                let Ok(text) = std::str::from_utf8(&bytes) else {
                    return true;
                };
                for (idx, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        matches.push(GrepMatch {
                            path: rel.to_string(),
                            line_number: (idx + 1) as u64,
                            line_text: GrepMatch::preview(line).into_owned(),
                        });
                        if matches.len() >= limit {
                            return false;
                        }
                    }
                }
                true
            })?;
            Ok(matches)
        })
        .await
        .map_err(|_| denied())?
    }

    async fn exec_command(
        &self,
        _req: ExecCommandRequest,
        _cancel: CancellationToken,
    ) -> Result<ShellRunResult> {
        Err(denied())
    }
}
