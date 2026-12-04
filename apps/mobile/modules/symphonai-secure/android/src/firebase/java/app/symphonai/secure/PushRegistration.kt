package app.symphonai.secure

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout

internal object PushRegistration {
    fun enabled(context: Context) = FirebaseApp.getApps(context).isNotEmpty()

    fun refresh(context: Context) {
        if (!enabled(context) || !PushNotifications.allowed(context)) return
        FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
            Thread { register(context, token) }.start()
        }
    }

    fun register(context: Context, token: String) {
        if (!PushNotifications.allowed(context)) return
        withPhone(context) { api ->
            api.request("POST", "/v1/push/token", org.json.JSONObject().put("token", token).toString())
        }
    }

    fun withPhone(context: Context, operation: suspend (MobileApi) -> Unit) {
        runBlocking(Dispatchers.IO) {
            try {
                withTimeout(8000) {
                    val api = PushNotifications.pairedApi(context) ?: return@withTimeout
                    try { operation(api) } finally { api.disconnect() }
                }
            } catch (e: CancellationException) {
                if (e !is kotlinx.coroutines.TimeoutCancellationException) throw e
            } catch (_: Exception) {
                // The next launch can refresh registration when Home is reachable.
            }
        }
    }
}

class PushMessaging : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        PushRegistration.register(applicationContext, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val eventId = message.data["eventId"] ?: return
        if (!PushNotifications.eventId.matches(eventId) || !PushNotifications.allowed(applicationContext)) return
        PushRegistration.withPhone(applicationContext) { api ->
            val event = org.json.JSONObject(api.request("GET", "/v1/push/events/$eventId", null))
            PushNotifications.show(applicationContext, eventId, event)
        }
    }
}
