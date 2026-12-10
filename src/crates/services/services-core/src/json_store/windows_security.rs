//! MoveFileExW keeps the incoming inode's DACL. Copy the existing target's
//! DACL onto the exclusive stage *before* writing any private content.
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use std::path::Path;
use windows::Win32::Foundation::{GENERIC_WRITE, HANDLE};
use windows::Win32::Security::{
    GetKernelObjectSecurity, GetSecurityDescriptorControl, SetKernelObjectSecurity,
    DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    SE_DACL_PROTECTED, UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows::Win32::Storage::FileSystem::{READ_CONTROL, WRITE_DAC};

pub(super) fn configure_stage(options: &mut OpenOptions) {
    options
        .access_mode(GENERIC_WRITE.0 | WRITE_DAC.0)
        .share_mode(0);
}

pub(super) fn preserve_target_dacl(path: &Path, stage: &File) -> io::Result<()> {
    let source = match OpenOptions::new().access_mode(READ_CONTROL.0).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut words = descriptor(&source)?;
    let sd = PSECURITY_DESCRIPTOR(words.as_mut_ptr().cast());
    let (mut control, mut revision) = (0, 0);
    // SAFETY: sd points to a live self-relative descriptor; stage owns the handle.
    unsafe {
        GetSecurityDescriptorControl(sd, &mut control, &mut revision).map_err(io::Error::other)?;
        let protection = if control & SE_DACL_PROTECTED.0 != 0 {
            PROTECTED_DACL_SECURITY_INFORMATION
        } else {
            UNPROTECTED_DACL_SECURITY_INFORMATION
        };
        SetKernelObjectSecurity(
            HANDLE(stage.as_raw_handle()),
            DACL_SECURITY_INFORMATION | protection,
            sd,
        )
        .map_err(io::Error::other)
    }
}

fn descriptor(file: &File) -> io::Result<Vec<u32>> {
    let handle = HANDLE(file.as_raw_handle());
    let mut size = 0;
    // SAFETY: handle outlives the call. First request the size, then supply a
    // DWORD-aligned buffer of at least that length.
    unsafe {
        let probe =
            GetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION.0, None, 0, &mut size);
        if size == 0 {
            probe.map_err(io::Error::other)?;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "empty security descriptor",
            ));
        }
        let mut words = vec![0u32; (size as usize).div_ceil(4)];
        let sd = PSECURITY_DESCRIPTOR(words.as_mut_ptr().cast());
        GetKernelObjectSecurity(
            handle,
            DACL_SECURITY_INFORMATION.0,
            Some(sd),
            size,
            &mut size,
        )
        .map_err(io::Error::other)?;
        Ok(words)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn strict_json_keeps_an_explicitly_protected_dacl() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        std::fs::write(&path, b"0").unwrap();
        let file = OpenOptions::new()
            .access_mode(READ_CONTROL.0 | WRITE_DAC.0)
            .open(&path)
            .unwrap();
        let mut acl = descriptor(&file).unwrap();
        // Change only this fixture's inheritance flag: a plain rename from a
        // newly created sibling would silently lose the protected descriptor.
        unsafe {
            SetKernelObjectSecurity(
                HANDLE(file.as_raw_handle()),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                PSECURITY_DESCRIPTOR(acl.as_mut_ptr().cast()),
            )
            .unwrap();
        }
        let before = descriptor(&file).unwrap();
        drop(file);
        super::super::JsonFileStore
            .write_atomic_strict(&path, &1)
            .await
            .unwrap();
        assert_eq!(descriptor(&File::open(path).unwrap()).unwrap(), before);
    }
}
