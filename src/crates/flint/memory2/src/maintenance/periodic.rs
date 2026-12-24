//! Periodic maintenance over the host's explicitly supplied local memory roots.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::{acquire_lease, blocking, load_state, save_state, MaintenanceWorkspace};
use crate::{
    MemoryEngine, MemoryError, MemoryResult, MemoryRoots, MemoryScope, MEMORY_INDEX_FILE_NAME,
    MEMORY_TOPICS_DIR_NAME,
};

const INTERVAL_MS: u64 = 6 * 60 * 60 * 1_000;
const EMPTY_DIR_GRACE: Duration = Duration::from_secs(10 * 60);

fn metadata(path: &Path) -> MemoryResult<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(MemoryError::io("inspect memory path", path, e)),
    }
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other name-surrogate reparse points are not plain directories.
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

fn has_memory_files(root: &Path) -> MemoryResult<bool> {
    if !metadata(root)?.is_some_and(|m| m.is_dir() && !is_link(&m)) {
        return Ok(false);
    }
    let index = metadata(&root.join(MEMORY_INDEX_FILE_NAME))?;
    let mut found = index.as_ref().is_some_and(|m| m.is_file() && !is_link(m));
    let mut unsafe_input = index.is_some() && !found;
    let topics = root.join(MEMORY_TOPICS_DIR_NAME);
    if let Some(dir) = metadata(&topics)? {
        if dir.is_dir() && !is_link(&dir) {
            let entries = fs::read_dir(&topics)
                .map_err(|e| MemoryError::io("read memory topics", &topics, e))?;
            for entry in entries {
                let path = entry
                    .map_err(|e| MemoryError::io("enumerate memory topics", &topics, e))?
                    .path();
                if path.extension() == Some(OsStr::new("md")) {
                    if let Some(m) = metadata(&path)? {
                        if m.is_file() && !is_link(&m) {
                            found = true;
                        } else {
                            unsafe_input = true;
                        }
                    }
                }
            }
        } else {
            unsafe_input = true;
        }
    }
    // The engine scans *all* its memory inputs. One real file does not make
    // it safe to pass an adjacent linked MEMORY.md or topics directory to it.
    if found && unsafe_input {
        return Err(MemoryError::Unavailable(format!(
            "non-regular memory input in {}",
            root.display()
        )));
    }
    Ok(found)
}

fn scoped_roots(global: &MemoryRoots, source: &MemoryRoots, scope: MemoryScope) -> MemoryRoots {
    // open() ensures the layouts of its configured scopes. Never pass a whole
    // workspace view: its other assistant/project might not even exist yet.
    MemoryRoots {
        project_root: source
            .project_root
            .clone()
            .filter(|_| scope == MemoryScope::Project),
        project_workspace: source
            .project_workspace
            .clone()
            .filter(|_| scope == MemoryScope::Project),
        assistant_root: source
            .assistant_root
            .clone()
            .filter(|_| scope == MemoryScope::Assistant),
        session_root: None,
        room_root: None,
        ..global.clone()
    }
}

