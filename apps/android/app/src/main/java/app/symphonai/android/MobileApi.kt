package app.symphonai.android

import android.content.Context
import android.net.Uri
import android.security.keystore.KeyProperties
import android.security.keystore.KeyProtection
import java.io.ByteArrayInputStream
import java.io.IOException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.UUID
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
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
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
import java.net.Socket
import java.util.concurrent.TimeUnit

@Serializable internal data class Computer(val id: String, val title: String, val state: String)
@Serializable internal data class Info(val apiVersion: Int, val serverVersion: String = "", val computers: List<Computer> = emptyList())
@Serializable internal data class Workspace(val id: String, val title: String)
@Serializable internal data class Workspaces(val workspaces: List<Workspace>)
@Serializable internal data class Conversation(val id: String, val title: String, val running: Boolean = false, val waiting: Boolean = false, val updatedAt: Long = 0)
@Serializable internal data class Conversations(val conversations: List<Conversation>)
@Serializable internal data class TranscriptItem(val id: String, val time: Long, val kind: String, val text: String? = null,
    val name: String? = null, val summary: String? = null, val state: String? = null, val excerpt: String? = null)
@Serializable internal data class Transcript(val items: List<TranscriptItem>, val before: String? = null, val running: Boolean = false)
@Serializable internal data class MobileEvent(val type: String, val computer: String? = null, val session: String? = null)
@Serializable internal data class EventFrame(val seq: Long, val event: MobileEvent)
@Serializable internal data class Route(val computer: String, val id: String, val title: String, val parent: String? = null)
@Serializable internal data class SendBody(val text: String, val requestId: String = UUID.randomUUID().toString(), val workspace: String? = null)
@Serializable internal data class Created(val id: String)
@Serializable private data class ErrorBody(val error: String)

internal class ApiError(val status: Int, message: String) : IOException(message)
internal class CertificateError(message: String) : IOException(message)
internal val wire = Json { ignoreUnknownKeys = true; explicitNulls = false }

internal fun serverUrl(value: String): HttpUrl {
    val url = value.trim().toHttpUrlOrNull() ?: throw ApiError(400, "Enter the HTTPS server address.")
    if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() || url.encodedPath != "/" ||
        url.query != null || url.fragment != null || !Regex("[a-z0-9][a-z0-9-]{0,62}\\.duckdns\\.org").matches(url.host)) {
        throw ApiError(400, "Enter the HTTPS DuckDNS address shown on your Mac.")
    }
    return url
}

internal data class KeyMaterial(val key: PrivateKey, val chain: Array<X509Certificate>)

