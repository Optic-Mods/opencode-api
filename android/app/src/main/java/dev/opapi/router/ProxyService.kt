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
        const val ACTION_RESTART_SERVER = "dev.opapi.router.RESTART_SERVER"
        /** Re-evaluate bubble visibility (after the overlay permission changed). */
        const val ACTION_REFRESH_BUBBLE = "dev.opapi.router.REFRESH_BUBBLE"
        /** Tear the whole service down: no server, no bubble, no notification. */
        const val ACTION_STOP_SERVICE = "dev.opapi.router.STOP_SERVICE"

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
            // The user pressed Stop: record the intent FIRST, so nothing (not even a
            // concurrent poll or a service restart) can bring the server back up.
            ACTION_STOP_SERVER -> {
                AppPrefs.setDesiredRunning(this, false)
                RouterWatchdog.cancel(this)
                scope.launch {
                    applySnapshot(withContext(Dispatchers.IO) { ServerControl.stop() })
                    maybeStopSelf()
                }
            }

            ACTION_START_SERVER -> {
                AppPrefs.setDesiredRunning(this, true)
                RouterWatchdog.schedule(this)
                scope.launch { ensureRuntimeThenStart() }
            }

            ACTION_RESTART_SERVER -> scope.launch {
                AppPrefs.setDesiredRunning(this@ProxyService, true)
                RouterWatchdog.schedule(this@ProxyService)
                ensureRuntime()
                applySnapshot(withContext(Dispatchers.IO) { ServerControl.restart() })
            }

            ACTION_TOGGLE_SERVER -> {
                val running = lastSnapshot?.running == true
                AppPrefs.setDesiredRunning(this, !running)
                if (running) RouterWatchdog.cancel(this) else RouterWatchdog.schedule(this)
                scope.launch {
                    val snapshot = withContext(Dispatchers.IO) {
                        if (running) ServerControl.stop() else ServerControl.start()
                    }
                    applySnapshot(snapshot)
                    if (running) maybeStopSelf()
                }
            }

            // The overlay permission lives in system settings, so the Activity can only tell
            // us about it after the user comes back. This is the retry that used to be missing.
            ACTION_REFRESH_BUBBLE -> syncBubble()

            ACTION_STOP_SERVICE -> {
                AppPrefs.setDesiredRunning(this, false)
                RouterWatchdog.cancel(this)
                scope.launch {
                    withContext(Dispatchers.IO) { ServerControl.stop() }
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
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
                syncBubble()
                bubble?.updateState(BubbleState.FAILED)
                return@launch
            }
            // The runtime being up says nothing about the server: AUTOSTART is off, so the
            // listener exists only if the user wants it. Reconcile here, once, on every boot.
            startServerIfDesired()
            syncBubble()
            startPolling()
        }
    }

    /** Starts the HTTP listener only when the persisted intent says it should be running. */
    private suspend fun startServerIfDesired() {
        if (!AppPrefs.desiredRunning(this)) {
            Log.i(TAG, "server left stopped: user intent is stopped")
            return
        }
        RouterWatchdog.schedule(this)
        val snapshot = withContext(Dispatchers.IO) { ServerControl.start() }
        if (snapshot != null) applySnapshot(snapshot)
    }

    private fun ensureRuntimeThenStart() {
        ensureRuntime()
        scope.launch {
            startServerIfDesired()
        }
    }

    /**
     * The service is only worth running while it serves something: either the server is
     * wanted, or the user asked for the bubble. Otherwise it releases the foreground slot
     * instead of sitting there as a permanent notification.
     */
    private fun maybeStopSelf() {
        val bubbleWanted = AppPrefs.bubbleEnabled(this) && OverlayPermission.canDrawOverlays(this)
        if (!AppPrefs.desiredRunning(this) && !bubbleWanted) {
            Log.i(TAG, "nothing left to serve; stopping service")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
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
    /**
     * Single source of truth for bubble visibility.
     *
     * This replaces the old one-shot `showBubble()`, which was only reachable from
     * `ensureRuntime()` and bailed out silently when the overlay permission was missing.
     * Because that permission can only be granted from system settings (i.e. *after* the
     * service already started), the bubble could never appear on first run. Now every
     * relevant event — runtime ready, permission result, pref toggle — calls this.
     */
    private fun syncBubble() {
        val wanted = AppPrefs.bubbleEnabled(this)
        val permitted = OverlayPermission.canDrawOverlays(this)

        if (!wanted || !permitted) {
            if (bubble?.isShowing == true) {
                bubble?.hide()
                bubble = null
            }
            Log.i(TAG, "bubble hidden (wanted=$wanted, permitted=$permitted)")
            return
        }

        if (bubble?.isShowing == true) {
            lastSnapshot?.let { applySnapshot(it) }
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
        Log.i(TAG, "bubble shown")
    }

    private fun toggleFromUi() {
        val nowRunning = lastSnapshot?.running == true
        val target = !nowRunning
        AppPrefs.setDesiredRunning(this, target)
        if (target) RouterWatchdog.schedule(this) else RouterWatchdog.cancel(this)
        scope.launch {
            applySnapshot(withContext(Dispatchers.IO) { ServerControl.toggle(nowRunning) })
            if (!target) maybeStopSelf()
        }
    }

    private fun openDashboard() {
        // Tapping the bubble now opens the native dashboard; there is no web page to load.
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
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

    /** Adds the local Restart + Stop-service actions alongside the Start/Stop toggle. */
    private fun actionIntent(action: String, requestCode: Int): PendingIntent =
        PendingIntent.getService(
            this,
            requestCode,
            Intent(this, ProxyService::class.java).setAction(action),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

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

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            // Ongoing + no-alert: this notification is the foreground-service contract, it is
            // not meant to be dismissed or to buzz on every 3 s poll.
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setContentIntent(contentIntent)
            .addAction(0, getString(toggleLabel), actionIntent(toggleAction, 1))
            .addAction(0, getString(R.string.notification_action_restart), actionIntent(ACTION_RESTART_SERVER, 2))
            .addAction(0, getString(R.string.notification_action_quit), actionIntent(ACTION_STOP_SERVICE, 3))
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
