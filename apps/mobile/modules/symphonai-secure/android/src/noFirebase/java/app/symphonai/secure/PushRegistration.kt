package app.symphonai.secure

import android.content.Context

internal object PushRegistration {
    fun enabled(context: Context) = false
    fun refresh(context: Context) = Unit
}
