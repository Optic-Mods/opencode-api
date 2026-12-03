package dev.opapi.router

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.util.Log

/**
 * Re-arms the router after Android (or an aggressive vendor ROM) kills the process.
 *
 * A foreground service plus an ongoing notification is the correct way to keep a process
 * alive, but it is not a guarantee: Doze, memory pressure and OEM "battery savers" still
 * kill foreground services. A periodic job is the only mechanism the platform offers that
 * survives that, so while the user wants the router running we keep one scheduled and
 * restart the service from it.
 *
 * This is deliberately a no-op when the user stopped the router: the job is cancelled on
 * Stop, so a stopped router never resurrects itself.
 */
class RouterWatchdog : JobService() {

    companion object {
        private const val TAG = "opapi-watchdog"
        private const val JOB_ID = 4210

        /** Minimum the platform allows without being a privileged app. */
        private const val INTERVAL_MS = 15 * 60_000L

        fun schedule(context: Context) {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
            val component = ComponentName(context, RouterWatchdog::class.java)
            val info = JobInfo.Builder(JOB_ID, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_NONE)
                .setPersisted(true)
                .setPeriodic(INTERVAL_MS)
                .build()
            val result = scheduler.schedule(info)
            Log.i(TAG, "watchdog schedule result=$result")
        }

        fun cancel(context: Context) {
            context.getSystemService(JobScheduler::class.java)?.cancel(JOB_ID)
            Log.i(TAG, "watchdog cancelled")
        }
    }

    override fun onStartJob(params: JobParameters?): Boolean {
        // Cheap check: only resurrect when the user still wants the router running.
        if (AppPrefs.desiredRunning(this)) {
            Log.i(TAG, "router wanted but not running — re-arming service")
            ProxyService.start(this)
        }
        return false // work is done synchronously
    }

    override fun onStopJob(params: JobParameters?): Boolean = true // reschedule if interrupted
}
