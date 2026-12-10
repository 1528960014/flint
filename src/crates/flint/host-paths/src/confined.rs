//! Host filesystem capabilities for untrusted relative operands. Each lookup is
//! one normal component relative to an open directory, including the final IO.
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    path::{Component, Path},
};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "Forbidden resource path")
}

fn component(name: &str) -> io::Result<()> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(
                stem.get(3..),
                Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            )
    {
        return Err(invalid());
    }
    Ok(())
}

/// Validate the original spelling, before Path::components normalizes interior
/// dots or repeated separators. Never interpret a foreign drive/UNC on Unix.
pub fn validate_relative(path: &Path) -> io::Result<()> {
    let raw = path.to_str().ok_or_else(invalid)?;
    for part in raw.split(|c| c == '/' || cfg!(windows) && c == '\\') {
        component(part)?;
    }
    Ok(())
}

pub fn validate_absolute(path: &Path) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(invalid());
    }
    let raw = path.to_str().ok_or_else(invalid)?;
    let rest = match path.components().next() {
        Some(Component::Prefix(p)) => {
            if !matches!(
                p.kind(),
                std::path::Prefix::Disk(_)
                    | std::path::Prefix::UNC(_, _)
                    | std::path::Prefix::VerbatimDisk(_)
                    | std::path::Prefix::VerbatimUNC(_, _)
            ) {
                return Err(invalid());
            }
            raw.strip_prefix(p.as_os_str().to_str().ok_or_else(invalid)?)
                .ok_or_else(invalid)?
        }
        _ => raw,
    };
    let sep = |c| c == '/' || cfg!(windows) && c == '\\';
    let tail = rest.strip_prefix(sep).unwrap_or(rest);
    if !tail.is_empty() {
        for name in tail.split(sep) {
            component(name)?;
        }
    }
    Ok(())
}

#[derive(Debug)]
pub struct Directory(Dir);

impl Directory {
    /// The host supplies the absolute grant, not the caller's current working
    /// directory. Do not follow a substituted link even in the grant itself.
    pub fn open(path: &Path) -> io::Result<Self> {
        validate_absolute(path)?;
        let root = path.ancestors().last().ok_or_else(invalid)?;
        let mut dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
        for part in path.strip_prefix(root).map_err(|_| invalid())?.components() {
            if let Component::Normal(name) = part {
                dir = dir.open_dir_nofollow(name)?;
            } else {
                return Err(invalid());
            }
        }
        Ok(Self(dir))
    }

    pub fn entry(&self, rel: &Path) -> io::Result<Entry> {
        validate_relative(rel)?;
        let mut dir = self.0.try_clone()?;
        let mut parts = rel.iter().peekable();
        while let Some(name) = parts.next() {
            if parts.peek().is_none() {
                return Ok(Entry {
                    dir,
                    name: name.to_owned(),
                });
            }
            dir = dir.open_dir_nofollow(name)?;
        }
        Err(invalid())
    }

    fn here(self) -> Entry {
        Entry {
            dir: self.0,
            name: OsString::from("."),
        }
    }

    pub fn mkdir_all(&self, rel: &Path) -> io::Result<()> {
        validate_relative(rel)?;
        let mut parent = self.0.try_clone()?;
        for name in rel.iter() {
            match parent.create_dir(name) {
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => (),
                result => result?,
            }
            parent = parent.open_dir_nofollow(name)?;
        }
        Ok(())
    }
}

pub struct Entry {
    dir: Dir,
    name: OsString,
}

impl Entry {
    /// The grant can also name one file. Opening its parent here confers access
    /// only to that one leaf, never to a caller-selected sibling.
    pub fn authorized(scope: &Path, target: &Path) -> io::Result<Self> {
        validate_absolute(target)?;
        let rel = target.strip_prefix(scope).map_err(|_| invalid())?;
        if rel.as_os_str().is_empty() {
            validate_absolute(scope)?;
            if let (Some(parent), Some(name)) = (scope.parent(), scope.file_name()) {
                return Directory::open(parent)?.entry(name.as_ref());
            }
            return Ok(Directory::open(scope)?.here());
        }
        Directory::open(scope)?.entry(rel)
    }

