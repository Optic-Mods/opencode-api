package dev.opapi.router

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Bundle
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.google.android.material.button.MaterialButton
import com.google.android.material.button.MaterialButtonToggleGroup
import com.google.android.material.materialswitch.MaterialSwitch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Native dashboard. This replaces the browser GUI on device: the embedded server runs with
 * SERVE_WEB=0, so every control here talks to the loopback control API through
 * [ServerControl] instead of rendering a web page.
 *
 * The Activity never owns the run state — it sends intents to [ProxyService], which persists
 * the user's intent and drives the Node server. That is why nothing starts by itself anymore.
 */
class MainActivity : AppCompatActivity() {

    companion object {
        private const val POLL_INTERVAL_MS = 2_000L
        private const val BOOT_LOG_LINES = 14
    }

    private lateinit var tvStatus: TextView
    private lateinit var tvPort: TextView
    private lateinit var tvModels: TextView
    private lateinit var tvUptime: TextView
    private lateinit var tvBaseUrl: TextView
    private lateinit var tvApiKey: TextView
    private lateinit var tvBootError: TextView
    private lateinit var tvOverlayState: TextView
    private lateinit var tvNotificationsState: TextView
    private lateinit var tvBatteryState: TextView
    private lateinit var tvCooling: TextView
    private lateinit var tvBootLog: TextView
    private lateinit var tvReasoningState: TextView
    private lateinit var tvBubbleState: TextView

    private lateinit var btnStart: MaterialButton
    private lateinit var btnStop: MaterialButton
    private lateinit var btnRestart: MaterialButton
    private lateinit var toggleReasoning: MaterialButtonToggleGroup
    private lateinit var swBubble: MaterialSwitch

    private var pollJob: Job? = null
    private var lastSnapshot: ServerSnapshot? = null

    /** Guards the toggle group so programmatic state changes don't look like user input. */
    private var rendering = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        bindViews()
        wireActions()
        renderReasoning(AppPrefs.reasoningLevel(this))
        swBubble.isChecked = AppPrefs.bubbleEnabled(this)

