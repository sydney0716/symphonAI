package app.symphonai.secure

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import org.json.JSONObject

internal object PushNotifications {
    private const val channel = "symphonai"
    val eventId = Regex("[a-f0-9-]{36}")
    private val sessionId = Regex("[a-zA-Z0-9_-]{1,200}")
    private fun tag(computer: String, session: String) = "push:$computer:$session"
    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
    fun allowed(context: Context) = manager(context).areNotificationsEnabled()

    fun pairedApi(context: Context): MobileApi? {
        val prefs = context.getSharedPreferences("symphonai", Context.MODE_PRIVATE)
        val key = prefs.getString("key", null) ?: return null
        val address = prefs.getString("server", null) ?: return null
        return MobileApi(serverUrl(address), DeviceKeys().material(key))
    }

    fun show(context: Context, id: String, event: JSONObject) {
        val computer = event.getString("computer")
        val session = event.getString("session")
        val title = event.getString("title")
        val state = event.getString("state")
        if (computer !in setOf("ubuntu", "mac") || !sessionId.matches(session) ||
            state !in setOf("Question", "Problem", "Done") || !allowed(context)) return
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
        launch.action = Intent.ACTION_VIEW
        launch.data = Uri.Builder().scheme("symphonai").authority("notification")
            .appendQueryParameter("computer", computer).appendQueryParameter("session", session)
            .appendQueryParameter("title", title).appendQueryParameter("event", id).build()
        launch.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val tap = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notifications = manager(context)
        notifications.createNotificationChannel(NotificationChannel(channel, "SymphonAI", NotificationManager.IMPORTANCE_DEFAULT))
        val message = Notification.Builder(context, channel)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(state)
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
        if (state == "Question" && event.optString("question").isNotBlank()) {
            message.setStyle(Notification.BigTextStyle().bigText(state + "\n" + event.getString("question")))
        }
        notifications.notify(tag(computer, session), id.hashCode(), message.build())
    }

    fun clear(context: Context, computer: String, session: String) {
        val notifications = manager(context)
        val tag = tag(computer, session)
        notifications.activeNotifications.filter { it.tag == tag }.forEach { notifications.cancel(tag, it.id) }
    }
}
