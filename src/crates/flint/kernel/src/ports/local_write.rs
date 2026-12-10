//! Stage beside the resolved target and serialize final local commits across port instances.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static COMMITS: Mutex<()> = Mutex::new(());

pub(super) async fn replace(
    path: PathBuf,
    expected: Option<&[u8]>,
    content: &[u8],
) -> io::Result<bool> {
    let content = content.to_vec();
    let expected = expected.map(<[u8]>::to_vec);
    tokio::task::spawn_blocking(move || {
        replace_with(&path, expected.as_deref(), |file| file.write_all(&content))
    })
    .await
    .map_err(io::Error::other)?
}

pub(super) async fn remove(path: PathBuf) -> io::Result<()> {
    tokio::task::spawn_blocking(move || {
        let _commit = COMMITS.lock().unwrap_or_else(|e| e.into_inner());
        fs::remove_file(path)
    })
    .await
    .map_err(io::Error::other)?
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

// Never rename over a symlink. Stage beside its resolved regular-file target, not beside
// the link. Fail closed on dangling links, resolution errors, directories and devices.
fn destination(path: &Path) -> io::Result<(PathBuf, Option<Access>)> {
    match fs::symlink_metadata(path) {
        Ok(entry) => {
            let target = path.canonicalize().map_err(|e| {
                if entry.is_symlink() {
                    io::Error::new(
                        e.kind(),
                        format!("cannot resolve symlink {}: {e}", path.display()),
                    )
                } else {
                    e
                }
            })?;
            if !fs::metadata(&target)?.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "not a regular file",
                ));
            }
            // A directory-level rename alone would bypass the original file's write check.
            let mut options = OpenOptions::new();
            options.write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let original = options.open(&target)?;
            if !original.metadata()?.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "not a regular file",
                ));
            }
            Ok((target, Some(Access::read(&original)?)))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let name = path.file_name().ok_or(e)?;
            Ok((parent(path).canonicalize()?.join(name), None))
        }
        Err(e) => Err(e),
    }
}

#[derive(PartialEq)]
struct Access {
    permissions: fs::Permissions,
    #[cfg(unix)]
    owner: (u32, u32),
    #[cfg(windows)]
    dacl: windows_acl::Dacl,
}

impl Access {
    fn read(file: &File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        Ok(Self {
            permissions: metadata.permissions(),
            #[cfg(unix)]
            owner: {
                use std::os::unix::fs::MetadataExt;
                (metadata.uid(), metadata.gid())
            },
            #[cfg(windows)]
            dacl: windows_acl::Dacl::read(file)?,
        })
    }

    fn apply(&self, file: &File) -> io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{fchown, MetadataExt};
            let staged = file.metadata()?;
            if (staged.uid(), staged.gid()) != self.owner {
                fchown(file, Some(self.owner.0), Some(self.owner.1))?;
            }
        }
        file.set_permissions(self.permissions.clone())
    }
}

#[cfg(windows)]
mod windows_acl {
    use std::{fs::File, io, os::windows::io::AsRawHandle, ptr};
    use windows_sys::Win32::Security::{
        GetKernelObjectSecurity, GetSecurityDescriptorControl, SetKernelObjectSecurity,
        DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
        UNPROTECTED_DACL_SECURITY_INFORMATION,
    };

    // std::fs::Permissions represents the read-only attribute, not the DACL.
    #[derive(PartialEq)]
    pub(super) struct Dacl(Vec<u32>);