/// Sweep global memory and each distinct configured assistant/project root and
/// backfill up to `max_entries` newest-first missing embeddings.
///
/// Decoupled from the six-hour Git consolidation cycle so newly auto-digested
/// entries are indexed and embedded promptly even when consolidation is not due
/// or when a scope's Git snapshot repository is unavailable. Returns the total
/// number of entries newly embedded across all scopes.
pub async fn run_embedding_backfill(
    global: &MemoryRoots,
    workspaces: &[MaintenanceWorkspace],
    max_entries: usize,
) -> MemoryResult<usize> {
    if max_entries == 0 {
        return Ok(0);
    }
    let config_file = global.config_file.clone();
    let enabled = blocking(move || Ok(crate::engine::cloud_embedding_enabled(&config_file))).await?;
    if !enabled {
        return Ok(0);
    }

    let mut seen = HashSet::new();
    let mut targets: Vec<(MemoryRoots, MemoryScope, PathBuf)> = Vec::new();
    let mut failure = None;
    let locals = std::iter::once(global)
        .chain(workspaces.iter().map(|ws| &ws.roots))
        .flat_map(|roots| {
            [MemoryScope::Assistant, MemoryScope::Project].map(|scope| (roots, scope))
        });
    for (source, scope) in std::iter::once((global, MemoryScope::Global)).chain(locals) {
        let Some(root) = source.root_for(scope) else {
            continue;
        };
        let path = root.clone();
        match blocking(move || {
            if !has_memory_files(&path)? {
                return Ok(None);
            }
            fs::canonicalize(&path)
                .map(Some)
                .map_err(|e| MemoryError::io("resolve backfill root", &path, e))
        })
        .await
        {
            Ok(Some(key)) => {
                if seen.insert(key) {
                    targets.push((scoped_roots(global, source, scope), scope, root.clone()));
                }
            }
            Ok(None) => {}
            Err(e) => {
                log::warn!(
                    "memory: periodic embedding backfill failed for {}: {e}",
                    root.display()
                );
                failure.get_or_insert(e);
            }
        }
    }
    if targets.is_empty() {
        return match failure {
            Some(error) => Err(error),
            None => Ok(0),
        };
    }

    // Two-pass fair allocation so a backlog in one scope (e.g. `global`) can
    // never starve `assistant`/`project` scopes of incremental index refresh or
    // immediate embedding for freshly auto-digested entries.
    let per_scope_floor = (max_entries / targets.len()).max(1);
    let mut embedded = 0usize;
    let mut saturated: Vec<usize> = Vec::new();

    for (idx, (roots, scope, path)) in targets.iter().enumerate() {
        let remaining = max_entries.saturating_sub(embedded);
        let budget = per_scope_floor.min(remaining);
        let roots = roots.clone();
        let scope = *scope;
        let result: MemoryResult<usize> = async {
            let engine = blocking(move || MemoryEngine::open(roots)).await?;
            engine.backfill_scope_for_maintenance(scope, budget).await
        }
        .await;
        match result {
            Ok(count) => {
                embedded += count;
                if budget > 0 && count >= budget {
                    saturated.push(idx);
                }
            }
            Err(e) => {
                log::warn!(
                    "memory: periodic embedding backfill failed for {}: {e}",
                    path.display()
                );
                failure.get_or_insert(e);
            }
        }
    }

    // Pass 2: redistribute any unused tick budget to scopes that still have backlog.
    for idx in saturated {
        let remaining = max_entries.saturating_sub(embedded);
        if remaining == 0 {
            break;
        }
        let (roots, scope, path) = &targets[idx];
        let roots = roots.clone();
        let scope = *scope;
        let result: MemoryResult<usize> = async {
            let engine = blocking(move || MemoryEngine::open(roots)).await?;
            engine
                .backfill_embeddings_bounded(&[scope], Some(remaining))
                .await
        }
        .await;
        match result {
            Ok(count) => embedded += count,
            Err(e) => {
                log::warn!(
                    "memory: periodic embedding backfill failed for {}: {e}",
                    path.display()
                );
                failure.get_or_insert(e);
            }
        }
    }

    if embedded > 0 {
        Ok(embedded)
    } else if let Some(error) = failure {
        Err(error)
    } else {
        Ok(0)
    }
}

