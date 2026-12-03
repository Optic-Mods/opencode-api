package dev.opapi.router

import android.content.Context

/** How much reasoning the router should ask the upstream for by default. */
enum class ReasoningLevel(val wireValue: String, val labelRes: Int) {
    /** Don't inject anything: the client decides per request. */
    OFF("", R.string.reasoning_off),
    LOW("low", R.string.reasoning_low),
    MEDIUM("medium", R.string.reasoning_medium),
    HIGH("high", R.string.reasoning_high),
    ;

    companion object {
        fun fromWire(value: String?): ReasoningLevel =
            entries.firstOrNull { it.wireValue == value && it != OFF } ?: OFF
    }
}

/**
 * Persisted user intent. This is what makes the router controllable: the UI writes intent
 * here, the service reads it and drives the actual Node server, and both survive a process
 * death (so a restart doesn't silently boot the server the user had stopped).
 *
 * The service is the only writer of [setDesiredRunning] — the Activity sends intents instead
 * of writing it directly, so there is one owner of the run state.
 */
object AppPrefs {

    private const val FILE = "opapi_prefs"
    private const val KEY_DESIRED_RUNNING = "desired_running"
    private const val KEY_BUBBLE_ENABLED = "bubble_enabled"
    private const val KEY_REASONING = "reasoning_level"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    /**
     * Defaults to false on purpose: the server used to auto-start on every process launch,
     * which is exactly what "it starts by itself" meant. Now nothing is served until the
     * user presses Start (or flips the switch).
     */
    fun desiredRunning(context: Context): Boolean =
        prefs(context).getBoolean(KEY_DESIRED_RUNNING, false)

    fun setDesiredRunning(context: Context, value: Boolean) {
        prefs(context).edit().putBoolean(KEY_DESIRED_RUNNING, value).apply()
    }

    /** The bubble is opt-in but remembered, so it comes back after a reboot once granted. */
    fun bubbleEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_BUBBLE_ENABLED, true)

    fun setBubbleEnabled(context: Context, value: Boolean) {
        prefs(context).edit().putBoolean(KEY_BUBBLE_ENABLED, value).apply()
    }

    fun reasoningLevel(context: Context): ReasoningLevel =
        ReasoningLevel.fromWire(prefs(context).getString(KEY_REASONING, null))

    fun setReasoningLevel(context: Context, level: ReasoningLevel) {
        prefs(context).edit().putString(KEY_REASONING, level.wireValue).apply()
    }
}