    impl Dacl {
        pub(super) fn read(source: &File) -> io::Result<Self> {
            let handle = source.as_raw_handle();
            let mut len = 0;
            // SAFETY: borrowed live handle, null buffer and zero length request the size.
            unsafe {
                GetKernelObjectSecurity(
                    handle,
                    DACL_SECURITY_INFORMATION,
                    ptr::null_mut(),
                    0,
                    &mut len,
                )
            };
            if len == 0 {
                return Err(io::Error::last_os_error());
            }
            // A self-relative security descriptor must be DWORD-aligned.
            let mut words = vec![0u32; (len as usize).div_ceil(4)];
            // SAFETY: the aligned buffer is at least len bytes and stays live for the call.
            if unsafe {
                GetKernelObjectSecurity(
                    handle,
                    DACL_SECURITY_INFORMATION,
                    words.as_mut_ptr().cast(),
                    len,
                    &mut len,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(words))
        }

        pub(super) fn apply(&self, staged: &File) -> io::Result<()> {
            let sd = self.0.as_ptr().cast_mut().cast();
            let (mut control, mut revision) = (0, 0);
            // SAFETY: sd came from a successful GetKernelObjectSecurity; both APIs read it.
            if unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let inheritance = if control & SE_DACL_PROTECTED != 0 {
                PROTECTED_DACL_SECURITY_INFORMATION
            } else {
                UNPROTECTED_DACL_SECURITY_INFORMATION
            };
            // SAFETY: staged owns a live handle opened with WRITE_DAC.
            if unsafe {
                SetKernelObjectSecurity(
                    staged.as_raw_handle(),
                    DACL_SECURITY_INFORMATION | inheritance,
                    sd,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }
    #[cfg(test)]
    #[tokio::test]
    async fn replacement_retains_the_original_protected_dacl() {
        use crate::ports::{LocalWorkspacePort, WorkspacePort};
        use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
        use windows_sys::Win32::Storage::FileSystem::{READ_CONTROL, WRITE_DAC};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("original");
        std::fs::write(&path, b"original").unwrap();
        let file = OpenOptions::new()
            .access_mode(READ_CONTROL | WRITE_DAC)
            .open(&path)
            .unwrap();
        let mut acl = Dacl::read(&file).unwrap();
        // SAFETY: file is open with WRITE_DAC; the valid self-relative descriptor is live.
        assert_ne!(
            unsafe {
                SetKernelObjectSecurity(
                    file.as_raw_handle(),
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    acl.0.as_mut_ptr().cast(),
                )
            },
            0
        );
        let before = Dacl::read(&file).unwrap();
        drop(file);
        LocalWorkspacePort::new(dir.path())
            .write_file(&path, b"replacement")
            .await
            .unwrap();
        assert_eq!(Dacl::read(&File::open(path).unwrap()).unwrap().0, before.0);
    }
}

struct StagedPath {
    path: PathBuf,
    committed: bool,
}

impl StagedPath {
    fn create(target: &Path, existing: bool) -> io::Result<(Self, File)> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if existing {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600); // Never stage private content with broader permissions.
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::{Foundation::GENERIC_WRITE, Storage::FileSystem::WRITE_DAC};
            options.access_mode(GENERIC_WRITE | WRITE_DAC).share_mode(0);
        }
        #[cfg(not(unix))]
        let _ = existing;

        loop {
            let path = target.with_file_name(format!(
                ".flint-write-{}.tmp",
                uuid::Uuid::new_v4().simple()
            ));
            match options.open(&path) {
                Ok(file) => {
                    return Ok((
                        Self {
                            path,
                            committed: false,
                        },
                        file,
                    ))
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
    }

    fn publish(mut self, target: &Path) -> io::Result<()> {
        // Same-directory rename replaces the directory entry in one operation. Never
        // remove the destination or fall back to a truncating write if replacement fails.
        fs::rename(&self.path, target)?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for StagedPath {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn bytes_match(path: &Path, mut expected: &[u8]) -> io::Result<bool> {
    let mut reader = BufReader::new(File::open(path)?);
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(expected.is_empty());
        }
        let Some(rest) = expected.strip_prefix(chunk) else {
            return Ok(false);
        };
        expected = rest;
        let n = chunk.len();
        reader.consume(n);
    }
}

fn replace_with(
    path: &Path,
    expected: Option<&[u8]>,
    fill: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<bool> {
    if expected.is_none() {
        fs::create_dir_all(parent(path))?;
    }
    let (target, access) = destination(path)?;
    if expected.is_some() && access.is_none() {
        return Ok(false);
    }

    let (pending, mut file) = StagedPath::create(&target, access.is_some())?;
    #[cfg(windows)]
    if let Some(access) = &access {
        access.dacl.apply(&file)?;
    }
    fill(&mut file)?;
    if let Some(access) = &access {
        access.apply(&file)?;
    }
    file.sync_all()?;

    let _commit = COMMITS.lock().unwrap_or_else(|e| e.into_inner());
    let (live_target, live_access) = destination(path)?;
    if live_target != target {
        return if expected.is_some() {
            Ok(false)
        } else {
            Err(io::Error::other(
                "write conflict: target path changed before commit",
            ))
        };
    }
    // An unconditional Write may race a create/chmod during staging. Keep the live
    // target's permissions in that case rather than publishing the stale ones.
    if access != live_access {
        if let Some(live) = &live_access {
            #[cfg(windows)]
            live.dacl.apply(&file)?;
            live.apply(&file)?;
            file.sync_all()?;
        }
    }
    drop(file);
    if let Some(expected) = expected {
        if live_access.is_none() || !bytes_match(&target, expected)? {
            return Ok(false);
        }
    }
    // No await or staging between byte comparison and rename. Writers outside this
    // process need their own cooperation; ordinary filesystems have no portable byte CAS.
    pending.publish(&target)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::{LocalWorkspacePort, WorkspacePort};
    use std::io::Read;

    #[tokio::test]
    async fn create_and_replace_publishes_bytes_without_truncating_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let ws = LocalWorkspacePort::new(dir.path());
        let rel = Path::new("nested/image.png");
        let path = dir.path().join(rel);
        let before = b"\x89PNG\r\n\x1a\n\xff";
        ws.write_file(rel, before).await.unwrap();
        let mut old_handle = File::open(&path).unwrap();
        let after = b"\x89PNG\r\n\x1a\n\0\xfe";
        ws.write_file(rel, after).await.unwrap();
        assert_eq!(fs::read(&path).unwrap(), after);
        let mut still_old = Vec::new();
        old_handle.read_to_end(&mut still_old).unwrap();
        assert_eq!(still_old, before);
        assert_eq!(fs::read_dir(parent(&path)).unwrap().count(), 1);
    }

    #[test]
    fn partial_staging_error_preserves_original_and_removes_temporary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("document");
        fs::write(&path, b"keep me").unwrap();
        let result = replace_with(&path, None, |tmp| {
            tmp.write_all(b"partial")?;
            assert_eq!(fs::read(&path)?, b"keep me");
            Err(io::Error::other("injected write failure"))
        });
        assert_eq!(result.unwrap_err().to_string(), "injected write failure");
        assert_eq!(fs::read(&path).unwrap(), b"keep me");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn change_during_staging_is_rechecked_before_publish() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("document");
        fs::write(&path, b"one\r\n").unwrap();
        let applied = replace_with(&path, Some(b"one\r\n"), |tmp| {
            tmp.write_all(b"two\r\n")?;
            fs::write(&path, b"new\r\n") // external change; same length, different bytes
        })
        .unwrap();
        assert!(!applied);
        assert_eq!(fs::read(&path).unwrap(), b"new\r\n");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn concurrent_edits_from_distinct_ports_cannot_both_commit_a_stale_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("document");
        fs::write(&path, b"base").unwrap();
        let a = LocalWorkspacePort::new(dir.path());
        let b = LocalWorkspacePort::new(dir.path());
        let (a, b) = tokio::join!(
            a.write_file_if_unchanged(Path::new("./document"), b"base", b"left"),
            b.write_file_if_unchanged(&path, b"base", b"right")
        );
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_ne!(a, b);
        let winner: &[u8] = if a { b"left" } else { b"right" };
        assert_eq!(fs::read(path).unwrap(), winner);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn delete_during_staging_does_not_resurrect_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("document");
        fs::write(&path, []).unwrap();
        let applied = replace_with(&path, Some(b""), |tmp| {
            tmp.write_all(b"replacement")?;
            fs::remove_file(&path)
        })
        .unwrap();
        assert!(!applied);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn readonly_target_cannot_be_bypassed_by_replacing_its_directory_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("readonly");
        fs::write(&path, b"keep").unwrap();
        let original = fs::metadata(&path).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&path, readonly).unwrap();
        let ws = LocalWorkspacePort::new(dir.path());
        let result = ws.write_file(&path, b"wrong").await;
        fs::set_permissions(&path, original).unwrap();
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"keep");
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn writes_through_relative_symlink_preserving_link_and_target_mode() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let ws = LocalWorkspacePort::new(dir.path());
        let target = dir.path().join("bin/script");
        fs::create_dir(target.parent().unwrap()).unwrap();
        fs::write(&target, b"original").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&target, fs::Permissions::from_mode(0o751)).unwrap();
        let link = dir.path().join("entry");
        let relative = Path::new("bin").join("script");
        #[cfg(unix)]
        symlink(&relative, &link).unwrap();
        #[cfg(windows)]
        if let Err(error) = std::os::windows::fs::symlink_file(&relative, &link) {
            // Developer Mode or SeCreateSymbolicLinkPrivilege is required.
            if error.raw_os_error() == Some(1314) {
                eprintln!("Skipping file symlink fixture: {error}");
                return;
            }
            panic!("create file symlink: {error}");
        }

        ws.write_file(&link, b"updated").await.unwrap();
        assert_eq!(fs::read_link(&link).unwrap(), Path::new("bin/script"));
        assert_eq!(fs::read(&target).unwrap(), b"updated");
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o7777,
            0o751
        );

        fs::remove_file(&target).unwrap();
        let err = ws.write_file(&link, b"wrong").await.unwrap_err();
        assert!(err.to_string().contains("symlink"));
        assert_eq!(fs::read_link(link).unwrap(), Path::new("bin/script"));
        assert!(!target.exists());
    }
}
