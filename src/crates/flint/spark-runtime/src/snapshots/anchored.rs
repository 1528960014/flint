//! Single-directory operations for snapshot paths. Never canonicalize to pick a
//! mutation target here: walk the original components, then use only a basename.
use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::path::Path;

pub(super) use native::Dir;

fn leaf(path: &Path) -> io::Result<&OsStr> {
    path.file_name()
        .filter(|name| Path::new(name).file_name() == Some(*name))
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))
}

impl Dir {
    pub(super) fn open(path: &Path, create: bool) -> io::Result<Self> {
        let path = std::path::absolute(path)?;
        let mut chain: Vec<_> = path.ancestors().collect();
        // The filesystem/volume root, not the (potentially movable) Spark root.
        let mut dir = Self::root(chain.pop().unwrap())?;
        for child in chain.into_iter().rev() {
            match dir.descend(child) {
                Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                    match dir.mkdir(child) {
                        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
                        _ => {}
                    }
                    dir.descend(child)?;
                }
                result => result?,
            }
        }
        Ok(dir)
    }

    pub(super) fn parent_of(path: &Path) -> io::Result<Self> {
        Self::open(path.parent().ok_or(io::ErrorKind::InvalidInput)?, false)
    }
}

pub(super) fn remove(path: &Path, directory: bool) -> io::Result<()> {
    Dir::parent_of(path)?.remove(path, directory)
}

