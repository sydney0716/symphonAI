package app.symphonai.secure

import android.content.Context
import android.net.http.SslError
import android.webkit.ClientCertRequest
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private const val previewProfile = "SymphonAI-Preview"

internal suspend fun clearPreviewCredentials() = kotlinx.coroutines.suspendCancellableCoroutine<Unit> { done ->
    WebView.clearClientCertPreferences(null)
    val cookies = if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        ProfileStore.getInstance().getProfile(previewProfile)?.cookieManager
    } else CookieManager.getInstance()
    if (cookies == null) done.resumeWith(Result.success(Unit))
    else cookies.removeAllCookies {
        cookies.flush()
        done.resumeWith(Result.success(Unit))
    }
}

private fun HttpUrl.acceptsPreviewCertificate(hostname: String, requestPort: Int): Boolean {
    if (requestPort != port) return false
    val name = hostname.lowercase()
    if (name == host) return true
    val suffix = ".$host"
    if (!name.endsWith(suffix)) return false
    val label = name.removeSuffix(suffix)
    val previewPort = label.toIntOrNull() ?: return false
    return previewPort in 1..65535 && label == previewPort.toString()
}

class PreviewView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    override val shouldUseAndroidLayout = true
    private val onStatus by EventDispatcher<Map<String, String>>()
    private val prefs = context.getSharedPreferences("symphonai", Context.MODE_PRIVATE)
    private var source: String? = null
    private var browser: WebView? = null

    fun open(address: String?) {
        if (source == address) return
        dispose()
        source = address
        if (address == null) return
        val server = runCatching { serverUrl(prefs.getString("server", "").orEmpty()) }.getOrNull()
        val target = address.toHttpUrlOrNull()
        if (server == null || target == null || !target.isHttps || target.username.isNotEmpty() ||
            target.password.isNotEmpty() || target.host == server.host ||
            !server.acceptsPreviewCertificate(target.host, target.port)) {
            onStatus(mapOf("message" to "This preview address is unavailable."))
            return
        }
        val material = runCatching { DeviceKeys().material(requireNotNull(prefs.getString("key", null))) }.getOrNull()
        if (material == null) {
            onStatus(mapOf("message" to "Pair this device again to open the preview."))
            return
        }
        val view = WebView(context)
        browser = view
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) WebViewCompat.setProfile(view, previewProfile)
        else CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        // On older providers this is the only WebView in the app; the native API uses OkHttp.
        @Suppress("SetJavaScriptEnabled")
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = request.url.scheme != "https"
            override fun onReceivedClientCertRequest(view: WebView, request: ClientCertRequest) {
                if (server.acceptsPreviewCertificate(request.host, request.port)) request.proceed(material.key, material.chain)
                else request.cancel()
            }
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
                if (view.url == null || error.url == view.url) onStatus(mapOf("message" to "TLS refused this preview."))
            }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) onStatus(mapOf("message" to "This preview is unavailable."))
            }
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame) onStatus(mapOf("message" to "This preview is unavailable."))
            }
        }
        addView(view, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        view.loadUrl(target.toString())
    }

    fun reload() {
        onStatus(mapOf("message" to ""))
        browser?.reload()
    }

    fun back() {
        val view = browser
        if (view?.canGoBack() == true) view.goBack()
        else onStatus(mapOf("message" to "back"))
    }

    fun dispose() {
        val view = browser ?: return
        browser = null
        view.stopLoading()
        removeView(view)
        view.destroy()
    }
}
