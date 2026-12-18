package app.questlog.client

import android.os.Bundle
import android.webkit.WebView
import app.tauri.TauriActivity

/**
 * QuestLog mobile activity (atom 6.3.02 scaffold).
 *
 * - Hardware Back: forwarded to the web layer as `questlog:back`; default
 *   back behavior remains the fallback (TauriActivity sets
 *   `handleBackNavigation = false`).
 * - Lifecycle: onPause dispatches `questlog:pause` so the frontend flushes
 *   dirty SAF mirror buffers (`vaultLifecycle.flushAll`) before the process
 *   can be reclaimed.
 *
 * The WebView is captured through WryActivity's public `onWebViewCreate`
 * callback; WryActivity's internal `mWebView` is private and must not be
 * accessed directly (the v0.2.x scaffold used a non-existent `webView`
 * property and could not compile in CI).
 */
class MainActivity : TauriActivity() {

    private var contentView: WebView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        contentView = webView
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
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    private fun dispatchToWebView(script: String) {
        contentView?.evaluateJavascript(script, null)
    }
}
