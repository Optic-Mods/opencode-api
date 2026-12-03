package dev.opapi.router

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Status page and permission checklist. The Activity is only a view: the service owns the
 * Node runtime, so leaving this screen never stops the router.
 */
class MainActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_OPEN_DASHBOARD = "open_dashboard"
        const val EXTRA_API_PORT = "api_port"
        private const val POLL_INTERVAL_MS = 2_000L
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

    private var pollJob: Job? = null
    private var lastSnapshot: ServerSnapshot? = null
    private var openDashboardOnResume = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        bindViews()
        wireActions()

        openDashboardOnResume = intent?.getBooleanExtra(EXTRA_OPEN_DASHBOARD, false) == true

        // A router app should be serving when it is opened; the service is what keeps it alive.
        ProxyService.start(this)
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
    }

    private fun wireActions() {
        findViewById<Button>(R.id.btnStartService).setOnClickListener {
            ProxyService.send(this, ProxyService.ACTION_START_SERVER)
            refresh()
        }
        findViewById<Button>(R.id.btnStopService).setOnClickListener {
            ProxyService.send(this, ProxyService.ACTION_STOP_SERVER)
            refresh()
        }
        findViewById<Button>(R.id.btnRefresh).setOnClickListener { refresh() }

        findViewById<Button>(R.id.btnOpenDashboard).setOnClickListener { openDashboard() }

        findViewById<Button>(R.id.btnGrantOverlay).setOnClickListener {
            OverlayPermission.requestOverlay(this)
        }
        findViewById<Button>(R.id.btnGrantNotifications).setOnClickListener {
            OverlayPermission.requestNotifications(this)
        }
        findViewById<Button>(R.id.btnIgnoreBattery).setOnClickListener {
            OverlayPermission.requestIgnoreBatteryOptimizations(this)
        }
        findViewById<Button>(R.id.btnCopyKey).setOnClickListener {
            val key = lastSnapshot?.apiKey
            if (key.isNullOrEmpty()) {
                Toast.makeText(this, R.string.value_unknown, Toast.LENGTH_SHORT).show()
            } else {
                val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText(getString(R.string.label_api_key), key))
                Toast.makeText(this, R.string.toast_copied, Toast.LENGTH_SHORT).show()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        updatePermissionRows()
        startPolling()
        if (openDashboardOnResume) {
            openDashboardOnResume = false
            // Give the control endpoint a moment before opening the browser.
            lifecycleScope.launch {
                delay(600)
                openDashboard()
            }
        }
    }

    override fun onPause() {
        pollJob?.cancel()
        pollJob = null
        super.onPause()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra(EXTRA_OPEN_DASHBOARD, false)) openDashboard()
    }

    private fun refresh() {
        lifecycleScope.launch {
            render(withContext(Dispatchers.IO) { ServerControl.snapshot() })
        }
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

    private fun render(snapshot: ServerSnapshot?) {
        lastSnapshot = snapshot

        val (label, colorRes) = when {
            snapshot == null -> getString(R.string.status_unreachable) to R.color.status_stopped
            snapshot.running -> getString(R.string.status_running) to R.color.status_running
            snapshot.starting -> getString(R.string.status_starting) to R.color.status_starting
            snapshot.lastError != null -> getString(R.string.status_unreachable) to R.color.status_failed
            else -> getString(R.string.status_stopped) to R.color.status_stopped
        }
        tvStatus.text = label
        tvStatus.setTextColor(ContextCompat.getColor(this, colorRes))

        tvPort.text = snapshot?.apiPort?.toString() ?: getString(R.string.value_unknown)
        tvModels.text = snapshot?.models?.takeIf { it > 0 }?.toString() ?: getString(R.string.value_unknown)
        tvUptime.text = formatUptime(snapshot?.uptimeMs ?: 0L)
        tvBaseUrl.text = snapshot?.takeIf { it.running }?.baseUrl ?: getString(R.string.value_unknown)
        tvApiKey.text = snapshot?.apiKey ?: getString(R.string.value_unknown)

        val error = snapshot?.lastError
        if (error.isNullOrBlank()) {
            tvBootError.visibility = TextView.GONE
        } else {
            tvBootError.visibility = TextView.VISIBLE
            tvBootError.text = getString(R.string.boot_failed_title) + "\n" + error
        }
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
    }

    private fun setPermissionRow(stateView: TextView, action: Button, granted: Boolean) {
        stateView.text = getString(if (granted) R.string.permission_granted else R.string.permission_missing)
        stateView.setTextColor(
            ContextCompat.getColor(this, if (granted) R.color.status_running else R.color.status_starting)
        )
        action.isEnabled = !granted
    }

    private fun openDashboard() {
        val port = lastSnapshot?.apiPort
            ?: intent?.getIntExtra(EXTRA_API_PORT, ServerControl.DEFAULT_API_PORT)
            ?: ServerControl.DEFAULT_API_PORT
        val uri = Uri.parse("http://127.0.0.1:$port/")
        val browser = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { startActivity(browser) }
            .onFailure {
                Toast.makeText(this, R.string.status_unreachable, Toast.LENGTH_SHORT).show()
            }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == OverlayPermission.REQUEST_NOTIFICATIONS) updatePermissionRows()
    }
}
