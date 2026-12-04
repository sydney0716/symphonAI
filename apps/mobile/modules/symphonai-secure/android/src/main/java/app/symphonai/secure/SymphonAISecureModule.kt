package app.symphonai.secure

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import com.journeyapps.barcodescanner.ScanOptions
import com.journeyapps.barcodescanner.ScanIntentResult
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

class SymphonAISecureModule : Module() {
    private val context get() = requireNotNull(appContext.reactContext)
    private val prefs get() = context.getSharedPreferences("symphonai", Context.MODE_PRIVATE)
    private val keys = DeviceKeys()
    private val pairing = Mutex()
    private var client: MobileApi? = null
    private var eventGeneration = 0
    private var socket: WebSocket? = null
    private var scan: Promise? = null
    private var networkManager: ConnectivityManager? = null
    private var observedNetwork: Network? = null
    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = networkChanged()
        override fun onLost(network: Network) = networkChanged()
    }

    @Synchronized
    private fun networkChanged() {
        val next = networkManager?.activeNetwork
        if (observedNetwork == next) return
        observedNetwork = next
        if (socket != null) sendEvent("onMobileStream", mapOf("kind" to "network"))
    }


    @Synchronized
    private fun api(): MobileApi {
        client?.let { return it }
        val alias = prefs.getString("key", null) ?: throw CertificateError("Pair this device again.")
        return MobileApi(serverUrl(prefs.getString("server", "").orEmpty()), keys.material(alias)).also { client = it }
    }

    @Synchronized
    private fun stopEvents() {
        eventGeneration++
        socket?.cancel()
        socket = null
    }

    @Synchronized
    private fun disconnect() {
        stopEvents()
        client?.disconnect()
        client = null
    }

    private fun resetPreferences() = prefs.edit().remove("event-sequence").remove("last-conversation").apply {
        for (key in prefs.all.keys) if (key.startsWith("draft:")) remove(key)
    }

    private suspend fun pair(raw: String): String = pairing.withLock {
        val link = PairingLink.parse(raw) ?: throw ApiError(400, "Scan a SymphonAI pairing code from your Mac.")
        val previous = prefs.getString("key", null)
        val candidate = keys.newAlias()
        var installed = false
        var next: MobileApi? = null
        try {
            val csr = withContext(Dispatchers.IO) { keys.createRequest(candidate) }
            val issued = requestPairing(link, csr)
            val replacement = withContext(Dispatchers.IO) {
                keys.install(candidate, issued)
                MobileApi(link.address, keys.material(candidate))
            }.also { next = it }
            replacement.checkVersion()
            val address = link.address.toString()
            synchronized(this) {
                disconnect()
                check(resetPreferences().putString("server", address).putString("key", candidate).commit())
                client = replacement
                installed = true
            }
            withContext(NonCancellable) {
                withContext(Dispatchers.Main) { clearPreviewCredentials() }
                withContext(Dispatchers.IO) { keys.remove(previous) }
            }
            address
        } finally {
            if (!installed) {
                next?.disconnect()
                withContext(NonCancellable + Dispatchers.IO) { keys.remove(candidate) }
            }
        }
    }

    private suspend fun <T> result(action: suspend () -> T): Map<String, Any?> = try {
        mapOf("value" to action())
    } catch (cancel: CancellationException) {
        throw cancel
    } catch (error: Exception) {
        mapOf("error" to failureText(error), "status" to ((error as? ApiError)?.status ?: 0))
    }

    override fun definition() = ModuleDefinition {
        Name("SymphonAISecure")
        Events("onMobileStream")

        Function("isFolded") { section: String -> prefs.getBoolean("collapsed:$section", false) }
        Function("setFolded") { section: String, folded: Boolean -> prefs.edit().putBoolean("collapsed:$section", folded).apply() }
        Function("pairingAddress") { raw: String -> PairingLink.parse(raw)?.address?.toString() }
        Function("settings") {
            mapOf("address" to prefs.getString("server", "").takeIf { prefs.contains("key") },
                "lastConversation" to prefs.getString("last-conversation", null))
        }
        Function("shouldRequestPushPermission") {
            PushRegistration.enabled(context) && prefs.contains("key") &&
                android.os.Build.VERSION.SDK_INT >= 33 && !PushNotifications.allowed(context) &&
                !prefs.getBoolean("asked-push-permission", false) &&
                prefs.edit().putBoolean("asked-push-permission", true).commit()
        }
        Function("refreshPush") {
            if (prefs.contains("key")) PushRegistration.refresh(context.applicationContext)
        }
        Function("clearPush") { computer: String, session: String ->
            PushNotifications.clear(context, computer, session)
        }
        Function("rememberConversation") { route: String? -> prefs.edit().putString("last-conversation", route).apply() }
        Function("loadDraft") { route: String -> prefs.getString("draft:$route", "").orEmpty() }
        Function("saveDraft") { route: String, text: String -> prefs.edit().putString("draft:$route", text).apply() }
        AsyncFunction("pair") Coroutine { raw: String -> result { pair(raw) } }
        AsyncFunction("removePairing").Coroutine<Map<String, Any?>> {
            result {
                pairing.withLock {
                    val old = prefs.getString("key", null)
                    synchronized(this@SymphonAISecureModule) {
                        disconnect()
                        check(resetPreferences().remove("key").remove("server").commit())
                    }
                    withContext(NonCancellable) {
                        withContext(Dispatchers.Main) { clearPreviewCredentials() }
                        withContext(Dispatchers.IO) { keys.remove(old) }
                    }
                }
                true
            }
        }
        AsyncFunction("request") Coroutine { method: String, path: String, body: String? -> result {
            withContext(Dispatchers.IO) { api().request(method, path, body) }
        } }
        AsyncFunction("startEvents") Coroutine { after: Double? -> result {
            val generation = synchronized(this@SymphonAISecureModule) {
                stopEvents()
                eventGeneration
            }
            withContext(Dispatchers.IO) {
                synchronized(this@SymphonAISecureModule) {
                    if (generation != eventGeneration) return@synchronized
                    socket = api().events(after?.toLong() ?: prefs.getLong("event-sequence", -1).takeIf { it >= 0 }, object : WebSocketListener() {
                        private fun emit(ws: WebSocket, kind: String, value: String? = null) = synchronized(this@SymphonAISecureModule) {
                            if (socket === ws) sendEvent("onMobileStream", mapOf("kind" to kind, "value" to value))
                        }
                        override fun onOpen(webSocket: WebSocket, response: Response) = emit(webSocket, "open")
                        override fun onMessage(webSocket: WebSocket, text: String) = emit(webSocket, "frame", text)
                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                            emit(webSocket, "close", if (response?.code == 401) "This device is no longer enrolled." else failureText(t))
                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(code, null)
                            emit(webSocket, "close", if (code == 1008) "This device is no longer enrolled." else null)
                        }
                    })
                }
            }
            true
        } }
        Function("saveSequence") { seq: Double -> prefs.edit().putLong("event-sequence", seq.toLong()).apply() }
        Function("stopEvents") { stopEvents() }
        OnCreate {
            networkManager = context.getSystemService(ConnectivityManager::class.java)
            observedNetwork = networkManager?.activeNetwork
            networkManager?.registerDefaultNetworkCallback(network)
        }
        OnDestroy {
            networkManager?.unregisterNetworkCallback(network)
            networkManager = null
            disconnect()
        }
        View(PreviewView::class) {
            Events("onStatus")
            Prop("address") { view: PreviewView, address: String? -> view.open(address) }
            AsyncFunction("reload") { view: PreviewView -> view.reload() }
            AsyncFunction("back") { view: PreviewView -> view.back() }
            OnViewDestroys { view: PreviewView -> view.dispose() }
        }

        AsyncFunction("scan") { promise: Promise ->
            val activity = appContext.currentActivity
            if (activity == null || scan != null) promise.resolve(null)
            else {
                scan = promise
                val options = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setPrompt("Scan the pairing code shown on your Mac.").setBeepEnabled(false)
                @Suppress("DEPRECATION")
                activity.startActivityForResult(options.createScanIntent(activity), 21982)
            }
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        OnActivityResult { _, payload ->
            if (payload.requestCode == 21982) {
                scan?.resolve(ScanIntentResult.parseActivityResult(payload.resultCode, payload.data).contents)
                scan = null
            }
        }
    }
}