        // Deliberately conditional: launching the screen must not start the server. The
        // service is only invited in when the user wants the router or the bubble.
        val wantsBubble = AppPrefs.bubbleEnabled(this) && OverlayPermission.canDrawOverlays(this)
        if (AppPrefs.desiredRunning(this) || wantsBubble) {
            ProxyService.start(this)
        }
    }

    private fun bindViews() {
        tvStatus = findViewById(R.id.tvStatus)
        tvPort = findViewById(R.id.tvPort)
        tvModels = findViewById(R.id.tvModels)
        tvUptime = findViewById(R.id.tvUptime)
        tvBaseUrl = findViewById(R.id.tvBaseUrl)
        tvApiKey = findViewById(R.id.tvApiKey)
        tvBootError = findViewById(R.id.tvBootError)
        tvOverlayState = findViewById(R.id.tvOverlayState)
        tvNotificationsState = findViewById(R.id.tvNotificationsState)
        tvBatteryState = findViewById(R.id.tvBatteryState)
        tvCooling = findViewById(R.id.tvCooling)
        tvBootLog = findViewById(R.id.tvBootLog)
        tvReasoningState = findViewById(R.id.tvReasoningState)
        tvBubbleState = findViewById(R.id.tvBubbleState)

        btnStart = findViewById(R.id.btnStart)
        btnStop = findViewById(R.id.btnStop)
        btnRestart = findViewById(R.id.btnRestart)
        toggleReasoning = findViewById(R.id.toggleReasoning)
        swBubble = findViewById(R.id.swBubble)
    }

    private fun wireActions() {
        btnStart.setOnClickListener {
            ProxyService.send(this, ProxyService.ACTION_START_SERVER)
            refresh()
        }
        btnStop.setOnClickListener {
            ProxyService.send(this, ProxyService.ACTION_STOP_SERVER)
            refresh()
        }
        btnRestart.setOnClickListener {
            ProxyService.send(this, ProxyService.ACTION_RESTART_SERVER)
            refresh()
        }
        findViewById<MaterialButton>(R.id.btnRefresh).setOnClickListener { refresh() }

        findViewById<MaterialButton>(R.id.btnCopyUrl).setOnClickListener {
            val url = lastSnapshot?.takeIf { it.running }?.baseUrl
            if (url.isNullOrBlank()) {
                Toast.makeText(this, R.string.value_unknown, Toast.LENGTH_SHORT).show()
            } else {
                copyToClipboard(url)
                Toast.makeText(this, R.string.toast_copied_url, Toast.LENGTH_SHORT).show()
            }
        }
        findViewById<MaterialButton>(R.id.btnCopyKey).setOnClickListener {
            val key = lastSnapshot?.apiKey
            if (key.isNullOrBlank()) {
                Toast.makeText(this, R.string.value_unknown, Toast.LENGTH_SHORT).show()
            } else {
                copyToClipboard(key)
                Toast.makeText(this, R.string.toast_copied, Toast.LENGTH_SHORT).show()
            }
        }

        toggleReasoning.addOnButtonCheckedListener { _, checkedId, isChecked ->
            if (!isChecked || rendering) return@addOnButtonCheckedListener
            applyReasoning(levelForButton(checkedId))
        }

        swBubble.setOnCheckedChangeListener { _, isChecked ->
            AppPrefs.setBubbleEnabled(this, isChecked)
            if (isChecked && !OverlayPermission.canDrawOverlays(this)) {
                Toast.makeText(this, R.string.toast_bubble_permission, Toast.LENGTH_LONG).show()
                OverlayPermission.requestOverlay(this)
            }
            // The service owns the bubble: ask it to re-evaluate now that the pref changed.
            if (NodeRuntime.isStarted()) {
                ProxyService.send(this, ProxyService.ACTION_REFRESH_BUBBLE)
            }
            renderBubbleState()
        }

        findViewById<MaterialButton>(R.id.btnGrantOverlay).setOnClickListener {
            OverlayPermission.requestOverlay(this)
        }
        findViewById<MaterialButton>(R.id.btnGrantNotifications).setOnClickListener {
            OverlayPermission.requestNotifications(this)
        }
        findViewById<MaterialButton>(R.id.btnIgnoreBattery).setOnClickListener {
            OverlayPermission.requestIgnoreBatteryOptimizations(this)
        }
    }

    private fun levelForButton(buttonId: Int): ReasoningLevel = when (buttonId) {
        R.id.btnReasonLow -> ReasoningLevel.LOW
        R.id.btnReasonMedium -> ReasoningLevel.MEDIUM
        R.id.btnReasonHigh -> ReasoningLevel.HIGH
        else -> ReasoningLevel.OFF
    }

    private fun buttonForLevel(level: ReasoningLevel): Int = when (level) {
        ReasoningLevel.LOW -> R.id.btnReasonLow
        ReasoningLevel.MEDIUM -> R.id.btnReasonMedium
        ReasoningLevel.HIGH -> R.id.btnReasonHigh
        ReasoningLevel.OFF -> R.id.btnReasonOff
    }

    /** Persist the choice, then push it to the running server (no-op when it isn't up yet). */
    private fun applyReasoning(level: ReasoningLevel) {
        AppPrefs.setReasoningLevel(this, level)
        renderReasoning(level)
        lifecycleScope.launch {
            val snapshot = withContext(Dispatchers.IO) { ServerControl.setReasoning(level.wireValue) }
            if (snapshot != null) {
                lastSnapshot = snapshot
                render(snapshot)
                Toast.makeText(this@MainActivity, R.string.toast_reasoning_saved, Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun renderReasoning(level: ReasoningLevel) {
        rendering = true
        toggleReasoning.check(buttonForLevel(level))
        rendering = false
        tvReasoningState.text = if (level == ReasoningLevel.OFF) {
            getString(R.string.reasoning_state_off)
        } else {
            getString(R.string.reasoning_state_on, level.wireValue)
        }
    }

    override fun onResume() {
        super.onResume()
        updatePermissionRows()
        startPolling()

        // Coming back from the overlay settings screen is the moment the bubble becomes
        // possible; this is the retry that was missing before.
        if (NodeRuntime.isStarted() && OverlayPermission.canDrawOverlays(this)) {
            ProxyService.send(this, ProxyService.ACTION_REFRESH_BUBBLE)
        }
    }

    override fun onPause() {
        pollJob?.cancel()
        pollJob = null
        super.onPause()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        updatePermissionRows()
    }

    private fun startPolling() {
        pollJob?.cancel()
        pollJob = lifecycleScope.launch {
            while (isActive) {
                render(withContext(Dispatchers.IO) { ServerControl.snapshot() })
                delay(POLL_INTERVAL_MS)
            }
        }
    }

    private fun refresh() {
        lifecycleScope.launch {
            render(withContext(Dispatchers.IO) { ServerControl.snapshot() })
            tvBootLog.text = withContext(Dispatchers.IO) {
                ServerControl.bootLogTail(this@MainActivity, BOOT_LOG_LINES)
                    .ifBlank { getString(R.string.boot_log_hint_short) }
            }
        }
    }

    private fun render(snapshot: ServerSnapshot?) {
        lastSnapshot = snapshot

        val running = snapshot?.running == true
        val (label, colorRes) = when {
            snapshot == null -> getString(R.string.status_unreachable) to R.color.status_stopped
            running -> getString(R.string.status_running) to R.color.status_running
            snapshot.starting -> getString(R.string.status_starting) to R.color.status_starting
            snapshot.lastError != null -> getString(R.string.status_unreachable) to R.color.status_failed
            else -> getString(R.string.status_stopped) to R.color.status_stopped
        }
        tvStatus.text = label
        tvStatus.setTextColor(ContextCompat.getColor(this, colorRes))

        // Start is meaningless while serving; Stop is meaningless while already stopped.
        btnStart.isEnabled = !running
        btnStop.isEnabled = running
        btnRestart.isEnabled = snapshot != null

        tvPort.text = snapshot?.apiPort?.toString() ?: getString(R.string.value_unknown)
        tvModels.text = snapshot?.models?.takeIf { it > 0 }?.toString() ?: getString(R.string.value_unknown)
        tvUptime.text = formatUptime(snapshot?.uptimeMs ?: 0L)
        tvBaseUrl.text = snapshot?.takeIf { running }?.baseUrl ?: getString(R.string.value_unknown)
        tvApiKey.text = snapshot?.apiKey ?: getString(R.string.value_unknown)

        val error = snapshot?.lastError
        if (error.isNullOrBlank()) {
            tvBootError.visibility = TextView.GONE
        } else {
            tvBootError.visibility = TextView.VISIBLE
            tvBootError.text = getString(R.string.boot_failed_title) + "\n" + error
        }

        renderCooling(snapshot)

        // The server is the source of truth for reasoning once it is up (it survives a
        // service restart), so mirror it back into the toggle.
        val serverLevel = ReasoningLevel.fromWire(snapshot?.reasoningEffort)
        if (NodeRuntime.isStarted() && serverLevel != AppPrefs.reasoningLevel(this)) {
            AppPrefs.setReasoningLevel(this, serverLevel)
            renderReasoning(serverLevel)
        } else if (snapshot == null) {
            renderReasoning(AppPrefs.reasoningLevel(this))
        }
    }

    private fun renderCooling(snapshot: ServerSnapshot?) {
        val cooling = snapshot?.coolingDown.orEmpty()
        if (cooling.isEmpty()) {
            tvCooling.text = getString(R.string.quota_none)
            return
        }
        val lines = StringBuilder(getString(R.string.quota_cooling))
        for (entry in cooling.take(8)) {
            lines.append('\n').append(getString(R.string.quota_item, entry.model, entry.secondsLeft))
        }
        tvCooling.text = lines.toString()
    }

    private fun renderBubbleState() {
        val enabled = AppPrefs.bubbleEnabled(this)
        val permitted = OverlayPermission.canDrawOverlays(this)
        tvBubbleState.text = when {
            !enabled -> getString(R.string.bubble_off)
            !permitted -> getString(R.string.bubble_no_permission)
            else -> getString(R.string.bubble_on)
        }
        swBubble.isChecked = enabled
    }

    private fun formatUptime(uptimeMs: Long): String {
        if (uptimeMs <= 0L) return getString(R.string.value_unknown)
        val totalSeconds = uptimeMs / 1000
        val hours = totalSeconds / 3600
        val minutes = (totalSeconds % 3600) / 60
        val seconds = totalSeconds % 60
        return when {
            hours > 0 -> getString(R.string.value_hours_short, hours, minutes)
            minutes > 0 -> getString(R.string.value_minutes_short, minutes, seconds)
            else -> getString(R.string.value_seconds_short, seconds)
        }
    }

    private fun updatePermissionRows() {
        setPermissionRow(
            tvOverlayState,
            findViewById(R.id.btnGrantOverlay),
            OverlayPermission.canDrawOverlays(this),
        )
        setPermissionRow(
            tvNotificationsState,
            findViewById(R.id.btnGrantNotifications),
            OverlayPermission.canPostNotifications(this),
        )
        setPermissionRow(
            tvBatteryState,
            findViewById(R.id.btnIgnoreBattery),
            OverlayPermission.isIgnoringBatteryOptimizations(this),
        )
        renderBubbleState()
    }

    private fun setPermissionRow(stateView: TextView, action: MaterialButton, granted: Boolean) {
        stateView.text = getString(if (granted) R.string.permission_granted else R.string.permission_missing)
        stateView.setTextColor(
            ContextCompat.getColor(this, if (granted) R.color.status_running else R.color.status_stopped),
        )
        action.isEnabled = !granted
        action.alpha = if (granted) 0.5f else 1f
    }

    private fun copyToClipboard(value: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText(getString(R.string.label_api_key), value))
    }
}
