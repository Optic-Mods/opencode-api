package dev.opapi.router

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** Immutable view of the embedded router, as reported by the bootstrap's control API. */
data class ServerSnapshot(
    val running: Boolean = false,
    val starting: Boolean = false,
    val apiPort: Int? = null,
    val uptimeMs: Long = 0L,
    val models: Int = 0,
    val catalogOrigin: String? = null,
    val lastError: String? = null,
    val apiKey: String? = null,
    val runtime: String? = null,
    val version: String? = null,
) {
    /** Base URL an OpenAI-compatible client should be pointed at. */
    val baseUrl: String
        get() = apiPort?.let { "http://127.0.0.1:$it/v1" } ?: "—"

    val dashboardUrl: String
        get() = apiPort?.let { "http://127.0.0.1:$it/" } ?: "http://127.0.0.1:18080/"
}

/**
 * Client for the loopback control API served by `android/nodejs-bootstrap/main.js`.
 *
 * Every function here performs blocking I/O, so call them from Dispatchers.IO (or any
 * background thread) — never from the main thread.
 */
object ServerControl {

    private const val TAG = "opapi-control"
    private const val TIMEOUT_MS = 4_000
    const val DEFAULT_API_PORT = 18080

    /** Directory handed to Node as DATA_DIR (catalog cache, API key, boot log, control.json). */
    fun routerDataDir(context: Context): File = File(context.filesDir, "router")

    fun snapshot(): ServerSnapshot? = request("GET", "/state")?.let(::parse)

    fun start(): ServerSnapshot? = request("POST", "/start")?.let(::parse)

    fun stop(): ServerSnapshot? = request("POST", "/stop")?.let(::parse)

    fun toggle(currentlyRunning: Boolean): ServerSnapshot? =
        if (currentlyRunning) stop() else start()

    /** Last [maxLines] lines of the bootstrap log, for the failure card in the UI. */
    fun bootLogTail(context: Context, maxLines: Int = 40): String {
        val file = File(routerDataDir(context), "opapi-boot.log")
        if (!file.isFile) return ""
        return runCatching {
            file.readLines().takeLast(maxLines).joinToString("\n")
        }.getOrDefault("")
    }

    private fun request(method: String, path: String): JSONObject? {
        if (!NodeRuntime.isStarted() || NodeRuntime.hasExited()) return null

        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(NodeRuntime.controlUrl(path)).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = TIMEOUT_MS
                readTimeout = TIMEOUT_MS
                useCaches = false
                // Loopback is reachable by every app on the device, so the bootstrap requires
                // this token whenever it was started with one.
                if (NodeRuntime.controlToken.isNotEmpty()) {
                    setRequestProperty("x-control-token", NodeRuntime.controlToken)
                }
                if (method != "GET") {
                    doOutput = true
                    setFixedLengthStreamingMode(0)
                }
            }

            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.bufferedReader()?.use(BufferedReader::readText).orEmpty()
            if (code !in 200..299) {
                Log.w(TAG, "$method $path -> HTTP $code: $body")
                return null
            }
            JSONObject(body)
        } catch (t: Throwable) {
            Log.d(TAG, "$method $path failed: ${t.message}")
            null
        } finally {
            connection?.disconnect()
        }
    }

    private fun parse(json: JSONObject): ServerSnapshot {
        val health = json.optJSONObject("health")
        return ServerSnapshot(
            running = json.optBoolean("running", false),
            starting = json.optBoolean("starting", false),
            apiPort = json.optInt("apiPort", 0).takeIf { it > 0 },
            uptimeMs = json.optLong("uptimeMs", 0L),
            models = json.optInt("models", 0),
            catalogOrigin = json.optString("catalogOrigin").takeIf { it.isMeaningful() },
            lastError = json.optString("lastError").takeIf { it.isMeaningful() },
            apiKey = json.optString("apiKey").takeIf { it.isMeaningful() },
            runtime = health?.optString("runtime")?.takeIf { it.isMeaningful() },
            version = health?.optString("version")?.takeIf { it.isMeaningful() },
        )
    }

    /** org.json's optString returns "" for missing keys and the literal "null" for JSON nulls. */
    private fun String.isMeaningful(): Boolean = isNotEmpty() && this != "null"
}