/// Sweep global memory and each distinct configured assistant/project root.
/// Returns the number of scopes whose memory changed (not the number visited).
pub async fn run_consolidation_if_due(
    global: &MemoryRoots,
    workspaces: &[MaintenanceWorkspace],
    now_ms: u64,
) -> MemoryResult<usize> {
    let _lease = acquire_lease(global).await?;
    let view = global.clone();
    let mut state = blocking(move || load_state(&view)).await?;
    if state
        .last_consolidation_at_ms
        .is_some_and(|last| now_ms.saturating_sub(last) < INTERVAL_MS)
    {
        return Ok(0);
    }

    let mut seen = HashSet::new();
    let mut changed = 0;
    let mut failure = None;
    let locals = std::iter::once(global)
        .chain(workspaces.iter().map(|ws| &ws.roots))
        .flat_map(|roots| {
            [MemoryScope::Assistant, MemoryScope::Project].map(|scope| (roots, scope))
        });
    for (source, scope) in std::iter::once((global, MemoryScope::Global)).chain(locals) {
        let Some(root) = source.root_for(scope) else {
            continue;
        };
        let result: MemoryResult<bool> = async {
            let path = root.clone();
            let key = blocking(move || {
                if !has_memory_files(&path)? {
                    return Ok(None);
                }
                fs::canonicalize(&path)
                    .map(Some)
                    .map_err(|e| MemoryError::io("resolve consolidation root", &path, e))
            })
            .await?;
            let Some(key) = key else { return Ok(false) };
            if !seen.insert(key) {
                return Ok(false);
            }
            let roots = scoped_roots(global, source, scope);
            let engine = blocking(move || MemoryEngine::open(roots)).await?;
            Ok(engine.consolidate_for_maintenance(scope).await?.changed())
        }
        .await;
        match result {
            Ok(true) => changed += 1,
            Ok(false) => {}
            Err(e) => {
                log::warn!(
                    "memory: periodic consolidation failed for {}: {e}",
                    root.display()
                );
                failure.get_or_insert(e);
            }
        }
    }
    // This legacy field is the sweep time, not an assertion that every scope
    // mutated. Report failures but do not resnapshot healthy scopes every tick
    // just because one workspace needs repair.
    state.last_consolidation_at_ms = Some(now_ms);
    let view = global.clone();
    blocking(move || save_state(&view, &state)).await?;
    match failure {
        Some(error) => Err(error),
        None => Ok(changed),
    }
}

/// Only the empty <id>/ and <id>/topics/ layouts are ours to remove. A new
/// write between inspection and removal makes the non-recursive rmdir fail.
pub fn cleanup_empty_session_dirs(global: &MemoryRoots, now: SystemTime) -> MemoryResult<usize> {
    // The configured home may intentionally be relocated through a platform
    // alias (e.g. /var). Never canonicalize the untrusted sessions leaf.
    let root = match fs::canonicalize(&global.global_root) {
        Ok(root) => root,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => {
            return Err(MemoryError::io(
                "resolve global memory root",
                &global.global_root,
                e,
            ))
        }
    };
    let sessions = root.join("sessions");
    clean_sessions(&sessions, now)
        .map_err(|e| MemoryError::io("clean empty session layouts", sessions, e))
}

fn clean_sessions(path: &Path, now: SystemTime) -> io::Result<usize> {
    use std::path::Component;

    let path = std::path::absolute(path)?;
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "ambiguous session root",
        ));
    }

    // Descend a component at a time. On Windows the open ancestors also pin
    // the pathname used by read_dir; on Unix the fd is the lookup authority.
    let mut chain = Vec::new();
    let ancestors: Vec<_> = path.ancestors().collect();
    for part in ancestors.into_iter().rev() {
        let Some(dir) = Directory::open(chain.last(), part, false)? else {
            return Ok(0);
        };
        chain.push(dir);
    }
    let sessions = chain.last().expect("absolute path has a root");
    let mut removed = 0;
    for name in sessions.names(usize::MAX)? {
        let Some(session) = Directory::open(Some(sessions), &path.join(&name), true)? else {
            continue;
        };
        if !session.old_enough(now)? {
            continue;
        }
        let entries = session.names(2)?;
        match entries.as_slice() {
            [] => {}
            [only] if only == MEMORY_TOPICS_DIR_NAME => {
                let Some(topics) = Directory::open(Some(&session), &session.path.join(only), true)?
                else {
                    continue;
                };
                if !topics.old_enough(now)? || !topics.remove_from(&session)? {
                    continue;
                }
            }
            _ => continue,
        }
        if session.remove_from(sessions)? {
            removed += 1;
        }
    }
    Ok(removed)
}

