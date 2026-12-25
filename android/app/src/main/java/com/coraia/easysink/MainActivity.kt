package com.coraia.easysink

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Icon
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.PixelCopy
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.security.SecureRandom
import java.util.Locale
import java.util.zip.GZIPInputStream

class MainActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "EasySinkAndroid"
        private const val ASSET_MARKER_FILE = ".asset-revision"
        private const val HEAVY_ASSET_MARKER_FILE = ".heavy-web-v1"
        private const val DICT_MARKER_FILE = ".stardict-v1"
        private const val SNAPSHOT_FILE_NAME = "home_launch_snapshot.webp"
        private const val PREFS_NAME = "easysink_android_prefs"
        private const val KEY_VOLUME_PAGING = "volume_paging_enabled"
        private const val KEY_HOME_SNAPSHOT = "home_snapshot_json"
        private const val KEY_SNAPSHOT_W = "home_snapshot_w"
        private const val KEY_SNAPSHOT_H = "home_snapshot_h"
        private const val KEY_SNAPSHOT_THEME = "home_snapshot_theme"
        private const val KEY_SNAPSHOT_DOC_ID = "home_snapshot_doc_id"
        private const val KEY_ONBOARDING_DONE = "onboarding_done_v1"
        private const val EXTRA_ROUTE = "easysink_route"
        private const val CHILDREN_SHORTCUT_ID = "easysink_children_space"
        private const val MAX_SHARED_FILE_BYTES = 25 * 1024 * 1024
    }

    private data class BootSpec(
        val origin: String,
        val cookieName: String,
        val token: String,
        val cacheBust: String,
    )

    private var webView: WebView? = null
    private lateinit var rootContainer: FrameLayout
    private lateinit var splashOverlay: FrameLayout
    private lateinit var splashInsetHost: LinearLayout
    private lateinit var statusView: TextView
    private var splashBitmap: Bitmap? = null
    private var skeletonAnimator: ValueAnimator? = null
    private var splashDismissed = false
    private var backendOrigin: String? = null
    private var pendingBootSpec: BootSpec? = null
    private var bootLoaded = false
    private var pageReady = false
    private var isReadingImmersive = false
    private var lastBackPressMs = 0L
    private var latestInsetsJson = """{"top":0,"bottom":0,"left":0,"right":0}"""
    private var pendingShareJson: String? = null
    private var pendingRouteHash: String? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var tts: TextToSpeech? = null
    private val hostLogLock = Any()
    private val hostLogLines = ArrayDeque<String>(120)

    private fun recordHostLog(level: String, message: String) {
        val elapsedMs = SystemClock.elapsedRealtime() - bootStartMs
        val clean = message.replace('\n', ' ').trim().take(320)
        val line = "+${elapsedMs}ms [$level] $clean"
        synchronized(hostLogLock) {
            if (hostLogLines.size >= 120) hostLogLines.removeFirst()
            hostLogLines.addLast(line)
        }
    }
    @Volatile
    private var ttsReady = false
    private val bootStartMs = SystemClock.elapsedRealtime()

    private val openDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val callback = fileChooserCallback
        fileChooserCallback = null
        if (callback == null) return@registerForActivityResult
        if (result.resultCode != RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data!!
        val uris = mutableListOf<Uri>()
        data.data?.let { uris.add(it) }
        data.clipData?.let { clip ->
            for (idx in 0 until clip.itemCount) {
                clip.getItemAt(idx).uri?.let { uris.add(it) }
            }
        }
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        val savedTheme = prefs.getString(KEY_SNAPSHOT_THEME, "paper").orEmpty()
        val themeBgHex = when (savedTheme) {
            "night" -> "#181A1F"
            "sepia" -> "#F4EAD8"
            else -> "#FAF8F4"
        }
        val themeLightBars = savedTheme != "night"
        applyBarAppearance(themeBgHex, themeLightBars)

        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor(themeBgHex))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        rootContainer = container

        ViewCompat.setOnApplyWindowInsetsListener(container) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            latestInsetsJson = JSONObject()
                .put("top", Math.round(bars.top / density))
                .put("bottom", Math.round(bars.bottom / density))
                .put("left", Math.round(bars.left / density))
                .put("right", Math.round(bars.right / density))
                .toString()
            if (pageReady) {
                webView?.evaluateJavascript("window.__easySinkApplyInsets?.($latestInsetsJson);", null)
            }
            if (::splashInsetHost.isInitialized && splashOverlay.visibility == View.VISIBLE) {
                splashInsetHost.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            }
            insets
        }

        val density = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()
        fun roundedDrawable(fillHex: String, strokeHex: String? = null, radiusDp: Int = 10): GradientDrawable {
            return GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = radiusDp * density
                setColor(Color.parseColor(fillHex))
                if (strokeHex != null) {
                    setStroke(dp(1).coerceAtLeast(1), Color.parseColor(strokeHex))
                }
            }
        }

        val shimmerTargets = mutableListOf<View>()
        val isNight = savedTheme == "night"
        val cardFillHex = if (isNight) "#21242B" else if (savedTheme == "sepia") "#F7EFE0" else "#FCFBF7"
        val lineHex = if (isNight) "#2F3440" else "#E6DFD3"
        val barHex = if (isNight) "#2D323D" else "#EAE3D6"
        val accentHex = if (isNight) "#77B39D" else "#2B5445"

        // Try loading the pixel-exact real Home snapshot captured during the previous visit.
        val snapshotFile = File(filesDir, SNAPSHOT_FILE_NAME)
        val isLandscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        val loadedBitmap = if (snapshotFile.exists() && snapshotFile.length() > 1024L) {
            runCatching {
                val bmp = BitmapFactory.decodeFile(snapshotFile.absolutePath)
                if (bmp != null && ((bmp.width > bmp.height) == isLandscape)) {
                    bmp
                } else {
                    bmp?.recycle()
                    null
                }
            }.getOrNull()
        } else {
            null
        }
        splashBitmap = loadedBitmap

        splashOverlay = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor(themeBgHex))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        // Inset-aware layer for interactive hit zones (snapshot mode) OR clean skeleton (first-ever launch).
        splashInsetHost = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        // Subtle 2dp indeterminate hairline shown ONLY if the user taps during the ~1s background boot.
        val tapProgressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            visibility = View.INVISIBLE
            indeterminateTintList = ColorStateList.valueOf(Color.parseColor(accentHex))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(2).coerceAtLeast(2))
        }
        val queueRoute: (String) -> Unit = { routeHash ->
            pendingRouteHash = routeHash
            tapProgressBar.visibility = View.VISIBLE
        }

        val lastDocId = prefs.getString(KEY_SNAPSHOT_DOC_ID, "").orEmpty().toLongOrNull() ?: 0L

        if (loadedBitmap != null) {
            // Pixel-identical real Home screenshot at Frame 0 — zero visual jump on hydration!
            val snapImage = ImageView(this).apply {
                setImageBitmap(loadedBitmap)
                scaleType = ImageView.ScaleType.FIT_XY
                layoutParams = FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT,
                )
            }
            splashOverlay.addView(snapImage)

            // Transparent hit regions matching real Home layout so early taps queue their destination.
            // Restrict direct-open strictly to the upper Hero card rect (~230dp) so tapping a
            // different book cover in the lower belt or the resurface card never opens the wrong book!
            val topHit = View(this).apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(58))
                setOnClickListener { queueRoute("#/search?from=now") }
            }
            val heroHit = View(this).apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(248))
                if (lastDocId > 0L) {
                    setOnClickListener { queueRoute("#/read/$lastDocId") }
                }
            }
            val lowerPassiveSpacer = View(this).apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            }
            val bottomHits = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(60))
            }
            for (routeHash in listOf("#/", "#/library", "#/vocabulary", "#/notes", "#/profile")) {
                bottomHits.addView(
                    View(this).apply {
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f)
                        setOnClickListener { queueRoute(routeHash) }
                    },
                )
            }
            splashInsetHost.addView(topHit)
            splashInsetHost.addView(tapProgressBar)
            splashInsetHost.addView(heroHit)
            splashInsetHost.addView(lowerPassiveSpacer)
            splashInsetHost.addView(bottomHits)
        } else {
            // First-ever launch (no snapshot yet): calm pure warm-paper skeleton (zero dry text, zero fake UI).
            val topBar = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(14), dp(10), dp(14), dp(10))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(58))
            }
            val searchPill = View(this).apply {
                background = roundedDrawable(cardFillHex, lineHex, 20)
                layoutParams = LinearLayout.LayoutParams(0, dp(38), 1f).apply { marginEnd = dp(10) }
                setOnClickListener { queueRoute("#/search?from=now") }
            }
            val addCircle = View(this).apply {
                background = roundedDrawable(cardFillHex, lineHex, 19)
                layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
            }
            shimmerTargets.add(searchPill)
            shimmerTargets.add(addCircle)
            topBar.addView(searchPill)
            topBar.addView(addCircle)

            val leafWrap = FrameLayout(this).apply {
                setPadding(dp(14), dp(4), dp(14), dp(14))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            }
            val paperCard = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                background = roundedDrawable(cardFillHex, lineHex, 12)
                setPadding(dp(22), dp(26), dp(22), dp(22))
                layoutParams = FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT,
                )
            }
            fun skelRow(pct: Float, heightDp: Int, bottomMarginDp: Int, radiusDp: Int = 6) {
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                    ).apply { bottomMargin = dp(bottomMarginDp) }
                }
                val bar = View(this).apply {
                    background = roundedDrawable(barHex, null, radiusDp)
                    layoutParams = LinearLayout.LayoutParams(0, dp(heightDp), pct)
                    shimmerTargets.add(this)
                }
                row.addView(bar)
                if (pct < 0.99f) {
                    row.addView(View(this).apply {
                        layoutParams = LinearLayout.LayoutParams(0, dp(heightDp), (1f - pct).coerceAtLeast(0.01f))
                    })
                }
                paperCard.addView(row)
            }
            skelRow(0.24f, 18, 22, 6)
            skelRow(0.72f, 24, 12, 7)
            skelRow(0.46f, 13, 24, 6)
            skelRow(0.95f, 14, 12, 6)
            skelRow(0.88f, 14, 12, 6)
            skelRow(0.92f, 14, 12, 6)
            skelRow(0.64f, 14, 12, 6)
            paperCard.addView(View(this).apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            })
            val coverRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                )
            }
            for (i in 0..2) {
                val cover = View(this).apply {
                    background = roundedDrawable(barHex, null, 8)
                    layoutParams = LinearLayout.LayoutParams(0, dp(96), 1f).apply {
                        if (i < 2) marginEnd = dp(12)
                    }
                    shimmerTargets.add(this)
                }
                coverRow.addView(cover)
            }
            paperCard.addView(coverRow)
            leafWrap.addView(paperCard)

            val tabBar = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
                setPadding(dp(12), dp(8), dp(12), dp(8))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(56))
            }
            for (i in 0..4) {
                val pill = View(this).apply {
                    background = roundedDrawable(barHex, null, 8)
                    layoutParams = LinearLayout.LayoutParams(dp(28), dp(22)).apply {
                        marginStart = dp(18)
                        marginEnd = dp(18)
                    }
                    shimmerTargets.add(this)
                }
                tabBar.addView(pill)
            }
            splashInsetHost.addView(topBar)
            splashInsetHost.addView(tapProgressBar)
            splashInsetHost.addView(leafWrap)
            splashInsetHost.addView(tabBar)
        }

        // Hidden unless fatal startup error occurs
        statusView = TextView(this).apply {
            visibility = View.GONE
            setTextColor(Color.parseColor("#8B2E2E"))
            setBackgroundColor(Color.parseColor(themeBgHex))
            textSize = 13f
            gravity = Gravity.CENTER
            setPadding(dp(20), dp(14), dp(20), dp(14))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            )
        }

        splashOverlay.addView(splashInsetHost)
        splashOverlay.addView(statusView)

        if (shimmerTargets.isNotEmpty()) {
            skeletonAnimator = ValueAnimator.ofFloat(0.45f, 1.0f).apply {
                duration = 900L
                repeatMode = ValueAnimator.REVERSE
                repeatCount = ValueAnimator.INFINITE
                addUpdateListener { anim ->
                    val alpha = anim.animatedValue as Float
                    for (v in shimmerTargets) v.alpha = alpha
                }
                start()
            }
        }

        container.addView(splashOverlay)
        setContentView(container)
        ViewCompat.requestApplyInsets(container)

        captureIncomingIntent(intent)
        // Start embedded Python/FastAPI immediately on a background thread,
        // and defer Chromium WebView creation by 1 frame so Frame 0 paints immediately.
        Thread(::bootstrapBackend, "easysink-bootstrap").start()
        installBackHandler()
        container.post {
            initWebView(container)
        }
        container.postDelayed({
            initTextToSpeech()
            registerChildrenShortcut()
        }, 600L)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun initWebView(container: FrameLayout) {
        if (isFinishing || isDestroyed || webView != null) return
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        val created = WebView(this).apply {
            val savedTheme = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_SNAPSHOT_THEME, "paper").orEmpty()
            val bgHex = when (savedTheme) {
                "night" -> "#232B27"
                "sepia" -> "#F8EEDB"
                else -> "#FFFEFA"
            }
            setBackgroundColor(Color.parseColor(bgHex))
            defaultFocusHighlightEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                mediaPlaybackRequiresUserGesture = false
                setSupportZoom(false)
                builtInZoomControls = false
            }
            addJavascriptInterface(AndroidHostBridge(), "easySinkHost")
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                    val lvl = consoleMessage.messageLevel()
                    val msg = "WebView[$lvl] ${consoleMessage.message()} (${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})"
                    Log.d(TAG, msg)
                    if (lvl == ConsoleMessage.MessageLevel.ERROR || lvl == ConsoleMessage.MessageLevel.WARNING) {
                        recordHostLog(lvl.name, msg)
                    }
                    return true
                }

                override fun onShowFileChooser(
                    webView: WebView,
                    filePathCallback: ValueCallback<Array<Uri>>,
                    fileChooserParams: FileChooserParams,
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        putExtra(
                            Intent.EXTRA_MIME_TYPES,
                            arrayOf(
                                "application/epub+zip",
                                "application/pdf",
                                "text/plain",
                                "text/markdown",
                                "application/json",
                                "text/csv",
                                "text/comma-separated-values",
                                "application/octet-stream",
                            ),
                        )
                    }
                    return try {
                        openDocumentLauncher.launch(intent)
                        true
                    } catch (err: Throwable) {
                        Log.e(TAG, "Failed to open SAF picker", err)
                        fileChooserCallback = null
                        false
                    }
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val origin = backendOrigin ?: return true
                    val target = request.url.toString()
                    if (target.startsWith(origin)) return false
                    if (target.startsWith("https://") || target.startsWith("http://")) {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, request.url))
                        } catch (err: Throwable) {
                            Log.w(TAG, "Unable to open external URL: $target", err)
                        }
                    }
                    return true
                }

                override fun onPageFinished(view: WebView, url: String) {
                    pageReady = true
                    view.evaluateJavascript("window.__easySinkApplyInsets?.($latestInsetsJson);", null)
                    flushPendingShare()
                    // Wait for app.js to finish first route paint (notifyFirstPaintReady) so
                    // there is zero blank flash; safety fallback ensures the shell never sticks.
                    view.postDelayed({ dismissInstantShell("fallback") }, 2200L)
                    val elapsed = SystemClock.elapsedRealtime() - bootStartMs
                    Log.i(TAG, "EASYSINK_PAGE_READY url=$url elapsed_ms=$elapsed")
                    recordHostLog("INFO", "EASYSINK_PAGE_READY elapsed_ms=$elapsed")
                }
            }
        }
        webView = created
        container.addView(created, 0)
        Log.i(TAG, "EASYSINK_WEBVIEW_READY elapsed_ms=${SystemClock.elapsedRealtime() - bootStartMs}")
        maybeLoadBackendUrl()
    }

    private fun maybeLoadBackendUrl() {
        if (bootLoaded) return
        val wv = webView ?: return
        val spec = pendingBootSpec ?: return
        bootLoaded = true
        backendOrigin = spec.origin
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(wv, false)
        cookieManager.setCookie(spec.origin, "${spec.cookieName}=${spec.token}; Path=/; HttpOnly; SameSite=Strict")
        cookieManager.flush()
        val initialHash = pendingRouteHash?.also { pendingRouteHash = null } ?: ""
        wv.loadUrl("${spec.origin}/${spec.cacheBust}$initialHash")
    }

    override fun onResume() {
        super.onResume()
        if (Python.isStarted()) {
            val proxyUrl = resolveSystemHttpProxy()
            Thread({
                runCatching {
                    Python.getInstance().getModule("android_backend").callAttr("sync_system_proxy", proxyUrl)
                }
            }, "easysink-proxy-sync").start()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureIncomingIntent(intent)
        if (pageReady) {
            flushPendingRoute()
            flushPendingShare()
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (isReadingImmersive && isVolumePagingEnabled()) {
            val code = event.keyCode
            if (code == KeyEvent.KEYCODE_VOLUME_DOWN || code == KeyEvent.KEYCODE_VOLUME_UP) {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                    val direction = if (code == KeyEvent.KEYCODE_VOLUME_DOWN) 1 else -1
                    webView?.evaluateJavascript("window.__easySinkVolumeTurn?.($direction);", null)
                }
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun dismissInstantShell(source: String = "js") {
        if (splashDismissed) return
        splashDismissed = true
        val elapsed = SystemClock.elapsedRealtime() - bootStartMs
        Log.i(TAG, "EASYSINK_FIRST_PAINT elapsed_ms=$elapsed source=$source snapshot=${splashBitmap != null}")
        skeletonAnimator?.cancel()
        skeletonAnimator = null
        if (splashOverlay.visibility == View.VISIBLE) {
            val fadeMs = if (splashBitmap != null) 90L else 140L
            splashOverlay.animate()
                .alpha(0f)
                .setDuration(fadeMs)
                .withEndAction {
                    splashOverlay.visibility = View.GONE
                    splashOverlay.removeAllViews()
                    splashBitmap?.recycle()
                    splashBitmap = null
                }
                .start()
        }
    }

    private fun captureHomeSnapshotBitmap(docId: String, theme: String) {
        if (isFinishing || isDestroyed || !splashDismissed || splashOverlay.visibility == View.VISIBLE) return
        val wv = webView ?: return
        val w = wv.width
        val h = wv.height
        if (w <= 0 || h <= 0) return

        val bitmap = runCatching { Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888) }.getOrNull() ?: return
        val persist: (Bitmap) -> Unit = { bmp ->
            Thread({
                runCatching {
                    val outFile = File(filesDir, SNAPSHOT_FILE_NAME)
                    val tmpFile = File(filesDir, "$SNAPSHOT_FILE_NAME.tmp")
                    val fmt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        Bitmap.CompressFormat.WEBP_LOSSY
                    } else {
                        @Suppress("DEPRECATION")
                        Bitmap.CompressFormat.WEBP
                    }
                    FileOutputStream(tmpFile).use { fos ->
                        bmp.compress(fmt, 88, fos)
                    }
                    if (outFile.exists()) outFile.delete()
                    tmpFile.renameTo(outFile)
                    val normalizedTheme = theme.ifBlank { "paper" }
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                        .edit()
                        .putInt(KEY_SNAPSHOT_W, w)
                        .putInt(KEY_SNAPSHOT_H, h)
                        .putString(KEY_SNAPSHOT_THEME, normalizedTheme)
                        .putString(KEY_SNAPSHOT_DOC_ID, docId)
                        .commit()
                    val bgHex = when (normalizedTheme) {
                        "night" -> "#232B27"
                        "sepia" -> "#F8EEDB"
                        else -> "#FFFEFA"
                    }
                    runOnUiThread {
                        webView?.setBackgroundColor(Color.parseColor(bgHex))
                    }
                    Log.i(TAG, "EASYSINK_SNAPSHOT_SAVED ${w}x${h} theme=$theme bytes=${outFile.length()}")
                }.onFailure { err ->
                    Log.w(TAG, "Failed to persist home snapshot", err)
                }
                bmp.recycle()
            }, "easysink-snapshot-save").apply {
                isDaemon = true
                priority = Thread.MIN_PRIORITY
            }.start()
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val loc = IntArray(2)
            wv.getLocationInWindow(loc)
            val rect = Rect(loc[0], loc[1], loc[0] + w, loc[1] + h)
            try {
                PixelCopy.request(
                    window,
                    rect,
                    bitmap,
                    { result ->
                        if (result == PixelCopy.SUCCESS) {
                            persist(bitmap)
                        } else {
                            bitmap.recycle()
                        }
                    },
                    Handler(Looper.getMainLooper()),
                )
                return
            } catch (err: Throwable) {
                Log.w(TAG, "PixelCopy failed, using View.draw fallback", err)
            }
        }
        try {
            val canvas = Canvas(bitmap)
            wv.draw(canvas)
            persist(bitmap)
        } catch (err: Throwable) {
            bitmap.recycle()
            Log.w(TAG, "Fallback snapshot capture failed", err)
        }
    }

    override fun onDestroy() {
        skeletonAnimator?.cancel()
        skeletonAnimator = null
        splashBitmap?.recycle()
        splashBitmap = null
        tts?.stop()
        tts?.shutdown()
        tts = null
        super.onDestroy()
    }

    private fun isVolumePagingEnabled(): Boolean {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getBoolean(KEY_VOLUME_PAGING, true)
    }

    private fun applyBarAppearance(hexColor: String, lightIcons: Boolean) {
        try {
            val color = Color.parseColor(hexColor)
            @Suppress("DEPRECATION")
            window.statusBarColor = color
            @Suppress("DEPRECATION")
            window.navigationBarColor = color
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.isAppearanceLightStatusBars = lightIcons
            controller.isAppearanceLightNavigationBars = lightIcons
        } catch (err: Throwable) {
            Log.w(TAG, "Failed to update bar appearance", err)
        }
    }

    private fun applyImmersiveMode(active: Boolean) {
        isReadingImmersive = active
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        if (active) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun installBackHandler() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (!pageReady) {
                        finish()
                        return
                    }
                    val wv = webView
                    if (wv == null) {
                        finish()
                        return
                    }
                    wv.evaluateJavascript(
                        "(function(){return Boolean(window.__easySinkHandleBack && window.__easySinkHandleBack());})()",
                    ) { raw ->
                        if (raw == "true") return@evaluateJavascript
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastBackPressMs <= 2000L) {
                            finish()
                        } else {
                            lastBackPressMs = now
                            Toast.makeText(
                                this@MainActivity,
                                "再按一次返回键退出 EasySink",
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                    }
                }
            },
        )
    }

    private fun initTextToSpeech() {
        tts = TextToSpeech(applicationContext) { status ->
            if (status == TextToSpeech.SUCCESS) {
                tts?.language = Locale.US
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) {
                        notifySpeechEvent(utteranceId ?: return, "done", "")
                    }

                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        notifySpeechEvent(utteranceId ?: return, "error", "Android 本机朗读失败")
                    }

                    override fun onError(utteranceId: String?, errorCode: Int) {
                        notifySpeechEvent(utteranceId ?: return, "error", "Android 本机朗读失败 ($errorCode)")
                    }

                    override fun onStop(utteranceId: String?, interrupted: Boolean) {
                        notifySpeechEvent(utteranceId ?: return, "cancelled", "")
                    }
                })
                ttsReady = true
                notifySpeechReady()
            } else {
                Log.w(TAG, "Android TextToSpeech init failed: status=$status")
                notifySpeechReady()
            }
        }
    }

    private fun notifySpeechReady() {
        webView?.post {
            webView?.evaluateJavascript(
                "window.__easySinkSpeechReady?.(${ttsReady});",
                null,
            )
        }
    }

    private fun notifySpeechEvent(id: String, state: String, detail: String) {
        val idLit = JSONObject.quote(id)
        val stateLit = JSONObject.quote(state)
        val detailLit = JSONObject.quote(detail)
        runOnUiThread {
            if (pageReady) {
                webView?.evaluateJavascript(
                    "window.__easySinkSpeechEvent?.($idLit,$stateLit,$detailLit);",
                    null,
                )
            }
        }
    }

    private fun buildChildrenShortcutInfo(): ShortcutInfo? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return null
        val launch = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            putExtra(EXTRA_ROUTE, "#/children")
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        return ShortcutInfo.Builder(this, CHILDREN_SHORTCUT_ID)
            .setShortLabel("绘本空间")
            .setLongLabel("打开少儿绘本空间")
            .setIcon(Icon.createWithResource(this, R.mipmap.ic_launcher))
            .setIntent(launch)
            .build()
    }

    private fun registerChildrenShortcut() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return
        runCatching {
            val mgr = getSystemService(ShortcutManager::class.java) ?: return
            val info = buildChildrenShortcutInfo() ?: return
            mgr.dynamicShortcuts = listOf(info)
        }.onFailure { err ->
            Log.w(TAG, "Unable to register children shortcut", err)
        }
    }

    private fun flushPendingRoute() {
        val route = pendingRouteHash ?: return
        pendingRouteHash = null
        val quoted = JSONObject.quote(route)
        webView?.evaluateJavascript("window.location.hash=$quoted;", null)
    }

    private fun captureIncomingIntent(intent: Intent?) {
        if (intent == null) return
        val requestedRoute = intent.getStringExtra(EXTRA_ROUTE)?.trim().orEmpty()
        if (requestedRoute.startsWith("#/")) {
            pendingRouteHash = requestedRoute
            return
        }
        val action = intent.action ?: return
        if (action == Intent.ACTION_SEND) {
            @Suppress("DEPRECATION")
            val streamUri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            if (streamUri != null) {
                stageSharedFileUri(streamUri, intent.type)
                return
            }
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
            if (text.isNotEmpty()) {
                val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
                val payload = JSONObject()
                    .put("text", text)
                    .put("title", subject)
                pendingShareJson = payload.toString()
            }
        } else if (action == Intent.ACTION_VIEW) {
            val uri = intent.data ?: return
            if (uri.scheme == "content" || uri.scheme == "file") {
                stageSharedFileUri(uri, intent.type)
            }
        }
    }

    private fun stageSharedFileUri(uri: Uri, fallbackMime: String?) {
        Thread({
            try {
                val filename = resolveDisplayName(uri) ?: "shared-reading.epub"
                val mime = contentResolver.getType(uri) ?: fallbackMime ?: "application/octet-stream"
                val bytes = readBoundedUriBytes(uri)
                val payload = JSONObject()
                    .put("filename", filename)
                    .put("mimeType", mime)
                    .put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                pendingShareJson = payload.toString()
                runOnUiThread {
                    if (pageReady) flushPendingShare()
                }
            } catch (err: Throwable) {
                Log.e(TAG, "Failed to read shared file URI", err)
                runOnUiThread {
                    Toast.makeText(
                        this@MainActivity,
                        "无法读取分享文件：${err.message ?: "文件过大或无权限"}",
                        Toast.LENGTH_LONG,
                    ).show()
                }
            }
        }, "easysink-share-read").start()
    }

    private fun resolveDisplayName(uri: Uri): String? {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) return cursor.getString(idx)
            }
        }
        return uri.lastPathSegment?.substringAfterLast('/')
    }

    private fun readBoundedUriBytes(uri: Uri): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16384)
        var total = 0
        contentResolver.openInputStream(uri)?.use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                total += read
                if (total > MAX_SHARED_FILE_BYTES) {
                    throw IllegalArgumentException("文件超过 25 MB 限制")
                }
                out.write(buffer, 0, read)
            }
        } ?: throw IllegalStateException("无法打开文件流")
        return out.toByteArray()
    }

    private fun flushPendingShare() {
        val raw = pendingShareJson ?: return
        pendingShareJson = null
        webView?.evaluateJavascript("window.__easySinkReceiveShare?.($raw);", null)
    }

    private inner class AndroidHostBridge {
        @JavascriptInterface
        fun getInsets(): String = latestInsetsJson

        @JavascriptInterface
        fun setThemeColor(hex: String, lightIcons: Boolean) {
            runOnUiThread { applyBarAppearance(hex, lightIcons) }
        }

        @JavascriptInterface
        fun setImmersive(active: Boolean) {
            runOnUiThread { applyImmersiveMode(active) }
        }

        @JavascriptInterface
        fun isVolumePaging(): Boolean = isVolumePagingEnabled()

        @JavascriptInterface
        fun setVolumePaging(enabled: Boolean) {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_VOLUME_PAGING, enabled)
                .apply()
        }

        @JavascriptInterface
        fun speak(id: String, text: String, lang: String, rate: Float) {
            val engine = tts
            if (engine == null || !ttsReady) {
                notifySpeechEvent(id, "error", "本机语音引擎尚未就绪，请稍后重试；若一直不可用，请在系统设置中启用或安装语音服务引擎并下载英文语音包")
                return
            }
            val availability = engine.isLanguageAvailable(Locale.US)
            if (availability == TextToSpeech.LANG_MISSING_DATA || availability == TextToSpeech.LANG_NOT_SUPPORTED) {
                notifySpeechEvent(id, "error", "本机语音引擎缺少英文语音数据，请在系统语音设置中下载英文语音包")
                return
            }
            val locale = Locale.forLanguageTag(lang.ifBlank { "en-US" })
            engine.language = locale
            engine.setSpeechRate(rate.coerceIn(0.5f, 2.0f))
            val params = Bundle()
            val status = engine.speak(text, TextToSpeech.QUEUE_FLUSH, params, id)
            if (status != TextToSpeech.SUCCESS) {
                notifySpeechEvent(id, "error", "Android 本机朗读调用失败")
            }
        }

        @JavascriptInterface
        fun stopSpeech() {
            tts?.stop()
        }

        @JavascriptInterface
        fun speechReady(): Boolean = tts != null && ttsReady

        @JavascriptInterface
        fun consumePendingShare(): String {
            val raw = pendingShareJson ?: return ""
            pendingShareJson = null
            return raw
        }

        @JavascriptInterface
        fun notifyFirstPaintReady() {
            runOnUiThread { dismissInstantShell("js") }
        }

        @JavascriptInterface
        fun saveHomeSnapshot(json: String) {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(KEY_HOME_SNAPSHOT, json)
                .apply()
        }

        @JavascriptInterface
        fun captureHomeSnapshot(docId: String, theme: String) {
            runOnUiThread { captureHomeSnapshotBitmap(docId, theme) }
        }

        @JavascriptInterface
        fun invalidateHomeSnapshot() {
            File(filesDir, SNAPSHOT_FILE_NAME).delete()
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .remove(KEY_SNAPSHOT_W)
                .remove(KEY_SNAPSHOT_H)
                .apply()
        }

        @JavascriptInterface
        fun isOnboardingDone(): Boolean {
            return getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .getBoolean(KEY_ONBOARDING_DONE, false)
        }

        @JavascriptInterface
        fun setOnboardingDone(done: Boolean) {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_ONBOARDING_DONE, done)
                .commit()
        }

        @JavascriptInterface
        fun haptic(kind: String) {
            runOnUiThread {
                val target = webView ?: return@runOnUiThread
                val code = when (kind) {
                    "confirm", "success" ->
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            android.view.HapticFeedbackConstants.CONFIRM
                        } else {
                            android.view.HapticFeedbackConstants.CONTEXT_CLICK
                        }
                    "long-press" -> android.view.HapticFeedbackConstants.LONG_PRESS
                    else -> android.view.HapticFeedbackConstants.CLOCK_TICK
                }
                target.performHapticFeedback(code)
            }
        }

        @JavascriptInterface
        fun pinChildrenShortcut(): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
            val mgr = getSystemService(ShortcutManager::class.java) ?: return false
            if (!mgr.isRequestPinShortcutSupported) return false
            val info = buildChildrenShortcutInfo() ?: return false
            return runCatching { mgr.requestPinShortcut(info, null) }.getOrDefault(false)
        }

        @JavascriptInterface
        fun getDiagnosticLogs(): String {
            val header = buildString {
                append("Device: ").append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
                append(" (Android ").append(Build.VERSION.RELEASE).append(" / SDK ").append(Build.VERSION.SDK_INT).append(")\n")
                append("Package: ").append(packageName).append(" v").append(BuildConfig.VERSION_NAME)
                append(" (b").append(BuildConfig.VERSION_CODE).append(")\n")
                append("Insets: ").append(latestInsetsJson).append('\n')
            }
            val lines = synchronized(hostLogLock) { hostLogLines.toList() }
            return header + lines.joinToString("\n")
        }

        @JavascriptInterface
        fun copyTextToClipboard(label: String, text: String): Boolean {
            return runCatching {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
                cm.setPrimaryClip(ClipData.newPlainText(label.ifBlank { "EasySink Log" }, text))
                true
            }.getOrDefault(false)
        }

        @JavascriptInterface
        fun shareDiagnosticLog(filename: String, content: String): Boolean {
            return runCatching {
                val safeName = filename.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "easysink-log.txt" }
                val dir = File(cacheDir, "diag_logs").apply { mkdirs() }
                // Keep at most 5 recent cached exports so cacheDir never grows unbounded.
                dir.listFiles()?.sortedByDescending { it.lastModified() }?.drop(4)?.forEach { it.delete() }
                val outFile = File(dir, safeName)
                outFile.writeText(content, Charsets.UTF_8)
                val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", outFile)
                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_SUBJECT, "EasySink 诊断日志 ($safeName)")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val chooser = Intent.createChooser(shareIntent, "分享 EasySink 诊断日志")
                runOnUiThread { startActivity(chooser) }
                true
            }.onFailure { err ->
                Log.w(TAG, "Failed to share diagnostic log", err)
                recordHostLog("WARN", "shareDiagnosticLog failed: ${err.message}")
            }.getOrDefault(false)
        }
    }

    private fun bootstrapBackend() {
        try {
            val runtimeRoot = File(filesDir, "runtime")
            val userDataDir = File(filesDir, "user-data").apply { mkdirs() }
            val dictDir = File(runtimeRoot, "data")
            syncAssetsIfNeeded(runtimeRoot, dictDir)

            if (!Python.isStarted()) {
                Python.start(AndroidPlatform(applicationContext))
            }
            val token = generateToken()
            val proxyUrl = resolveSystemHttpProxy()
            val backendModule = Python.getInstance().getModule("android_backend")
            val resultJson = backendModule.callAttr(
                "start_backend",
                runtimeRoot.absolutePath,
                userDataDir.absolutePath,
                dictDir.absolutePath,
                token,
                proxyUrl,
            ).toString()
            val info = JSONObject(resultJson)
            val url = info.getString("url")
            val cookieName = info.getString("cookie_name")
            val pythonVersion = info.optString("python", "unknown")
            val elapsed = SystemClock.elapsedRealtime() - bootStartMs
            Log.i(TAG, "EASYSINK_READY url=$url python=$pythonVersion cold_start_ms=$elapsed")
            if (BuildConfig.DEBUG) {
                val readyFile = File(userDataDir, "android-ready.json")
                readyFile.writeText(
                    JSONObject()
                        .put("url", url)
                        .put("port", info.getInt("port"))
                        .put("cookie_name", cookieName)
                        .put("token", token)
                        .put("cold_start_ms", elapsed)
                        .toString(),
                )
            }

            runOnUiThread {
                val overlayMeta = File(filesDir, "runtime/web/overlay.json")
                val versionStamp = if (overlayMeta.exists()) {
                    runCatching {
                        JSONObject(overlayMeta.readText()).optLong("overlay_build", BuildConfig.VERSION_CODE.toLong())
                    }.getOrDefault(BuildConfig.VERSION_CODE.toLong())
                } else {
                    BuildConfig.VERSION_CODE.toLong()
                }
                pendingBootSpec = BootSpec(
                    origin = url,
                    cookieName = cookieName,
                    token = token,
                    cacheBust = "?v=$versionStamp",
                )
                maybeLoadBackendUrl()
            }
        } catch (err: Throwable) {
            Log.e(TAG, "EASYSINK_BOOT_FAILED", err)
            runOnUiThread {
                statusView.text = "本地书房启动失败：\n${err.message ?: err.javaClass.simpleName}"
                statusView.visibility = View.VISIBLE
                splashOverlay.alpha = 1f
                splashOverlay.visibility = View.VISIBLE
            }
        }
    }

    private fun syncAssetsIfNeeded(runtimeRoot: File, dictDir: File) {
        val installTime = packageManager.getPackageInfo(packageName, 0).lastUpdateTime
        val expectedMarker = "${BuildConfig.VERSION_NAME}-${BuildConfig.BUILD_REVISION}-$installTime"
        val markerFile = File(runtimeRoot, ASSET_MARKER_FILE)
        val heavyMarkerFile = File(runtimeRoot, HEAVY_ASSET_MARKER_FILE)
        val dictMarkerFile = File(dictDir, DICT_MARKER_FILE)
        val dbFile = File(dictDir, "stardict.db")
        val webDir = File(runtimeRoot, "web")
        val webIndex = File(webDir, "index.html")
        val webUpToDate = markerFile.exists() && markerFile.readText().trim() == expectedMarker && webIndex.exists()
        val heavyUpToDate =
            File(webDir, "vendor").exists() &&
                File(webDir, "assets/picturebook-full").exists() &&
                (heavyMarkerFile.exists() || (File(webDir, "vendor").list()?.isNotEmpty() == true))
        // unpackGzipAsset writes via atomic temp+rename, so an existing >10MB stardict.db is already complete.
        val dictUpToDate = dbFile.exists() && dbFile.length() > 10_000_000L

        if (!webUpToDate) {
            runtimeRoot.mkdirs()
            // Sync only the lightweight core UI (~1.2 MB: root html/js/css, plugins/, brand & paper textures)
            // on the critical boot path. Never delete heavy vendor/ or picturebook-* directories on APK upgrade.
            syncCoreWebAssets(webDir)
            markerFile.writeText(expectedMarker)
        }
        if (!dictUpToDate) {
            dictDir.mkdirs()
            unpackGzipAsset("data/stardict.db.bin", dbFile)
            dictMarkerFile.writeText("ok")
        }
        if (!heavyUpToDate) {
            // Unpack 35 MB of PDF.js vendor + picturebook art on a background daemon thread
            // so cold start to Home never waits on assets the Home screen doesn't need.
            Thread({
                runCatching {
                    syncHeavyWebAssets(webDir)
                    heavyMarkerFile.writeText("ok")
                    Log.i(TAG, "EASYSINK_HEAVY_ASSETS_READY elapsed_ms=${SystemClock.elapsedRealtime() - bootStartMs}")
                }.onFailure { err ->
                    Log.w(TAG, "Heavy web asset background sync failed", err)
                }
            }, "easysink-heavy-assets").apply {
                isDaemon = true
                priority = Thread.MIN_PRIORITY
            }.start()
        }
        Log.i(
            TAG,
            "EASYSINK_ASSETS_DONE elapsed_ms=${SystemClock.elapsedRealtime() - bootStartMs} webUpToDate=$webUpToDate heavyUpToDate=$heavyUpToDate dictUpToDate=$dictUpToDate",
        )
    }

    private fun isHeavyWebSubdir(parentAssetPath: String, child: String): Boolean {
        if (parentAssetPath == "web" && child == "vendor") return true
        if (parentAssetPath == "web/assets" && child.startsWith("picturebook")) return true
        return false
    }

    private fun syncCoreWebAssets(webDir: File) {
        webDir.mkdirs()
        // Remove stale overlay metadata when a newer APK supersedes an older overlay.
        File(webDir, "overlay.json").delete()
        val topEntries = assets.list("web") ?: emptyArray()
        for (entry in topEntries) {
            if (isHeavyWebSubdir("web", entry)) continue
            if (entry == "assets") {
                val assetsDir = File(webDir, "assets").apply { mkdirs() }
                val assetEntries = assets.list("web/assets") ?: emptyArray()
                for (sub in assetEntries) {
                    if (isHeavyWebSubdir("web/assets", sub)) continue
                    copyAssetTree("web/assets/$sub", File(assetsDir, sub))
                }
            } else {
                copyAssetTree("web/$entry", File(webDir, entry))
            }
        }
    }

    private fun syncHeavyWebAssets(webDir: File) {
        webDir.mkdirs()
        copyAssetTree("web/vendor", File(webDir, "vendor"))
        val assetsDir = File(webDir, "assets").apply { mkdirs() }
        val assetEntries = assets.list("web/assets") ?: emptyArray()
        for (sub in assetEntries) {
            if (isHeavyWebSubdir("web/assets", sub)) {
                copyAssetTree("web/assets/$sub", File(assetsDir, sub))
            }
        }
    }

    private fun copyAssetTree(assetPath: String, targetDir: File) {
        val children = assets.list(assetPath) ?: emptyArray()
        if (children.isEmpty()) {
            targetDir.parentFile?.mkdirs()
            assets.open(assetPath).use { input ->
                FileOutputStream(targetDir).use { output ->
                    input.copyTo(output)
                }
            }
            return
        }
        targetDir.mkdirs()
        for (child in children) {
            copyAssetTree("$assetPath/$child", File(targetDir, child))
        }
    }

    private fun unpackGzipAsset(assetPath: String, targetFile: File) {
        val tempFile = File(targetFile.parentFile, ".${targetFile.name}.tmp")
        assets.open(assetPath).use { raw ->
            GZIPInputStream(raw).use { gzip ->
                FileOutputStream(tempFile).use { output ->
                    gzip.copyTo(output)
                }
            }
        }
        if (targetFile.exists()) {
            targetFile.delete()
        }
        tempFile.renameTo(targetFile)
    }

    private fun resolveSystemHttpProxy(): String {
        return runCatching {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val proxy = cm?.defaultProxy
            val host = proxy?.host?.takeIf { it.isNotBlank() } ?: System.getProperty("http.proxyHost").orEmpty().trim()
            val port = when {
                proxy != null && proxy.port > 0 -> proxy.port
                else -> System.getProperty("http.proxyPort")?.toIntOrNull() ?: 0
            }
            if (host.isNotBlank() && port in 1..65535) "http://$host:$port" else ""
        }.getOrDefault("")
    }

    private fun generateToken(): String {
        val bytes = ByteArray(24)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }
}