internal class DeviceKeys(private val context: Context) {
    private fun androidStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun import(url: HttpUrl, uri: Uri, password: CharArray): String {
        val source = context.contentResolver.openInputStream(uri) ?: throw CertificateError("The selected file could not be opened.")
        var collected = ByteArray(0)
        val staging = ByteArray(1024 * 1024 + 1)
        try {
            val count = source.use { stream ->
                var offset = 0
                while (offset < staging.size) {
                    val read = stream.read(staging, offset, staging.size - offset)
                    if (read < 0) break
                    offset += read
                }
                offset
            }
            if (count == 0 || count == staging.size) throw CertificateError("Choose a valid PKCS #12 file under 1 MB.")
            collected = staging.copyOf(count)
            val archive = KeyStore.getInstance("PKCS12")
            try { ByteArrayInputStream(collected).use { archive.load(it, password) } }
            catch (_: IOException) { throw CertificateError("The passphrase is incorrect or the certificate file is damaged.") }
            val entry = archive.aliases().toList().filter(archive::isKeyEntry).singleOrNull()
                ?: throw CertificateError("The file must contain exactly one device key.")
            val key = archive.getKey(entry, password) as? PrivateKey ?: throw CertificateError("The device key is missing.")
            val chain = archive.getCertificateChain(entry) ?: throw CertificateError("The device certificate is missing.")
            val store = androidStore()
            // Conscrypt can pass a precomputed TLS handshake digest to the key provider.
            val protection = KeyProtection.Builder(KeyProperties.PURPOSE_SIGN)
                .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
            when (key.algorithm.uppercase()) {
                "RSA" -> protection.setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1, KeyProperties.SIGNATURE_PADDING_RSA_PSS)
                "EC" -> Unit
                else -> throw CertificateError("This device key type is not supported.")
            }
            val origin = "${url.host}:${url.port}"
            val alias = "symphonai.${MessageDigest.getInstance("SHA-256").digest(origin.toByteArray()).take(12).joinToString("") { "%02x".format(it) }}.${UUID.randomUUID()}"
            try { store.setEntry(alias, KeyStore.PrivateKeyEntry(key, chain), protection.build()) }
            catch (_: Exception) { throw CertificateError("Android could not import the device key into the Keystore.") }
            if (material(alias).key.encoded != null) {
                store.deleteEntry(alias)
                throw CertificateError("Android did not return a protected device key.")
            }
            return alias
        } finally {
            staging.fill(0)
            collected.fill(0)
            password.fill('\u0000')
        }
    }

    fun material(alias: String): KeyMaterial {
        val store = androidStore()
        val key = store.getKey(alias, null) as? PrivateKey ?: throw CertificateError("Choose your device certificate again.")
        val chain = store.getCertificateChain(alias)?.map { it as X509Certificate }?.toTypedArray()
            ?: throw CertificateError("Choose your device certificate again.")
        return KeyMaterial(key, chain)
    }

    fun remove(alias: String?) { if (alias != null) androidStore().deleteEntry(alias) }
}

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

    private fun url(path: List<String>, query: Map<String, String?> = emptyMap()) = base.newBuilder().addPathSegment("v1").apply {
        path.forEach(::addPathSegment)
        query.forEach { (key, value) -> if (value != null) addQueryParameter(key, value) }
    }.build()
    private fun computer(id: String, vararg path: String) = listOf("computers", id, *path)

    private suspend fun exchange(path: List<String>, query: Map<String, String?> = emptyMap(), post: String? = null): String {
        val request = Request.Builder().url(url(path, query)).apply { if (post != null) post(post.toRequestBody(jsonType)) }.build()
        return suspendCancellableCoroutine { continuation ->
            val call = http.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { if (continuation.isActive) continuation.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    try {
                        val result = response.use {
                            if (it.code == 401) throw ApiError(401, "TLS refused this device. It may have been removed on the Mac.")
                            if (path == listOf("info") && it.code in listOf(302, 404, 405)) throw ApiError(it.code, "Update SymphonAI on the server.")
                            val content = it.body?.string().orEmpty()
                            if (!it.isSuccessful) throw ApiError(it.code, wire.decodeFromStringOrNull<ErrorBody>(content)?.error ?: "Request failed (${it.code}).")
                            content
                        }
                        if (continuation.isActive) continuation.resume(result)
                    } catch (error: Exception) { if (continuation.isActive) continuation.resumeWithException(error) }
                }
            })
        }
    }

    suspend fun info(): Info {
        val response = exchange(listOf("info"))
        val info = wire.decodeFromStringOrNull<Info>(response) ?: throw ApiError(400, "Update SymphonAI on the server.")
        if (info.apiVersion > 1) throw ApiError(400, "Update the Android app.")
        if (info.apiVersion < 1) throw ApiError(400, "Update SymphonAI on the server.")
        return info
    }
    suspend fun workspaces(id: String) = wire.decodeFromString<Workspaces>(exchange(computer(id, "workspaces"))).workspaces
    suspend fun conversations(id: String, workspace: String) = wire.decodeFromString<Conversations>(exchange(computer(id, "workspaces", workspace, "conversations"))).conversations
    suspend fun transcript(route: Route, before: String? = null) = wire.decodeFromString<Transcript>(exchange(computer(route.computer, "conversations", route.id), mapOf("before" to before, "parent" to route.parent)))
    suspend fun send(route: Route, body: SendBody) { exchange(computer(route.computer, "conversations", route.id, "messages"), post = wire.encodeToString(body)) }
    suspend fun stop(route: Route) { exchange(computer(route.computer, "conversations", route.id, "stop"), post = "{}") }
    suspend fun create(id: String, body: SendBody) = wire.decodeFromString<Created>(exchange(computer(id, "conversations"), post = wire.encodeToString(body))).id
    suspend fun decisions(id: String) = wire.decodeFromString<Decisions>(exchange(computer(id, "decisions"))).decisions
    suspend fun answer(id: String, decision: String, answer: Answer) {
        exchange(computer(id, "decisions", decision), post = wire.encodeToString(AnswerBody(answer)))
    }
    suspend fun agents(route: Route) = wire.decodeFromString<Agents>(exchange(computer(route.computer, "agents"), mapOf("conversation" to route.id)))
    suspend fun previews(id: String) = wire.decodeFromString<Previews>(exchange(computer(id, "previews"))).previews
    fun events(after: Long?, listener: WebSocketListener): WebSocket = http.newWebSocket(Request.Builder().url(url(listOf("events"), mapOf("after" to after?.toString()))).build(), listener)
    fun disconnect() {
        http.dispatcher.cancelAll()
        http.dispatcher.executorService.execute(http.connectionPool::evictAll)
    }
}

internal inline fun <reified T> Json.decodeFromStringOrNull(value: String): T? = runCatching { decodeFromString<T>(value) }.getOrNull()
