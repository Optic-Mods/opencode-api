package dev.opapi.router

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import androidx.annotation.ColorRes
import androidx.annotation.StringRes
import androidx.core.content.ContextCompat

/** Visual state of the bubble; the fill colour always mirrors the server state. */
enum class BubbleState(@ColorRes val colorRes: Int, @StringRes val labelRes: Int) {
    RUNNING(R.color.status_running, R.string.bubble_state_running),
    STARTING(R.color.status_starting, R.string.bubble_state_starting),
    STOPPED(R.color.status_stopped, R.string.bubble_state_stopped),
    FAILED(R.color.status_failed, R.string.bubble_state_failed),
}

/**
 * Draggable overlay bubble with edge docking.
 *
 * Behaviour:
 *  - drag moves the bubble by updating [WindowManager.LayoutParams.x]/`y`;
 *  - on release it snaps to the nearer screen edge using a short translationX animation
 *    (compositor-only, no layout passes), then commits the final position;
 *  - a docked bubble parks half off-screen so it stays out of the way, and starts fully
 *    visible the moment you drag it again;
 *  - tap opens the dashboard, long-press starts/stops the server;
 *  - position and docked side are persisted across service restarts.
 */
class FloatingBubble(
    private val context: Context,
    private val onTap: () -> Unit,
    private val onToggle: () -> Unit,
) {

    companion object {
        private const val PREFS = "bubble_prefs"
        private const val KEY_X = "x"
        private const val KEY_Y = "y"
        private const val KEY_DOCKED_SIDE = "docked_side" // -1 left, 1 right, 0 free
        private const val LONG_PRESS_MS = 450L
        private const val SNAP_DURATION_MS = 180L
    }

    private val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val prefs: SharedPreferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val mainHandler = Handler(Looper.getMainLooper())

    private val sizePx: Int = dp(56)
    private val sideMarginPx: Int = dp(8)
    private val touchSlop: Int = ViewConfiguration.get(context).scaledTouchSlop

    private val root: FrameLayout = FrameLayout(context).apply {
        layoutParams = FrameLayout.LayoutParams(sizePx, sizePx)
        background = ContextCompat.getDrawable(context, R.drawable.bubble_background)
        elevation = dp(6).toFloat()
        contentDescription = context.getString(R.string.bubble_description)
    }

    private val label: TextView = TextView(context).apply {
        text = "API"
        setTextColor(ContextCompat.getColor(context, android.R.color.white))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        layoutParams = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT,
        )
    }

    private val params = WindowManager.LayoutParams(
        sizePx,
        sizePx,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        },
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
            // Allows the docked (half off-screen) position.
            WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
        PixelFormat.TRANSLUCENT,
    ).apply {
        gravity = Gravity.TOP or Gravity.START
    }

    var isShowing: Boolean = false
        private set

    private var downRawX = 0f
    private var downRawY = 0f
    private var startX = 0
    private var startY = 0
    private var dragging = false
    private var longPressFired = false

    private val longPressRunnable = Runnable {
        if (!dragging) {
            longPressFired = true
            onToggle()
        }
    }

    init {
        root.addView(label)
        // The touch listener is attached further down: `touchListener` is a property
        // declared later in this class, and Kotlin runs initializers top-to-bottom, so
        // wiring it here would read an uninitialized field.
    }

    fun show() {
        if (isShowing) return
        if (!OverlayPermission.canDrawOverlays(context)) return

        val screenWidth = screenWidth()
        val dockedSide = prefs.getInt(KEY_DOCKED_SIDE, 0)
        params.x = when (dockedSide) {
            -1 -> dockedXFor(leftSide = true)
            1 -> dockedXFor(leftSide = false)
            else -> prefs.getInt(KEY_X, screenWidth - sizePx - sideMarginPx)
        }
        params.y = prefs.getInt(KEY_Y, dp(160))

        runCatching {
            windowManager.addView(root, params)
            isShowing = true
        }
    }

    fun hide() {
        if (!isShowing) return
        mainHandler.removeCallbacks(longPressRunnable)
        runCatching { windowManager.removeView(root) }
        isShowing = false
    }

    fun updateState(state: BubbleState) {
        root.backgroundTintList = ContextCompat.getColorStateList(context, state.colorRes)
        root.contentDescription = context.getString(state.labelRes)
        if (isShowing) {
            runCatching { windowManager.updateViewLayout(root, params) }
        }
    }

    // -----------------------------------------------------------------------
    // Gestures
    // -----------------------------------------------------------------------
    @SuppressLint("ClickableViewAccessibility")
    private val touchListener = View.OnTouchListener { _, event ->
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downRawX = event.rawX
                downRawY = event.rawY
                startX = params.x
                startY = params.y
                dragging = false
                longPressFired = false
                mainHandler.postDelayed(longPressRunnable, LONG_PRESS_MS)
                true
            }

            MotionEvent.ACTION_MOVE -> {
                val dx = event.rawX - downRawX
                val dy = event.rawY - downRawY
                if (!dragging && (kotlin.math.abs(dx) > touchSlop || kotlin.math.abs(dy) > touchSlop)) {
                    dragging = true
                    longPressFired = false
                    mainHandler.removeCallbacks(longPressRunnable)
                    // Pulling a docked bubble out makes it fully visible while dragging.
                    startX = undockedStartX(startX)
                }
                if (dragging) {
                    params.x = (startX + dx).toInt()
                    params.y = (startY + dy).toInt().coerceIn(0, maxY())
                    runCatching { windowManager.updateViewLayout(root, params) }
                }
                true
            }

            MotionEvent.ACTION_UP -> {
                mainHandler.removeCallbacks(longPressRunnable)
                when {
                    dragging -> {
                        dragging = false
                        snapToNearestEdge()
                    }
                    !longPressFired -> {
                        root.performClick()
                        onTap()
                    }
                }
                true
            }

            MotionEvent.ACTION_CANCEL -> {
                mainHandler.removeCallbacks(longPressRunnable)
                if (dragging) {
                    dragging = false
                    snapToNearestEdge()
                }
                true
            }

            else -> false
        }
    }

    init {
        // Safe here: `touchListener` has been initialized by this point.
        root.setOnTouchListener(touchListener)
    }

    /** Animates to the nearer edge, then persists the docked position. */
    private fun snapToNearestEdge() {
        val screenWidth = screenWidth()
        val goLeft = params.x + sizePx / 2 <= screenWidth / 2
        val targetX = if (goLeft) 0 else screenWidth - sizePx

        // Animate translationX (compositor-only) and commit params.x once at the end, so the
        // overlay never re-layouts on every frame.
        val delta = (targetX - params.x).toFloat()
        root.animate()
            .translationX(delta)
            .setDuration(SNAP_DURATION_MS)
            .withEndAction {
                params.x = targetX
                root.translationX = 0f
                runCatching { windowManager.updateViewLayout(root, params) }
                // Park it half off-screen so it stops covering content.
                params.x = dockedXFor(goLeft)
                runCatching { windowManager.updateViewLayout(root, params) }
                prefs.edit()
                    .putInt(KEY_X, params.x)
                    .putInt(KEY_Y, params.y)
                    .putInt(KEY_DOCKED_SIDE, if (goLeft) -1 else 1)
                    .apply()
            }
            .start()
    }

    private fun dockedXFor(leftSide: Boolean): Int {
        val screenWidth = screenWidth()
        return if (leftSide) -sizePx / 2 else screenWidth - sizePx / 2
    }

    /** Converts a docked (half off-screen) x into a fully visible one. */
    private fun undockedStartX(x: Int): Int {
        val screenWidth = screenWidth()
        return when {
            x < 0 -> -sizePx / 4
            x + sizePx > screenWidth -> screenWidth - sizePx + sizePx / 4
            else -> x
        }
    }

    private fun screenWidth(): Int {
        val metrics = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            windowManager.currentWindowMetrics.bounds
        } else {
            @Suppress("DEPRECATION")
            android.graphics.Rect(
                0,
                0,
                context.resources.displayMetrics.widthPixels,
                context.resources.displayMetrics.heightPixels,
            )
        }
        return metrics.width()
    }

    private fun maxY(): Int {
        val height = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            windowManager.currentWindowMetrics.bounds.height()
        } else {
            context.resources.displayMetrics.heightPixels
        }
        return (height - sizePx).coerceAtLeast(0)
    }

    private fun dp(value: Int): Int =
        (value * context.resources.displayMetrics.density).toInt()
}
