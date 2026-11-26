package app.symphonai.android

import android.net.http.SslError
import android.webkit.ClientCertRequest
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.serialization.Serializable
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Serializable internal data class Preview(val id: String, val name: String, val port: Int, val state: String, val address: String? = null)
@Serializable internal data class Previews(val previews: List<Preview>)

internal fun clearPreviewCredentials() {
    WebView.clearClientCertPreferences(null)
    CookieManager.getInstance().apply { removeAllCookies { flush() } }
}

private fun Preview.url(server: HttpUrl?): HttpUrl? {
    val url = address?.toHttpUrlOrNull() ?: return null
    if (server == null || !url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty()) return null
    return url.takeIf { it.host == "$port.${server.host}" && it.port == server.port }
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable internal fun PreviewScreen(state: MobileState, computer: String, close: () -> Unit) {
    val server = remember(state.address) { runCatching { serverUrl(state.address) }.getOrNull() }
    val previews = state.previews[computer].orEmpty()
    var selection by remember { mutableStateOf<Preview?>(null) }
    DisposableEffect(computer) {
        state.showPreviews(computer)
        onDispose { state.showPreviews(null) }
    }
    val chosen = selection
    val current = previews.firstOrNull { it.id == chosen?.id } ?: chosen
    val url = chosen?.url(server)
    val alias = state.alias
    if (chosen != null && url != null && server != null && alias != null) {
        if (!state.active) return
        val material = remember(alias) { runCatching { state.keys.material(alias) }.getOrNull() }
        WebPreview(chosen, current?.state, !state.isOnline(computer), url, server, material, back = { selection = null }, close)
        return
    }
    BackHandler(onBack = close)
    Scaffold(topBar = {
        TopAppBar(title = { Text("Preview") }, navigationIcon = { TextButton(onClick = close) { Text("Back") } })
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (!state.isOnline(computer)) StatusBar("Ubuntu is offline")
            LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (previews.isEmpty()) item {
                    Text(if (state.previewLoading) "Loading previews…" else "No phone previews", Modifier.padding(16.dp))
                }
                items(previews, key = { it.id }) { target ->
                    val canOpen = target.state == "running" && target.url(server) != null && state.isOnline(computer)
                    Column(Modifier.fillMaxWidth().clickable(enabled = canOpen) { selection = target }.padding(16.dp)) {
                        Text(target.name, style = MaterialTheme.typography.titleMedium)
                        Text("Port ${target.port} · ${target.state.replace('_', ' ')}", style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun WebPreview(target: Preview, state: String?, offline: Boolean, url: HttpUrl, server: HttpUrl,
    material: KeyMaterial?, back: () -> Unit, close: () -> Unit,
) {
    val context = LocalContext.current
    var tlsFailed by remember(url) { mutableStateOf(false) }
    val view = remember(url, server, material) {
        WebView(context).apply {
            // Preview apps run in a separate browser context and need script and DOM storage.
            @Suppress("SetJavaScriptEnabled")
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.setSupportMultipleWindows(false)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    request.url.scheme != "https" && request.url.scheme != "http"

                override fun onReceivedClientCertRequest(view: WebView, request: ClientCertRequest) {
                    val allowed = server.acceptsPreviewCertificate(request.host, request.port)
                    if (allowed && material != null) request.proceed(material.key, material.chain) else request.cancel()
                }

                override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                    handler.cancel()
                    tlsFailed = true
                }
            }
            loadUrl(url.toString())
        }
    }
    val goBack = { if (view.canGoBack()) view.goBack() else back() }
    BackHandler(onBack = goBack)
    DisposableEffect(view) {
        onDispose { view.stopLoading(); view.destroy() }
    }
    Scaffold(topBar = {
        TopAppBar(title = { Text(target.name, maxLines = 1) }, navigationIcon = { TextButton(onClick = goBack) { Text("Back") } },
            actions = {
                Row {
                    TextButton(onClick = { tlsFailed = false; view.reload() }) { Text("Reload") }
                    TextButton(onClick = close) { Text("Close") }
                }
            })
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            when {
                state == "stopped" -> StatusBar("Stopped on Ubuntu")
                offline -> StatusBar("Ubuntu is offline")
                tlsFailed -> StatusBar("TLS refused this preview")
            }
            AndroidView(factory = { view }, modifier = Modifier.fillMaxSize())
        }
    }
}
