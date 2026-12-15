package com.coraia.easysink

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.OpenableColumns
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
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
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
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
        private const val PREFS_NAME = "easysink_android_prefs"
        private const val KEY_VOLUME_PAGING = "volume_paging_enabled"
        private const val MAX_SHARED_FILE_BYTES = 25 * 1024 * 1024
    }

    private lateinit var webView: WebView
    private lateinit var statusView: TextView
    private var backendOrigin: String? = null
    private var pageReady = false
    private var isReadingImmersive = false
    private var lastBackPressMs = 0L
    private var latestInsetsJson = """{"top":0,"bottom":0,"left":0,"right":0}"""
    private var pendingShareJson: String? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var tts: TextToSpeech? = null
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
        applyBarAppearance("#FAF8F4", true)

        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#FAF8F4"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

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
                webView.evaluateJavascript("window.__easySinkApplyInsets?.($latestInsetsJson);", null)
            }
            insets
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#FAF8F4"))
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
                    Log.d(
                        TAG,
                        "WebView[${consoleMessage.messageLevel()}] ${consoleMessage.message()} (${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})",
                    )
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
                    statusView.visibility = TextView.GONE
                    view.evaluateJavascript("window.__easySinkApplyInsets?.($latestInsetsJson);", null)
                    flushPendingShare()
                    val elapsed = SystemClock.elapsedRealtime() - bootStartMs
                    Log.i(TAG, "EASYSINK_PAGE_READY url=$url elapsed_ms=$elapsed")
                }
            }
        }

        statusView = TextView(this).apply {
            text = "EasySink 正在准备本地书房…"
            setTextColor(Color.parseColor("#3B342B"))
            textSize = 15f
            gravity = Gravity.CENTER
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        container.addView(webView)
        container.addView(statusView)
        setContentView(container)

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        initTextToSpeech()
        installBackHandler()
        captureIncomingIntent(intent)

        Thread(::bootstrapBackend, "easysink-bootstrap").start()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureIncomingIntent(intent)
        if (pageReady) {
            flushPendingShare()
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (isReadingImmersive && isVolumePagingEnabled()) {
            val code = event.keyCode
            if (code == KeyEvent.KEYCODE_VOLUME_DOWN || code == KeyEvent.KEYCODE_VOLUME_UP) {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                    val direction = if (code == KeyEvent.KEYCODE_VOLUME_DOWN) 1 else -1
                    webView.evaluateJavascript("window.__easySinkVolumeTurn?.($direction);", null)
                }
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onDestroy() {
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
                    webView.evaluateJavascript(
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
            } else {
                Log.w(TAG, "Android TextToSpeech init failed: status=$status")
            }
        }
    }

    private fun notifySpeechEvent(id: String, state: String, detail: String) {
        val idLit = JSONObject.quote(id)
        val stateLit = JSONObject.quote(state)
        val detailLit = JSONObject.quote(detail)
        runOnUiThread {
            if (pageReady) {
                webView.evaluateJavascript(
                    "window.__easySinkSpeechEvent?.($idLit,$stateLit,$detailLit);",
                    null,
                )
            }
        }
    }

    private fun captureIncomingIntent(intent: Intent?) {
        if (intent == null) return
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
        webView.evaluateJavascript("window.__easySinkReceiveShare?.($raw);", null)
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
                notifySpeechEvent(id, "error", "Android 本机语音引擎尚未就绪")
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
        fun consumePendingShare(): String {
            val raw = pendingShareJson ?: return ""
            pendingShareJson = null
            return raw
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
            val backendModule = Python.getInstance().getModule("android_backend")
            val resultJson = backendModule.callAttr(
                "start_backend",
                runtimeRoot.absolutePath,
                userDataDir.absolutePath,
                dictDir.absolutePath,
                token,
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
                backendOrigin = url
                val cookieManager = CookieManager.getInstance()
                cookieManager.setAcceptCookie(true)
                cookieManager.setAcceptThirdPartyCookies(webView, false)
                cookieManager.setCookie(url, "$cookieName=$token; Path=/; HttpOnly; SameSite=Strict")
                cookieManager.flush()
                webView.loadUrl("$url/")
            }
        } catch (err: Throwable) {
            Log.e(TAG, "EASYSINK_BOOT_FAILED", err)
            runOnUiThread {
                statusView.text = "本地书房启动失败：\n${err.message ?: err.javaClass.simpleName}"
                statusView.visibility = TextView.VISIBLE
            }
        }
    }

    private fun syncAssetsIfNeeded(runtimeRoot: File, dictDir: File) {
        val installTime = packageManager.getPackageInfo(packageName, 0).lastUpdateTime
        val expectedMarker = "${BuildConfig.VERSION_NAME}-${BuildConfig.BUILD_REVISION}-$installTime"
        val markerFile = File(runtimeRoot, ASSET_MARKER_FILE)
        val dbFile = File(dictDir, "stardict.db")
        val webIndex = File(runtimeRoot, "web/index.html")
        if (markerFile.exists() && markerFile.readText().trim() == expectedMarker && dbFile.exists() && webIndex.exists()) {
            return
        }
        runtimeRoot.mkdirs()
        val webDir = File(runtimeRoot, "web")
        if (webDir.exists()) {
            webDir.deleteRecursively()
        }
        copyAssetTree("web", webDir)
        dictDir.mkdirs()
        unpackGzipAsset("data/stardict.db.bin", dbFile)
        markerFile.writeText(expectedMarker)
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

    private fun generateToken(): String {
        val bytes = ByteArray(24)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }
}
