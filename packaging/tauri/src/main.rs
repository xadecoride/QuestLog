//! QuestLog desktop entry point (atom 6.3.01).
//!
//! The binary target requires the `tauri` feature (see Cargo.toml
//! `required-features`), so plain `cargo test`/`cargo clippy` of the library
//! never need webkit/glib development libraries.

fn main() {
    questlog_vault_fs::app::run();
}
