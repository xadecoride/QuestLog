//! QuestLog Vault filesystem bridge (atom 5.1.02).
//!
//! `vault_fs` is the std-only core: vault-relative path validation,
//! canonicalize-based containment (symlink escape rejected), LF/BOM
//! normalization and atomic writes via `.questlog/tmp/<id>.tmp`, `sync_all()`
//! and `rename`. The `#[tauri::command]` wrappers live behind the `tauri`
//! feature until the full Tauri 2 app crate lands in 6.3.01.

pub mod git_bridge;
pub mod keyring_store;
pub mod vault_fs;
