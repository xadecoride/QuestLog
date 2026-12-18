//! Android SAF bridge plugin registration (atoms 5.1.03 / 6.3.02).
//!
//! The Kotlin class `app.questlog.SafBridgePlugin` lives in the checked-in
//! Android scaffold (`gen/android/app/src/main/kotlin/app/questlog/`). The
//! release workflow preserves that file across `cargo tauri android init`;
//! this module registers it with the Tauri mobile plugin manager on Android
//! so the TS side can reach it as `plugin:saf-bridge|<command>`.
//!
//! Compiled only for Android with the `tauri` feature; on desktop and in the
//! std-only `cargo test` builds the module is empty and `attach` is a no-op.
//! Real-device/emulator execution of the SAF bridge is not verified in this
//! environment (no Android SDK/NDK) — see CLAUDE.md §11 and AUDIT_REPORT.md.

#[cfg(all(feature = "tauri", target_os = "android"))]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("saf-bridge")
        .setup(|_app, api| {
            api.register_android_plugin("app.questlog", "SafBridgePlugin")?;
            Ok(())
        })
        .build()
}

/// Adds the Android SAF plugin to the builder. No-op on every other target.
#[cfg(feature = "tauri")]
pub fn attach<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    #[cfg(target_os = "android")]
    {
        builder.plugin(plugin())
    }
    #[cfg(not(target_os = "android"))]
    {
        builder
    }
}
