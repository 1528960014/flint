//! Read an existing generic OS credential without prompting or unlocking.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    Present,
    Absent,
    Locked,
}

/// Projects the secret while it is borrowed from the OS or Secret Service.
/// Use `None` to probe presence without decoding any credential bytes.
pub async fn observe<T: Send + 'static>(
    service: &str,
    account: &str,
    project: Option<fn(&[u8]) -> T>,
) -> (Presence, Option<T>) {
    platform::observe(service, account, project).await
}

#[cfg(windows)]
mod platform {
    use super::Presence;
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::ERROR_NOT_FOUND,
            Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC},
        },
    };

    pub(super) async fn observe<T: Send + 'static>(
        service: &str,
        account: &str,
        project: Option<fn(&[u8]) -> T>,
    ) -> (Presence, Option<T>) {
        let target: Vec<_> = service
            .encode_utf16()
            .chain([b':' as u16])
            .chain(account.encode_utf16())
            .chain([0])
            .collect();
        tokio::task::spawn_blocking(move || {
            struct Credential(*mut CREDENTIALW);
            impl Drop for Credential {
                fn drop(&mut self) {
                    unsafe { CredFree(self.0.cast()) };
                }
            }

            let mut credential = std::ptr::null_mut();
            match unsafe {
                CredReadW(
                    PCWSTR(target.as_ptr()),
                    CRED_TYPE_GENERIC,
                    None,
                    &mut credential,
                )
            } {
                Ok(()) => {
                    let credential = Credential(credential);
                    let metadata = project.and_then(|project| {
                        let blob = unsafe { &*credential.0 };
                        let size = blob.CredentialBlobSize as usize;
                        (size != 0 && !blob.CredentialBlob.is_null()).then(|| {
                            project(unsafe {
                                std::slice::from_raw_parts(blob.CredentialBlob, size)
                            })
                        })
                    });
                    (Presence::Present, metadata)
                }
                Err(error) if error.code() == ERROR_NOT_FOUND.to_hresult() => {
                    (Presence::Absent, None)
                }
                Err(_) => (Presence::Locked, None),
            }
        })
        .await
        .unwrap_or((Presence::Locked, None))
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Presence;
    use core_foundation::{
        base::{CFType, CFTypeRef, TCFType},
        boolean::CFBoolean,
        data::CFData,
        dictionary::{CFDictionary, CFDictionaryRef},
        string::{CFString, CFStringRef},
    };

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecClass: CFStringRef;
        static kSecClassGenericPassword: CFStringRef;
        static kSecAttrService: CFStringRef;
        static kSecAttrAccount: CFStringRef;
        static kSecReturnData: CFStringRef;
        static kSecUseAuthenticationUI: CFStringRef;
        static kSecUseAuthenticationUIFail: CFStringRef;
        fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    }

    fn query(
        service: &CFString,
        account: &CFString,
        read_data: bool,
    ) -> (Presence, Option<CFData>) {
        // Also suppress legacy Keychain ACL prompts on a data read.
        let key = |value| unsafe { CFString::wrap_under_get_rule(value) };
        let pairs = unsafe {
            [
                (key(kSecClass), key(kSecClassGenericPassword).as_CFType()),
                (key(kSecAttrService), service.as_CFType()),
                (key(kSecAttrAccount), account.as_CFType()),
                (
                    key(kSecUseAuthenticationUI),
                    key(kSecUseAuthenticationUIFail).as_CFType(),
                ),
                (key(kSecReturnData), CFBoolean::from(read_data).as_CFType()),
            ]
        };
        let query = CFDictionary::from_CFType_pairs(&pairs);
        let mut result = std::ptr::null();
        let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
        let data = (!result.is_null())
            .then(|| unsafe { CFType::wrap_under_create_rule(result) }.downcast_into::<CFData>())
            .flatten();
        let presence = match status {
            0 => Presence::Present,
            -25300 => Presence::Absent, // errSecItemNotFound
            _ => Presence::Locked,
        };
        (presence, data)
    }

    pub(super) async fn observe<T: Send + 'static>(
        service: &str,
        account: &str,
        project: Option<fn(&[u8]) -> T>,
    ) -> (Presence, Option<T>) {
        let service = service.to_owned();
        let account = account.to_owned();
        tokio::task::spawn_blocking(move || {
            let service = CFString::new(&service);
            let account = CFString::new(&account);
            if let Some(project) = project {
                let (presence, data) = query(&service, &account, true);
                if presence == Presence::Present {
                    return (presence, data.map(|data| project(data.bytes())));
                }
                let (attributes, _) = query(&service, &account, false);
                if attributes == Presence::Absent && presence == Presence::Locked {
                    return (presence, None);
                }
                return (attributes, None);
            }
            (query(&service, &account, false).0, None)
        })
        .await
        .unwrap_or((Presence::Locked, None))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::{collections::HashMap, time::Duration};

    use secret_service::{EncryptionType, SecretService};

    use super::Presence;

    pub(super) async fn observe<T: Send + 'static>(
        service: &str,
        account: &str,
        project: Option<fn(&[u8]) -> T>,
    ) -> (Presence, Option<T>) {
        tokio::time::timeout(Duration::from_secs(2), async {
            let keyring = SecretService::connect(EncryptionType::Dh).await.ok()?;
            let items = keyring
                .search_items(HashMap::from([("service", service), ("username", account)]))
                .await
                .ok()?;
            if let Some(item) = items.unlocked.first() {
                // GetSecret never prompts even if the item locks after SearchItems.
                let metadata = match project {
                    Some(project) => item.get_secret().await.ok().map(|secret| project(&secret)),
                    None => None,
                };
                Some((Presence::Present, metadata))
            } else if items.locked.is_empty() {
                Some((Presence::Absent, None))
            } else {
                Some((Presence::Locked, None))
            }
        })
        .await
        .ok()
        .flatten()
        .unwrap_or((Presence::Locked, None))
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
mod platform {
    use super::Presence;

    pub(super) async fn observe<T: Send + 'static>(
        _: &str,
        _: &str,
        _: Option<fn(&[u8]) -> T>,
    ) -> (Presence, Option<T>) {
        (Presence::Locked, None)
    }
}
