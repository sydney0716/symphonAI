package app.symphonai.android

import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

internal class PairingLink(val address: HttpUrl, val code: String) {
    companion object {
        fun parse(raw: String): PairingLink? {
            if (raw.length > 256) return null
            val uri = Uri.parse(raw)
            if (uri.scheme != "symphonai" || uri.encodedAuthority != "pair" || !uri.encodedPath.isNullOrEmpty() ||
                uri.fragment != null || uri.queryParameterNames != setOf("u", "c")) return null
            val code = uri.getQueryParameters("c").singleOrNull() ?: return null
            if (!Regex("[A-Za-z0-9_-]{22}").matches(code)) return null
            val address = uri.getQueryParameters("u").singleOrNull() ?: return null
            return runCatching { PairingLink(serverUrl(address), code) }.getOrNull()
        }
    }
}

@Serializable private data class PairingRequest(val code: String, val csr: String)
@Serializable internal data class IssuedDevice(val certificate: String, val chain: List<String>, val address: String, val computers: List<Computer>)

private val pairingHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false).callTimeout(25, TimeUnit.SECONDS).build()

internal suspend fun requestPairing(link: PairingLink, csr: String): IssuedDevice {
    val url = link.address.newBuilder().addPathSegments("v1/pair").build()
    val body = wire.encodeToString(PairingRequest(link.code, csr)).toRequestBody("application/json; charset=utf-8".toMediaType())
    val request = Request.Builder().url(url).post(body).build()
    // The default client uses Android's trust policy and offers no client certificate.
    return pairingHttp.newCall(request).readResponse { response ->
        if (!response.isSuccessful) throw ApiError(response.code, "Pairing refused. Create a new code on your Mac.")
        val input = response.body?.source() ?: throw CertificateError("The server did not return a device certificate.")
        if (input.request(16_385)) throw CertificateError("The certificate response is too large.")
        val issued = wire.decodeFromStringOrNull<IssuedDevice>(input.readUtf8())
            ?: throw CertificateError("The server did not return a device certificate.")
        if (serverUrl(issued.address) != link.address) throw CertificateError("The server returned a different pairing address.")
        issued
    }
}

internal class DeviceKeys {
    private fun androidStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun newAlias() = "symphonai.${UUID.randomUUID()}"

    fun createRequest(alias: String): String {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
            .build()
        val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        generator.initialize(spec)
        val pair = generator.generateKeyPair()
        if (pair.private.encoded != null) throw CertificateError("Android did not return a protected device key.")
        // PKCS #10 certificationRequestInfo: version 0, empty subject, SPKI, empty attributes.
        val requestInfo = der(0x30, der(0x02, byteArrayOf(0)) + der(0x30, byteArrayOf()) +
            pair.public.encoded + der(0xa0, byteArrayOf()))
        val signature = Signature.getInstance("SHA256withECDSA").apply { initSign(pair.private); update(requestInfo) }.sign()
        // ecdsa-with-SHA256 (1.2.840.10045.4.3.2), with absent parameters.
        val algorithm = der(0x30, der(0x06, byteArrayOf(0x2a, 0x86.toByte(), 0x48, 0xce.toByte(), 0x3d, 0x04, 0x03, 0x02)))
        val request = der(0x30, requestInfo + algorithm + der(0x03, byteArrayOf(0) + signature))
        val pem = Base64.encodeToString(request, Base64.NO_WRAP).chunked(64).joinToString("\n")
        return "-----BEGIN CERTIFICATE REQUEST-----\n$pem\n-----END CERTIFICATE REQUEST-----\n"
    }

    fun install(alias: String, issued: IssuedDevice) {
        val store = androidStore()
        val key = store.getKey(alias, null) as? PrivateKey ?: throw CertificateError("The device key is unavailable.")
        val factory = CertificateFactory.getInstance("X.509")
        val chain = (listOf(issued.certificate) + issued.chain).map {
            factory.generateCertificate(it.byteInputStream()) as X509Certificate
        }.toTypedArray()
        if (!chain.first().publicKey.encoded.contentEquals(store.getCertificate(alias).publicKey.encoded)) {
            throw CertificateError("The certificate does not match the device key.")
        }
        // Using the same Keystore key handle updates the chain in place.
        store.setKeyEntry(alias, key, null, chain)
    }

    fun material(alias: String): KeyMaterial {
        val store = androidStore()
        val key = store.getKey(alias, null) as? PrivateKey ?: throw CertificateError("Pair this device again.")
        val chain = store.getCertificateChain(alias)?.map { it as X509Certificate }?.toTypedArray()
            ?: throw CertificateError("Pair this device again.")
        return KeyMaterial(key, chain)
    }

    fun remove(alias: String?) { if (alias != null) androidStore().deleteEntry(alias) }
}

private fun der(tag: Int, body: ByteArray): ByteArray {
    // All PKCS #10 values here fit in a single DER length octet or its one-octet long form.
    require(body.size <= 255)
    val header = if (body.size < 128) byteArrayOf(tag.toByte(), body.size.toByte())
        else byteArrayOf(tag.toByte(), 0x81.toByte(), body.size.toByte())
    return header + body
}
