//! Credential storage by opaque `credentialRef` (atom 6.1.01).
//!
//! Git tokens and SSH material live in the OS keyring (Keychain / Secret
//! Service / Android Keystore), addressed only by an opaque reference. The
//! vault files and `.git/config` never contain credential material: remote
//! URLs are stored sanitized, and the reference itself is validated to be a
//! plain identifier.

use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialError {
    InvalidRef,
    NotFound,
    Unavailable,
}

impl CredentialError {
    pub fn code(&self) -> &'static str {
        match self {
            CredentialError::InvalidRef => "GIT_AUTH_REQUIRED",
            CredentialError::NotFound => "GIT_AUTH_REQUIRED",
            CredentialError::Unavailable => "GIT_IO_ERROR",
        }
    }
}

pub type CredentialResult<T> = Result<T, CredentialError>;

pub trait CredentialStore: Send + Sync {
    fn get(&self, credential_ref: &str) -> CredentialResult<String>;
    fn set(&self, credential_ref: &str, secret: &str) -> CredentialResult<()>;
    fn delete(&self, credential_ref: &str) -> CredentialResult<()>;
}

pub fn validate_credential_ref(credential_ref: &str) -> CredentialResult<()> {
    let valid = !credential_ref.is_empty()
        && credential_ref.len() <= 128
        && credential_ref
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if valid {
        Ok(())
    } else {
        Err(CredentialError::InvalidRef)
    }
}

/// In-memory credential store for tests and the browser dev shell.
/// Secrets never leave this process map and are never persisted to disk.
#[derive(Default)]
pub struct MemoryCredentialStore {
    values: Mutex<HashMap<String, String>>,
}

impl MemoryCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl CredentialStore for MemoryCredentialStore {
    fn get(&self, credential_ref: &str) -> CredentialResult<String> {
        validate_credential_ref(credential_ref)?;
        self.values
            .lock()
            .map_err(|_| CredentialError::Unavailable)?
            .get(credential_ref)
            .cloned()
            .ok_or(CredentialError::NotFound)
    }

    fn set(&self, credential_ref: &str, secret: &str) -> CredentialResult<()> {
        validate_credential_ref(credential_ref)?;
        if secret.is_empty() {
            return Err(CredentialError::InvalidRef);
        }
        self.values
            .lock()
            .map_err(|_| CredentialError::Unavailable)?
            .insert(credential_ref.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, credential_ref: &str) -> CredentialResult<()> {
        validate_credential_ref(credential_ref)?;
        self.values
            .lock()
            .map_err(|_| CredentialError::Unavailable)?
            .remove(credential_ref);
        Ok(())
    }
}

/// OS keyring-backed store (feature `os-secrets`, enabled by the Tauri app
/// crate in 6.3.01). Without the feature this type is unavailable and the
/// bridge reports GIT_AUTH_REQUIRED instead of falling back to plaintext.
#[cfg(feature = "os-secrets")]
pub struct OsKeyringStore;

#[cfg(feature = "os-secrets")]
impl OsKeyringStore {
    fn entry(credential_ref: &str) -> CredentialResult<keyring::Entry> {
        validate_credential_ref(credential_ref)?;
        keyring::Entry::new("questlog-git", credential_ref).map_err(|_| CredentialError::Unavailable)
    }
}

#[cfg(feature = "os-secrets")]
impl CredentialStore for OsKeyringStore {
    fn get(&self, credential_ref: &str) -> CredentialResult<String> {
        Self::entry(credential_ref)?.get_password().map_err(|_| CredentialError::NotFound)
    }

    fn set(&self, credential_ref: &str, secret: &str) -> CredentialResult<()> {
        if secret.is_empty() {
            return Err(CredentialError::InvalidRef);
        }
        Self::entry(credential_ref)?
            .set_password(secret)
            .map_err(|_| CredentialError::Unavailable)
    }

    fn delete(&self, credential_ref: &str) -> CredentialResult<()> {
        Self::entry(credential_ref)?
            .delete_credential()
            .map_err(|_| CredentialError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_roundtrip_and_ref_validation() {
        let store = MemoryCredentialStore::new();
        store.set("github-main", "token-value").expect("set");
        assert_eq!(store.get("github-main").expect("get"), "token-value");
        assert_eq!(store.get("missing"), Err(CredentialError::NotFound));
        assert_eq!(store.set("../evil", "x"), Err(CredentialError::InvalidRef));
        assert_eq!(store.set("ok", ""), Err(CredentialError::InvalidRef));
        store.delete("github-main").expect("delete");
        assert_eq!(store.get("github-main"), Err(CredentialError::NotFound));
    }
}
