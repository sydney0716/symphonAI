package app.symphonai.secure

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Typeface
import android.net.Uri
import android.text.SpannableString
import android.text.Spanned
import android.text.TextPaint
import android.text.TextUtils
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.util.TypedValue
import org.json.JSONObject

internal object PushNotifications {
    private const val channel = "symphonai"
    val eventId = Regex("[a-f0-9-]{36}")
    private val sessionId = Regex("[a-zA-Z0-9_-]{1,200}")
    private fun tag(computer: String, session: String) = "push:$computer:$session"
    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
    fun allowed(context: Context) = manager(context).areNotificationsEnabled()

    private fun title(context: Context, conversation: String, state: String): CharSequence {
        if (state.isEmpty()) return conversation
        val metrics = context.resources.displayMetrics
        val paint = TextPaint().apply {
            textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 16f, metrics)
        }
        val available = (context.resources.configuration.screenWidthDp - 108).coerceAtMost(250) * metrics.density
        paint.typeface = Typeface.DEFAULT_BOLD
        val suffixWidth = paint.measureText(" " + state)
        paint.typeface = Typeface.DEFAULT
        val prefix = TextUtils.ellipsize(conversation, paint, (available - suffixWidth).coerceAtLeast(0f),
            TextUtils.TruncateAt.END)
        val text = if (prefix.isEmpty()) state else "$prefix $state"
        return SpannableString(text).apply {
            if (prefix.isNotEmpty()) setSpan(TypefaceSpan(Typeface.DEFAULT), 0, prefix.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            setSpan(StyleSpan(Typeface.BOLD), length - state.length, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
    }

    fun pairedApi(context: Context): MobileApi? {
        val prefs = context.getSharedPreferences("symphonai", Context.MODE_PRIVATE)
        val key = prefs.getString("key", null) ?: return null
        val address = prefs.getString("server", null) ?: return null
        return MobileApi(serverUrl(address), DeviceKeys().material(key))
    }

    fun show(context: Context, id: String, event: JSONObject) {
        val computer = event.getString("computer")
        val session = event.getString("session")
        val conversation = event.getString("title")
        val state = event.optString("state")
        val reply = event.optString("reply", event.optString("question"))
        if (computer !in setOf("ubuntu", "mac") || !sessionId.matches(session) ||
            state !in setOf("", "Question", "Problem", "Done") || !allowed(context)) return
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
        launch.action = Intent.ACTION_VIEW
        launch.data = Uri.Builder().scheme("symphonai").authority("notification")
            .appendQueryParameter("computer", computer).appendQueryParameter("session", session)
            .appendQueryParameter("title", conversation).appendQueryParameter("event", id).build()
        launch.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val tap = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notifications = manager(context)
        notifications.createNotificationChannel(NotificationChannel(channel, "SymphonAI", NotificationManager.IMPORTANCE_DEFAULT))
        val message = Notification.Builder(context, channel)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title(context, conversation, state))
            .setContentText(reply)
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setStyle(Notification.BigTextStyle().bigText(reply))
        notifications.notify(tag(computer, session), id.hashCode(), message.build())
    }

    fun clear(context: Context, computer: String, session: String) {
        val notifications = manager(context)
        val tag = tag(computer, session)
        notifications.activeNotifications.filter { it.tag == tag }.forEach { notifications.cancel(tag, it.id) }
    }
}
