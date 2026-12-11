//! Mobile entry point (atom 6.3.02).
//!
//! On Android/iOS the app shares the exact same command surface as desktop
//! (`vault_*` filesystem bridge with canonicalize containment, `git_*`
//! libgit2 bridge behind the `git2` feature). The only mobile-specific
//! behavior lives outside Rust: the SAF bridge plugin (Kotlin, under
//! `gen/android`) owns the external tree and the app-private mirror, and
//! the frontend lifecycle hook flushes dirty mirror buffers on pause.

/// No-op marker so the module is present in `cargo doc`/tests on desktop.
/// The real entry point is `crate::app::run`, annotated with
/// `#[cfg_attr(mobile, tauri::mobile_entry_point)]` in lib.rs.
pub const MOBILE_ABI_FILTERS: &[&str] = &["arm64-v8a", "x86_64"];
