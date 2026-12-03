package dev.opapi.router

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Single foreground service that owns everything long-lived:
 *   - the embedded Node runtime + localhost server,
 *   - the floating status bubble (if overlay permission was granted),
 *   - the ongoing notification that keeps Android from killing the process.
 *
 * Keeping both in one service is deliberate: the bubble is useless without the server, and a
 * foreground service stops the platform from reaping the process while the router is serving.
 */
class ProxyService : Service() {

    companion object {
        private const val TAG = "opapi-service"

        const val ACTION_ENSURE_RUNNING = "dev.opapi.router.ENSURE_RUNNING"
        const val ACTION_STOP_SERVER = "dev.opapi.router.STOP_SERVER"
        const val ACTION_START_SERVER = "dev.opapi.router.START_SERVER"
        const val ACTION_TOGGLE_SERVER = "dev.opapi.router.TOGGLE_SERVER"

        private const val CHANNEL_ID = "router_service"
        private const val NOTIFICATION_ID = 4201
        private const val POLL_INTERVAL_MS = 3_000L

        fun start(context: Context) {
            val intent = Intent(context, ProxyService::class.java).setAction(ACTION_ENSURE_RUNNING)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun send(context: Context, action: String) {
            val intent = Intent(context, ProxyService::class.java).setAction(action)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var pollJob: Job? = null
    private var bubble: FloatingBubble? = null
    private var wakeLock: PowerManager.WakeLock? = null

    @Volatile
    private var lastSnapshot: ServerSnapshot? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Must reach the foreground within a few seconds of startForegroundService().
        promoteToForeground(lastSnapshot)

        when (intent?.action) {
            ACTION_STOP_SERVER -> scope.launch { applySnapshot(ServerControl.stop()) }
            ACTION_START_SERVER -> scope.launch { ensureRuntimeThenStart() }
            ACTION_TOGGLE_SERVER -> scope.launch {
                val running = lastSnapshot?.running == true
                applySnapshot(ServerControl.toggle(running))
            }
            else -> ensureRuntime()
        }

        return START_STICKY
    }

    // -----------------------------------------------------------------------
    // Runtime + polling
    // -----------------------------------------------------------------------
    private fun ensureRuntime() {
        if (!NodeRuntime.isStarted()) {
            NodeRuntime.start(
                applicationContext,
                ServerControl.DEFAULT_API_PORT,
                ServerControl.routerDataDir(this),
            )
        }
        if (pollJob != null) return

        scope.launch {
            val ready = withContext(Dispatchers.IO) { NodeRuntime.awaitControlEndpoint() }
            if (!ready) {
                Log.e(TAG, "control endpoint never became available")
                updateNotification(ServerSnapshot(lastError = "Node runtime did not start. See boot log."))
                showBubble()
                bubble?.updateState(BubbleState.FAILED)
                return@launch
            }
            showBubble()
            startPolling()
        }
    }

    private fun ensureRuntimeThenStart() {
        ensureRuntime()
        scope.launch {
            val ready = withContext(Dispatchers.IO) { ServerControl.start() }
            if (ready != null) applySnapshot(ready)
        }
    }

    private fun startPolling() {
        pollJob?.cancel()
        pollJob = scope.launch {
            while (isActive) {
                val snapshot = withContext(Dispatchers.IO) { ServerControl.snapshot() }
                applySnapshot(snapshot)
                delay(POLL_INTERVAL_MS)
            }
        }
    }

    private fun applySnapshot(snapshot: ServerSnapshot?) {
        if (snapshot == null) {
            updateNotification(ServerSnapshot(lastError = lastSnapshot?.lastError ?: "Control API unreachable"))
            bubble?.updateState(BubbleState.FAILED)
            return
        }
        lastSnapshot = snapshot
        updateNotification(snapshot)
        bubble?.updateState(
            when {
                snapshot.running -> BubbleState.RUNNING
                snapshot.starting -> BubbleState.STARTING
                snapshot.lastError != null -> BubbleState.FAILED
                else -> BubbleState.STOPPED
            }
        )
        updateWakeLock(snapshot.running)
    }

    // -----------------------------------------------------------------------
    // Bubble
    // -----------------------------------------------------------------------
    private fun showBubble() {
        if (bubble?.isShowing == true) return
        if (!OverlayPermission.canDrawOverlays(this)) {
            Log.i(TAG, "overlay permission not granted; bubble disabled")
            return
        }
        val view = FloatingBubble(
            context = this,
            onTap = { openDashboard() },
            onToggle = { scope.launch { toggleFromUi() } },
        )
        view.show()
        bubble = view
        lastSnapshot?.let { applySnapshot(it) }
    }

    private fun toggleFromUi() {
        scope.launch {
            val running = lastSnapshot?.running == true
            applySnapshot(ServerControl.toggle(running))
        }
    }

    private fun openDashboard() {
        val snapshot = lastSnapshot
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(MainActivity.EXTRA_OPEN_DASHBOARD, true)
            putExtra(MainActivity.EXTRA_API_PORT, snapshot?.apiPort ?: ServerControl.DEFAULT_API_PORT)
        }
        startActivity(intent)
    }

    // -----------------------------------------------------------------------
    // Foreground notification
    // -----------------------------------------------------------------------
    private fun promoteToForeground(snapshot: ServerSnapshot?) {
        val notification = buildNotification(snapshot)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            // Android 14+: the type must match the manifest's foregroundServiceType.
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateNotification(snapshot: ServerSnapshot?) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, buildNotification(snapshot))
    }

    private fun buildNotification(snapshot: ServerSnapshot?): Notification {
        val running = snapshot?.running == true
        val text = when {
            snapshot == null -> getString(R.string.notification_text_starting)
            running -> getString(
                R.string.notification_text_running,
                snapshot.apiPort ?: ServerControl.DEFAULT_API_PORT,
                snapshot.models,
            )
            snapshot.starting -> getString(R.string.notification_text_starting)
            snapshot.lastError != null -> getString(R.string.notification_text_failed)
            else -> getString(R.string.notification_text_stopped)
        }

        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val toggleAction = if (running) ACTION_STOP_SERVER else ACTION_START_SERVER
        val toggleLabel = if (running) R.string.notification_action_stop else R.string.notification_action_start
        val toggleIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, ProxyService::class.java).setAction(toggleAction),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(contentIntent)
            .addAction(0, getString(toggleLabel), toggleIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                getString(R.string.channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = getString(R.string.channel_description)
                setShowBadge(false)
            }
        )
    }

    // -----------------------------------------------------------------------
    // Wake lock: held only while the server is actually serving.
    // -----------------------------------------------------------------------
    private fun updateWakeLock(shouldHold: Boolean) {
        val power = getSystemService(PowerManager::class.java) ?: return
        val held = wakeLock?.isHeld == true
        if (shouldHold && !held) {
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "opapi:router").apply {
                setReferenceCounted(false)
                acquire()
            }
        } else if (!shouldHold && held) {
            wakeLock?.release()
            wakeLock = null
        }
    }

    override fun onDestroy() {
        pollJob?.cancel()
        bubble?.hide()
        bubble = null
        updateWakeLock(false)
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