    pub fn metadata(&self) -> io::Result<Metadata> {
        let meta = self.dir.symlink_metadata(&self.name)?;
        if !(meta.is_file() || meta.is_dir()) {
            return Err(invalid());
        }
        Ok(meta)
    }

    fn file(&self, options: &mut OpenOptions) -> io::Result<File> {
        // Never truncate by pathname. Verify the opened handle is regular first.
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = self
            .dir
            .open_with(&self.name, options.follow(FollowSymlinks::No))?
            .into_std();
        if !file.metadata()?.is_file() {
            return Err(invalid());
        }
        Ok(file)
    }

    pub fn read(&self) -> io::Result<File> {
        self.file(OpenOptions::new().read(true))
    }

    pub fn write(&self, append: bool) -> io::Result<File> {
        let file = self.file(OpenOptions::new().create(true).write(true).append(append))?;
        if !append {
            file.set_len(0)?;
        }
        Ok(file)
    }

    pub fn mkdir(&self) -> io::Result<()> {
        self.dir.create_dir(&self.name)
    }

    pub fn list(&self) -> io::Result<Vec<(OsString, bool)>> {
        self.dir
            .open_dir_nofollow(&self.name)?
            .entries()?
            .map(|entry| {
                let entry = entry?;
                Ok((entry.file_name(), entry.file_type()?.is_dir()))
            })
            .collect()
    }

    pub fn remove(&self, recursive: bool) -> io::Result<()> {
        if self.name == OsStr::new(".") {
            return Err(invalid());
        }
        if self.metadata()?.is_dir() {
            if recursive {
                self.dir.remove_dir_all(&self.name)
            } else {
                self.dir.remove_dir(&self.name)
            }
        } else {
            self.dir.remove_file(&self.name)
        }
    }

    pub fn rename(&self, dst: &Self) -> io::Result<()> {
        if self.name == OsStr::new(".") || dst.name == OsStr::new(".") {
            return Err(invalid());
        }
        self.metadata()?;
        match dst.metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            other => {
                other?;
            }
        }
        self.dir.rename(&self.name, &dst.dir, &dst.name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn relative_operands_are_validated_before_any_creation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = Directory::open(&tmp.path().canonicalize().unwrap()).unwrap();
        for invalid in ["", "a/../b", "a/./b", "a//b", "a/CON.txt", "a/file:stream"] {
            assert!(root.mkdir_all(Path::new(invalid)).is_err());
        }
        assert!(!tmp.path().join("a").exists());
        root.mkdir_all(Path::new("site/assets")).unwrap();
        let entry = root.entry(Path::new("site/assets/one")).unwrap();
        entry.write(false).unwrap().write_all(b"ok").unwrap();
        assert_eq!(entry.metadata().unwrap().len(), 2);
        let mut body = String::new();
        entry.read().unwrap().read_to_string(&mut body).unwrap();
        assert_eq!(body, "ok");
    }

    #[cfg(unix)]
    #[test]
    fn replacing_the_grant_path_does_not_retarget_an_open_capability() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let site = base.join("site");
        let other = base.join("other");
        std::fs::create_dir(&site).unwrap();
        std::fs::create_dir(&other).unwrap();
        let pinned = Directory::open(&site).unwrap();
        std::fs::rename(&site, base.join("original")).unwrap();
        std::os::unix::fs::symlink(&other, &site).unwrap();
        pinned
            .entry(Path::new("asset"))
            .unwrap()
            .write(false)
            .unwrap()
            .write_all(b"ok")
            .unwrap();
        assert!(base.join("original/asset").is_file());
        assert!(!other.join("asset").exists());
        assert!(Directory::open(&site).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn junctions_cannot_be_read_through_or_used_for_creation() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = tmp.path().join("linked-dir");
        let status = crate::create_command("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(status.status.success());
        let root = Directory::open(&tmp.path().canonicalize().unwrap()).unwrap();
        assert!(root.entry(Path::new("linked-dir/file")).is_err());
        assert!(root.mkdir_all(Path::new("linked-dir/new")).is_err());
        assert!(!outside.path().join("new").exists());
    }
}
