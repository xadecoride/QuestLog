//! QuestLog Vault filesystem bridge (atom 5.1.02).
//!
//! `vault_fs` is the std-only core: vault-relative path validation,
//! canonicalize-based containment (symlink escape rejected), LF/BOM
//! normalization and atomic writes via `.questlog/tmp/<id>.tmp`, `sync_all()`
//! and `rename`. The `#[tauri::command]` wrappers live behind the `tauri`
//! feature until the full Tauri 2 app crate lands in 6.3.01.

#[cfg(feature = "ai-http")]
pub mod ai_http;
pub mod git_bridge;
pub mod keyring_store;
pub mod mobile;
pub mod saf_bridge;
pub mod vault_fs;

/// Tauri 2 application entry (atom 6.3.01). Compiled only with the `tauri`
/// feature so the std core stays testable without webkit/glib development
/// libraries; the `questlog` binary target requires this feature.
#[cfg(feature = "tauri")]
pub mod app {
    use crate::vault_fs;
    #[cfg(feature = "git2")]
    use crate::git_bridge;

    #[cfg(feature = "git2")]
    #[cfg_attr(mobile, tauri::mobile_entry_point)]
    pub fn run() {
        let builder = crate::saf_bridge::attach(
            tauri::Builder::default().plugin(tauri_plugin_dialog::init()),
        );
        builder
            .invoke_handler(tauri::generate_handler![
                crate::ai_http::ai_request,
                crate::ai_http::ai_cancel,
                vault_fs::tauri_commands::vault_stat,
                vault_fs::tauri_commands::vault_read_text,
                vault_fs::tauri_commands::vault_write_atomic,
                vault_fs::tauri_commands::vault_read_bytes,
                vault_fs::tauri_commands::vault_write_bytes_atomic,
                vault_fs::tauri_commands::vault_append_jsonl,
                vault_fs::tauri_commands::vault_delete_file,
                vault_fs::tauri_commands::vault_list_files,
                git_bridge::git_init,
                git_bridge::git_clone,
                git_bridge::git_status,
                git_bridge::git_diff,
                git_bridge::git_list_branches,
                git_bridge::git_checkout_branch,
                git_bridge::git_commit,
                git_bridge::git_pull,
                git_bridge::git_push,
                git_bridge::git_resolve_conflict
            ])
            .run(tauri::generate_context!())
            .expect("error while running QuestLog");
    }

    #[cfg(not(feature = "git2"))]
    #[cfg_attr(mobile, tauri::mobile_entry_point)]
    pub fn run() {
        let builder = crate::saf_bridge::attach(
            tauri::Builder::default().plugin(tauri_plugin_dialog::init()),
        );
        builder
            .invoke_handler(tauri::generate_handler![
                crate::ai_http::ai_request,
                crate::ai_http::ai_cancel,
                vault_fs::tauri_commands::vault_stat,
                vault_fs::tauri_commands::vault_read_text,
                vault_fs::tauri_commands::vault_write_atomic,
                vault_fs::tauri_commands::vault_read_bytes,
                vault_fs::tauri_commands::vault_write_bytes_atomic,
                vault_fs::tauri_commands::vault_append_jsonl,
                vault_fs::tauri_commands::vault_delete_file,
                vault_fs::tauri_commands::vault_list_files
            ])
            .run(tauri::generate_context!())
            .expect("error while running QuestLog");
    }
}
