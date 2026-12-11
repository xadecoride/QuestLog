package app.questlog.client

import android.os.Bundle
import android.webkit.WebView
import app.tauri.TauriActivity

/**
 * QuestLog mobile activity (atom 6.3.02 scaffold).
 *
 * - Hardware Back: forwarded to the web layer as a cancelable
 *   `questlog:back` CustomEvent; the frontend closes an open dialog/panel
 *   and calls `preventDefault()` when it consumes the press, otherwise the
 *   default back behavior (exit) applies.
 * - Lifecycle: onPause dispatches `questlog:pause` so the frontend flushes
 *   dirty SAF mirror buffers (`vaultLifecycle.flushAll`) before the process
 *   can be reclaimed.
 *
 * NOTE: generated Tauri Android projects normally own this file (produced
 * by `tauri android init`); this scaffold mirrors that shape and is wired
 * up by the CI matrix in 6.3.03, which can regenerate it with the CLI.
 * The SAF tree picker and the Kotlin SafBridgePlugin live in
 * `app.questlog.SafBridgePlugin` (5.1.03).
 */
class MainActivity : TauriActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
    }

    override fun onPause() {
        super.onPause()
        dispatchToWebView("window.dispatchEvent(new CustomEvent('questlog:pause'))")
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        dispatchToWebView(
            "window.dispatchEvent(new CustomEvent('questlog:back', {cancelable: true, detail: {handled: false}}))"
        )
        // The web layer sets `detail.handled` via preventDefault semantics on
        // the cancelable event; TauriActivity back handling for web history
        // remains the fallback when nothing consumes the press.
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    private fun dispatchToWebView(script: String) {
        val view: WebView? = try {
            this.webView
        } catch (_: Exception) {
            null
        }
        view?.evaluateJavascript(script, null)
    }
}
