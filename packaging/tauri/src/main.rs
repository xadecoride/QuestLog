//! QuestLog desktop entry point (atom 6.3.01).
//!
//! The binary target requires the `tauri` feature (see Cargo.toml
//! `required-features`), so plain `cargo test`/`cargo clippy` of the library
//! never need webkit/glib development libraries.
//!
//! Release builds use the Windows GUI subsystem so Windows users do not get a
//! console window behind the app (verified defect from v0.2.3: the inner
//! questlog.exe was PE32+ console).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    questlog_vault_fs::app::run();
}
