package app.symphonai.secure

import java.io.IOException
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import javax.net.ssl.KeyManager
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509KeyManager
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.net.Socket
import java.util.concurrent.TimeUnit

internal class ApiError(val status: Int, message: String) : IOException(message)
internal class CertificateError(message: String) : IOException(message)
private val dnsName = Regex("(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")

internal fun serverUrl(value: String): HttpUrl {
    val url = value.trim().toHttpUrlOrNull() ?: throw ApiError(400, "Enter the HTTPS server address.")
    if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() || url.encodedPath != "/" ||
        url.query != null || url.fragment != null || url.port < 1024 || url.host.length > 253 ||
        !dnsName.matches(url.host) || url.host.endsWith(".localhost") || url.host.endsWith(".local")) {
        throw ApiError(400, "Enter the HTTPS server address shown on your Mac.")
    }
    return url
}

internal data class KeyMaterial(val key: PrivateKey, val chain: Array<X509Certificate>)

private fun keyManager(material: KeyMaterial) = object : X509KeyManager {
    private val alias = "device"
    private fun supported(types: Array<out String>?) = types.orEmpty().any { it.equals(material.key.algorithm, true) ||
        (material.key.algorithm == "EC" && it.startsWith("EC_")) }
    override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = alias.takeIf { supported(keyType) }
    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) = keyType?.takeIf { supported(arrayOf(it)) }?.let { arrayOf(alias) }
    override fun getPrivateKey(alias: String?) = material.key.takeIf { alias == this.alias }
    override fun getCertificateChain(alias: String?) = material.chain.takeIf { alias == this.alias }
    override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
}

private fun tls(material: KeyMaterial): Pair<SSLSocketFactory, X509TrustManager> {
    val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(null as KeyStore?) }
    val trust = factory.trustManagers.filterIsInstance<X509TrustManager>().single()
    val context = SSLContext.getInstance("TLS").apply { init(arrayOf<KeyManager>(keyManager(material)), arrayOf(trust), null) }
    return context.socketFactory to trust
}

internal fun failureText(error: Throwable): String = when (error) {
    is ApiError -> error.message ?: "Request failed."
    is CertificateError -> error.message ?: "Device certificate unavailable."
    is SSLException -> "TLS refused the connection. Check the server certificate and whether this device is enrolled."
    else -> "No answer from the server. Check the address and network."
}

internal class MobileApi(private val base: HttpUrl, material: KeyMaterial) {
    private val http = tls(material).let { (socket, trust) -> OkHttpClient.Builder()
        .sslSocketFactory(socket, trust).followRedirects(false).followSslRedirects(false)
        .connectTimeout(8, TimeUnit.SECONDS).readTimeout(12, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS).build() }
    private val jsonType = "application/json; charset=utf-8".toMediaType()

    suspend fun request(method: String, path: String, body: String?): String {
        val url = base.resolve(path)
        if (url == null || url.host != base.host || url.port != base.port || !url.isHttps ||
            url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null ||
            !url.encodedPath.startsWith("/v1/") || url.encodedPath in setOf("/v1/pair", "/v1/events")) {
            throw ApiError(400, "Invalid request.")
        }
        val request = Request.Builder().url(url).apply {
            when (method) {
                "GET" -> get()
                "POST" -> post((body ?: "{}").toRequestBody(jsonType))
                else -> throw ApiError(400, "Invalid request.")
            }
        }.build()
        return http.newCall(request).readResponse {
            if (it.code == 401) throw ApiError(401, "This device is no longer enrolled.")
            if (url.encodedPath == "/v1/info" && it.code in listOf(302, 404, 405)) throw ApiError(it.code, "Update SymphonAI on the server.")
            val content = it.body?.string().orEmpty()
            if (!it.isSuccessful) throw ApiError(it.code, runCatching { JSONObject(content).getString("error") }.getOrDefault("The request failed."))
            if (url.encodedPath == "/v1/info") {
                val version = runCatching { JSONObject(content).optInt("apiVersion") }.getOrDefault(0)
                if (version > 1) throw ApiError(400, "Update the Android app.")
                if (version < 1) throw ApiError(400, "Update SymphonAI on the server.")
            }
            content
        }
    }

    suspend fun checkVersion() { request("GET", "/v1/info", null) }

    fun events(after: Long?, listener: WebSocketListener): WebSocket {
        val url = base.newBuilder().addPathSegments("v1/events").apply {
            if (after != null) addQueryParameter("after", after.toString())
        }.build()
        return http.newWebSocket(Request.Builder().url(url).build(), listener)
    }

    fun disconnect() {
        http.dispatcher.cancelAll()
        http.dispatcher.executorService.execute(http.connectionPool::evictAll)
    }
}

internal suspend fun <T> Call.readResponse(read: (Response) -> T): T = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isActive) continuation.resumeWithException(e)
        }
        override fun onResponse(call: Call, response: Response) {
            try {
                val result = response.use(read)
                if (continuation.isActive) continuation.resume(result)
            } catch (error: Exception) {
                if (continuation.isActive) continuation.resumeWithException(error)
            }
        }
    })
}
