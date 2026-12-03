package dev.opapi.router

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Hosts the embedded Node runtime (nodejs-mobile, Node 18.20.4) and the JS project that
 * ships inside the APK.
 *
 * Two constraints shape this class:
 *  1. `node::Start()` may only be called ONCE per process and blocks until the runtime
 *     exits, so [start] is idempotent and runs Node on a dedicated thread. "Stopping the
 *     server" happens over the loopback control API (POST /stop) — the runtime stays alive,
 *     because nodejs-mobile cannot restart Node in-process.
 *  2. Java cannot modify the process environment, so configuration is passed as `--KEY=value`
 *     argv flags which the bootstrap (nodejs-bootstrap/main.js) folds into `process.env`
 *     before importing the app's modules.
 */
object NodeRuntime {

    private const val TAG = "opapi-node"
    private const val ASSET_PROJECT = "nodejs-project"
    private const val CONTROL_FILE = "control.json"
    private const val CONTROL_WAIT_MS = 20_000L

    const val DEFAULT_CONTROL_PORT = 18081

    init {
        // libopapi_node_bridge.so links libnode.so; the dynamic linker resolves both from
        // the APK's lib/<abi>/ directory.
        System.loadLibrary("opapi_node_bridge")
    }

    /** Blocks until the Node runtime exits. Called on a background thread only. */
    private external fun nativeStart(arguments: Array<String>): Int

    private val started = AtomicBoolean(false)
    private val exited = AtomicBoolean(false)
    private val exitCode = AtomicInteger(Int.MIN_VALUE)

    /** Token required by the control API (loopback is reachable by every app on the device). */
    @Volatile
    var controlToken: String = ""
        private set

    /** Port the control API actually bound to; refreshed by [awaitControlEndpoint]. */
    @Volatile
    var controlPort: Int = DEFAULT_CONTROL_PORT
        private set

    @Volatile
    private var appDataDir: File? = null

    fun isStarted(): Boolean = started.get()
    fun hasExited(): Boolean = exited.get()
    fun lastExitCode(): Int = exitCode.get()

    /**
     * Extracts the embedded JS project and starts Node. Repeated calls are no-ops, so it is
     * safe to call from both the Activity and the service.
     *
     * @param apiPort port the OpenAI-compatible server should try first (it auto-increments
     *                if busy, and reports the real port through the control API).
     */
    fun start(context: Context, apiPort: Int, dataDir: File) {
        if (!started.compareAndSet(false, true)) {
            Log.i(TAG, "node runtime already started; ignoring start()")
            return
        }

        appDataDir = dataDir
        dataDir.mkdirs()

        val projectDir = extractProject(context)
        val mainScript = File(projectDir, "main.js")
        if (!mainScript.isFile) {
            Log.e(TAG, "embedded entrypoint missing: ${mainScript.absolutePath}")
            started.set(false)
            return
        }

        controlToken = newToken()
        val arguments = mutableListOf(
            "node",
            mainScript.absolutePath,
            "--DATA_DIR=${dataDir.absolutePath}",
            "--PORT=$apiPort",
            // IPv4 loopback on purpose: "localhost" can resolve to ::1 only, which would make
            // the server unreachable from 127.0.0.1 clients.
            "--HOST=127.0.0.1",
            "--CONTROL_PORT=$controlPort",
            "--CONTROL_TOKEN=$controlToken",
            "--BOOT_LOG=${File(dataDir, "opapi-boot.log").absolutePath}",
            // Kotlin owns the run state: the service starts the HTTP listener explicitly via
            // POST /start when the user asked for it. AUTOSTART=1 was why the server came up
            // on every process start whether the user wanted it or not.
            "--AUTOSTART=0",
            // The app has a native dashboard; don't serve the browser GUI on device.
            "--SERVE_WEB=0",
        )

        Thread({
            try {
                val code = nativeStart(arguments.toTypedArray())
                exitCode.set(code)
                Log.w(TAG, "node runtime exited with code $code")
            } catch (t: Throwable) {
                Log.e(TAG, "node runtime crashed", t)
            } finally {
                exited.set(true)
            }
        }, "opapi-node").start()
    }

    /**
     * Waits for the bootstrap to publish `<dataDir>/control.json` and adopts the real
     * control port + token from it (the port can be bumped when 18081 is occupied).
     * Returns true once the endpoint is known.
     */
    fun awaitControlEndpoint(timeoutMs: Long = CONTROL_WAIT_MS): Boolean {
        val dir = appDataDir ?: return false
        val file = File(dir, CONTROL_FILE)
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (hasExited()) {
                Log.e(TAG, "node runtime exited before publishing control.json")
                return false
            }
            if (file.isFile) {
                runCatching {
                    val json = JSONObject(file.readText())
                    controlPort = json.optInt("port", controlPort)
                    val token = json.optString("token", "")
                    if (token.isNotEmpty()) controlToken = token
                    Log.i(TAG, "control endpoint ready on 127.0.0.1:$controlPort")
                    return true
                }
            }
            Thread.sleep(150)
        }
        Log.e(TAG, "timed out waiting for control.json")
        return false
    }

    fun controlUrl(path: String): String = "http://127.0.0.1:$controlPort$path"

    private fun newToken(): String {
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    /**
     * Copies `assets/nodejs-project` into `<filesDir>/nodejs-project` so Node can read the
     * JS from a real filesystem path. Always re-extracted: the APK is authoritative, so an
     * app update must replace whatever a previous version left behind.
     */
    private fun extractProject(context: Context): File {
        val target = File(context.filesDir, ASSET_PROJECT)
        target.deleteRecursively()
        copyAssetTree(context, ASSET_PROJECT, target)
        return target
    }

    private fun copyAssetTree(context: Context, assetPath: String, target: File) {
        val children = context.assets.list(assetPath) ?: emptyArray()
        if (children.isEmpty()) {
            // `list()` returns an empty array for files (and for empty directories).
            target.parentFile?.mkdirs()
            try {
                context.assets.open(assetPath).use { input ->
                    target.outputStream().use { output -> input.copyTo(output) }
                }
            } catch (t: Throwable) {
                Log.w(TAG, "skipping non-file asset: $assetPath (${t.message})")
                target.mkdirs()
            }
            return
        }
        target.mkdirs()
        for (child in children) {
            copyAssetTree(context, "$assetPath/$child", File(target, child))
        }
    }
}