struct Directory {
    file: fs::File,
    path: PathBuf,
}

impl Directory {
    fn open(parent: Option<&Self>, path: &Path, removable: bool) -> io::Result<Option<Self>> {
        let file = match dir_io::open(parent, path, removable) {
            Ok(f) => f,
            Err(e) if dir_io::skip(&e) => return Ok(None),
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        if is_link(&meta) || !meta.is_dir() {
            return Ok(None);
        }
        Ok(Some(Self {
            file,
            path: path.to_owned(),
        }))
    }

    fn names(&self, max: usize) -> io::Result<Vec<std::ffi::OsString>> {
        dir_io::names(self, max)
    }

    fn old_enough(&self, now: SystemTime) -> io::Result<bool> {
        Ok(now
            .duration_since(self.file.metadata()?.modified()?)
            .is_ok_and(|age| age >= EMPTY_DIR_GRACE))
    }

    fn remove_from(self, parent: &Self) -> io::Result<bool> {
        match dir_io::rmdir(parent, &self) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty || dir_io::skip(&e) => Ok(false),
            Err(e) => Err(e),
        }
    }
}

#[cfg(unix)]
mod dir_io {
    use super::*;
    use std::ffi::{CStr, CString, OsString};
    use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
    use std::os::unix::ffi::OsStrExt;

    fn name_at(parent: Option<&Directory>, path: &Path) -> io::Result<CString> {
        let name = if parent.is_some() {
            path.file_name()
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?
        } else {
            path.as_os_str()
        };
        CString::new(name.as_bytes()).map_err(io::Error::other)
    }

    pub(super) fn open(parent: Option<&Directory>, path: &Path, _: bool) -> io::Result<fs::File> {
        let name = name_at(parent, path)?;
        let fd = parent.map_or(libc::AT_FDCWD, |d| d.file.as_raw_fd());
        // SAFETY: fd stays live; name is NUL-terminated. O_NOFOLLOW applies
        // to each component, not just the last component of the full path.
        let child = unsafe {
            libc::openat(
                fd,
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if child < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: successful openat returned a fresh owned descriptor.
        Ok(unsafe { fs::File::from_raw_fd(child) })
    }

    pub(super) fn skip(e: &io::Error) -> bool {
        matches!(
            e.raw_os_error(),
            Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP)
        )
    }

    pub(super) fn rmdir(parent: &Directory, child: &Directory) -> io::Result<()> {
        let name = name_at(Some(parent), &child.path)?;
        // SAFETY: the parent fd and leaf name are valid. AT_REMOVEDIR never
        // unlinks a file/link or a directory that acquired a concurrent entry.
        if unsafe { libc::unlinkat(parent.file.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    struct Stream(*mut libc::DIR);
    impl Drop for Stream {
        fn drop(&mut self) {
            // SAFETY: fdopendir transferred its single owned stream to us.
            unsafe {
                libc::closedir(self.0);
            }
        }
    }

    pub(super) fn names(dir: &Directory, max: usize) -> io::Result<Vec<OsString>> {
        let fd = dir.file.try_clone()?.into_raw_fd();
        // SAFETY: fd is an owned directory fd. fdopendir consumes it on success.
        let stream = unsafe { libc::fdopendir(fd) };
        if stream.is_null() {
            let e = io::Error::last_os_error();
            // SAFETY: ownership was not transferred on failure.
            drop(unsafe { fs::File::from_raw_fd(fd) });
            return Err(e);
        }
        let stream = Stream(stream);
        let mut entries = Vec::new();
        while entries.len() < max {
            clear_errno()?;
            // SAFETY: stream is live and only used on this thread. Copy the
            // NUL-terminated name before advancing the stream.
            let entry = unsafe { libc::readdir(stream.0) };
            if entry.is_null() {
                let e = io::Error::last_os_error();
                if e.raw_os_error() != Some(0) {
                    return Err(e);
                }
                break;
            }
            // SAFETY: successful readdir supplies a NUL-terminated d_name.
            let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes();
            if name != b"." && name != b".." {
                entries.push(OsStr::from_bytes(name).to_owned());
            }
        }
        Ok(entries)
    }

    // POSIX readdir returns NULL for both EOF and error. Don't interpret a
    // partial directory listing as an empty layout.
    fn clear_errno() -> io::Result<()> {
        #[cfg(any(target_os = "linux", target_os = "dragonfly", target_os = "hurd"))]
        // SAFETY: libc returns a pointer to this thread's errno.
        unsafe {
            *libc::__errno_location() = 0;
        }
        #[cfg(any(target_vendor = "apple", target_os = "freebsd"))]
        // SAFETY: libc returns a pointer to this thread's errno.
        unsafe {
            *libc::__error() = 0;
        }
        #[cfg(any(target_os = "android", target_os = "netbsd", target_os = "openbsd"))]
        // SAFETY: libc returns a pointer to this thread's errno.
        unsafe {
            *libc::__errno() = 0;
        }
        #[cfg(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "hurd",
            target_vendor = "apple",
            target_os = "freebsd",
            target_os = "android",
            target_os = "netbsd",
            target_os = "openbsd"
        ))]
        {
            Ok(())
        }
        #[cfg(not(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "hurd",
            target_vendor = "apple",
            target_os = "freebsd",
            target_os = "android",
            target_os = "netbsd",
            target_os = "openbsd"
        )))]
        {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "directory enumeration is unavailable",
            ))
        }
    }
}