pub(super) fn open_file(path: &Path) -> io::Result<File> {
    let file = Dir::parent_of(path)?.open_read(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || super::snapshot_is_link(&meta) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
mod native {
    use super::*;
    use std::ffi::{c_char, c_int, c_uint, CString};
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    // Native fcntl.h flags. O_PATH on Linux needs search, not list, access.
    #[cfg(not(target_vendor = "apple"))]
    mod abi {
        const SPARC: bool = cfg!(any(target_arch = "sparc", target_arch = "sparc64"));
        const MIPS: bool = cfg!(any(target_arch = "mips", target_arch = "mips64", target_arch = "mips32r6", target_arch = "mips64r6"));
        const ARM_STYLE: bool = cfg!(any(target_arch = "arm", target_arch = "aarch64", target_arch = "powerpc", target_arch = "powerpc64", target_arch = "m68k"));
        const NOFOLLOW: i32 = if ARM_STYLE { 0x8000 } else { 0x20000 };
        pub const CLOEXEC: i32 = if SPARC { 0x400000 } else { 0x80000 };
        pub const DIR: i32 = NOFOLLOW | (if ARM_STYLE { 0x4000 } else { 0x10000 }) | (if SPARC { 0x1000000 } else { 0x200000 });
        pub const READ: i32 = NOFOLLOW | (if MIPS { 128 } else if SPARC { 0x4000 } else { 2048 }); // O_NONBLOCK
        pub const NEW: i32 = 1 | (if MIPS { 0x100 | 0x400 } else if SPARC { 0x200 | 0x800 } else { 64 | 128 }); // WRONLY|CREAT|EXCL
        pub const REMOVEDIR: i32 = 0x200;
        pub type Mode = u32;
    }
    #[cfg(target_vendor = "apple")]
    mod abi {
        pub const CLOEXEC: i32 = 0x01000000;
        pub const DIR: i32 = 0x00100000 | 0x100; // O_DIRECTORY | O_NOFOLLOW
        pub const READ: i32 = 0x100 | 4; // O_NOFOLLOW | O_NONBLOCK
        pub const NEW: i32 = 1 | 0x200 | 0x800; // O_WRONLY | O_CREAT | O_EXCL
        pub const REMOVEDIR: i32 = 0x80;
        pub type Mode = u16;
    }

    unsafe extern "C" {
        fn openat(fd: c_int, name: *const c_char, flags: c_int, ...) -> c_int;
        fn mkdirat(fd: c_int, name: *const c_char, mode: abi::Mode) -> c_int;
        fn unlinkat(fd: c_int, name: *const c_char, flags: c_int) -> c_int;
        fn renameat(fd: c_int, old: *const c_char, new_fd: c_int, new: *const c_char) -> c_int;
    }

    fn name(path: &Path) -> io::Result<CString> {
        Ok(CString::new(leaf(path)?.as_bytes())?)
    }

    fn checked(rc: c_int) -> io::Result<c_int> {
        if rc < 0 { Err(io::Error::last_os_error()) } else { Ok(rc) }
    }

    pub(crate) struct Dir(File);
    impl Dir {
        pub(super) fn root(path: &Path) -> io::Result<Self> {
            File::open(path).map(Self)
        }
        fn open_at(&self, path: &Path, flags: c_int) -> io::Result<File> {
            let name = name(path)?;
            // SAFETY: live fd, terminated single component, promoted mode for O_CREAT.
            let fd = checked(unsafe {
                openat(self.0.as_raw_fd(), name.as_ptr(), flags | abi::CLOEXEC, 0o666 as c_uint)
            })?;
            // SAFETY: openat returned a fresh owned fd.
            Ok(unsafe { File::from_raw_fd(fd) })
        }
        pub(super) fn descend(&mut self, path: &Path) -> io::Result<()> {
            self.0 = self.open_at(path, abi::DIR)?;
            Ok(())
        }
        pub(super) fn mkdir(&self, path: &Path) -> io::Result<()> {
            let name = name(path)?;
            // SAFETY: live parent fd and terminated basename.
            checked(unsafe { mkdirat(self.0.as_raw_fd(), name.as_ptr(), 0o777) }).map(drop)
        }
        pub(super) fn open_read(&self, path: &Path) -> io::Result<File> {
            self.open_at(path, abi::READ)
        }
        pub(crate) fn create_new(&self, path: &Path) -> io::Result<File> {
            self.open_at(path, abi::NEW)
        }
        pub(crate) fn remove(&self, path: &Path, directory: bool) -> io::Result<()> {
            let name = name(path)?;
            let flags = if directory { abi::REMOVEDIR } else { 0 };
            // SAFETY: live parent fd and terminated basename; unlinkat never follows the leaf.
            checked(unsafe { unlinkat(self.0.as_raw_fd(), name.as_ptr(), flags) }).map(drop)
        }
        pub(crate) fn rename(&self, old: &Path, new: &Path) -> io::Result<()> {
            let (old, new) = (name(old)?, name(new)?);
            let fd = self.0.as_raw_fd();
            // SAFETY: both terminated basenames are relative to the same live directory.
            checked(unsafe { renameat(fd, old.as_ptr(), fd, new.as_ptr()) }).map(drop)
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
mod native {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    pub(crate) struct Dir {
        path: PathBuf,
        pins: Vec<File>,
    }

    // Opening the reparse point itself makes metadata() describe the actual
    // handle. Deny both write and delete sharing until the operation finishes.
    #[cfg(windows)]
    fn open(path: &Path, directory: bool) -> io::Result<File> {
        use std::os::windows::fs::OpenOptionsExt;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        let mut options = File::options();
        options.read(true).custom_flags(OPEN_REPARSE_POINT);
        if directory {
            options.access_mode(0x20 | 0x80) // FILE_TRAVERSE | FILE_READ_ATTRIBUTES
                .share_mode(1) // FILE_SHARE_READ
                .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS);
        }
        let file = options.open(path)?;
        if directory {
            let meta = file.metadata()?;
            if !meta.is_dir() || super::super::snapshot_is_link(&meta) {
                return Err(io::ErrorKind::InvalidInput.into());
            }
        }
        Ok(file)
    }

    #[cfg(not(windows))]
    fn open(_: &Path, _: bool) -> io::Result<File> {
        Err(io::ErrorKind::Unsupported.into()) // no unanchored fallback
    }

    impl Dir {
        pub(super) fn root(path: &Path) -> io::Result<Self> {
            Ok(Self { path: path.to_owned(), pins: vec![open(path, true)?] })
        }
        fn child(&self, path: &Path) -> io::Result<PathBuf> {
            Ok(self.path.join(leaf(path)?))
        }
        pub(super) fn descend(&mut self, path: &Path) -> io::Result<()> {
            let next = self.child(path)?;
            self.pins.push(open(&next, true)?);
            self.path = next;
            Ok(())
        }
        pub(super) fn mkdir(&self, path: &Path) -> io::Result<()> {
            fs::create_dir(self.child(path)?)
        }
        pub(super) fn open_read(&self, path: &Path) -> io::Result<File> {
            open(&self.child(path)?, false)
        }
        pub(crate) fn create_new(&self, path: &Path) -> io::Result<File> {
            File::create_new(self.child(path)?)
        }
        pub(crate) fn remove(&self, path: &Path, directory: bool) -> io::Result<()> {
            let path = self.child(path)?;
            if directory { fs::remove_dir(path) } else { fs::remove_file(path) }
        }
        pub(crate) fn rename(&self, old: &Path, new: &Path) -> io::Result<()> {
            fs::rename(self.child(old)?, self.child(new)?)
        }
    }
}