#[cfg(windows)]
mod dir_io {
    use super::*;
    use std::ffi::{c_void, OsString};
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};

    pub(super) fn open(
        _: Option<&Directory>,
        path: &Path,
        removable: bool,
    ) -> io::Result<fs::File> {
        // Don't request DELETE on a non-directory (in particular a read-only
        // unknown file). Recheck the metadata of the actual handle after open.
        let m = fs::symlink_metadata(path)?;
        if !m.is_dir() || is_link(&m) {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_READ_ATTRIBUTES: u32 = 0x80;
        const DELETE: u32 = 0x1_0000;
        fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES | if removable { DELETE } else { 0 })
            .share_mode(1) // FILE_SHARE_READ, no concurrent replacement or reparse edit
            .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
            .open(path)
    }

    pub(super) fn names(dir: &Directory, max: usize) -> io::Result<Vec<OsString>> {
        fs::read_dir(&dir.path)?
            .take(max)
            .map(|e| e.map(|e| e.file_name()))
            .collect()
    }

    pub(super) fn skip(e: &io::Error) -> bool {
        matches!(
            e.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        ) || e.raw_os_error() == Some(32) // ERROR_SHARING_VIOLATION: in use
    }

    pub(super) fn rmdir(_: &Directory, child: &Directory) -> io::Result<()> {
        #[link(name = "kernel32")]
        extern "system" {
            fn SetFileInformationByHandle(
                file: *mut c_void,
                class: i32,
                info: *const c_void,
                len: u32,
            ) -> i32;
        }
        // FILE_DISPOSITION_INFO.DeleteFile (BOOLEAN). Mark only the open,
        // verified directory, and let its handle close immediately afterwards.
        let delete = 1u8;
        // SAFETY: child owns the handle and the one-byte input lives through
        // the call. FileDispositionInfo (4) refuses a nonempty directory.
        if unsafe {
            SetFileInformationByHandle(
                child.file.as_raw_handle(),
                4,
                (&delete as *const u8).cast(),
                1,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
