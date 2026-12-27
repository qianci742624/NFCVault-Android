package com.nfcvault.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewTreeObserver
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.FileInputStream
import java.io.IOException
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var lockVeil: FrameLayout
    private lateinit var lockMessageView: TextView
    private lateinit var store: VaultStore
    private lateinit var rootEngine: RootUidEngine
    private lateinit var imageStore: CardImageStore
    private lateinit var appLockManager: AppLockManager
    private lateinit var webDavManager: WebDavSyncManager
    private lateinit var nfcController: NfcSessionController
    private lateinit var backCallback: OnBackPressedCallback
    private val archive by lazy { VaultArchive(applicationContext, store, imageStore) }

    private var currentThemeMode: String = "auto"
    @Volatile private var hapticEnabled: Boolean = true
    @Volatile private var uiFirstFrameReady: Boolean = false
    @Volatile private var pendingImageTarget: String = "create"
    @Volatile private var isPickingExternal: Boolean = false
    private var archivePass: CharArray? = null

    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val nfcExecutor = Executors.newSingleThreadExecutor()

    private val notificationPermLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            nfcController.syncKeepAliveAsync()
        }

    private val imagePickerLauncher =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            isPickingExternal = false
            val target = pendingImageTarget
            if (uri == null) {
                dispatchEvent(
                    "onCardImagePicked",
                    JSONObject().put("target", target).put("cancelled", true).toString()
                )
                return@registerForActivityResult
            }
            bgExecutor.execute {
                val fileName = imageStore.importFromUri(uri)
                val payload = JSONObject().apply {
                    put("target", target)
                    put("ok", fileName != null)
                    put("fileName", fileName ?: "")
                    put("url", if (fileName != null) "/card-bg/$fileName" else "")
                }
                dispatchEvent("onCardImagePicked", payload.toString())
            }
        }

    private val qrPickerLauncher =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            isPickingExternal = false
            if (uri == null) {
                dispatchEvent("onQrImage", "{}")
                return@registerForActivityResult
            }
            bgExecutor.execute {
                val payload = try {
                    JSONObject().put("code", QrReader.read(contentResolver, uri))
                } catch (_: Exception) {
                    JSONObject().put("error", "未识别到卡片分享码，请选择清晰的二维码图片")
                }
                dispatchEvent("onQrImage", payload.toString())
            }
        }

    private val archiveExportLauncher =
        registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
            isPickingExternal = false
            handleArchiveUri(exporting = true, uri = uri)
        }

    private val archiveImportLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            handleArchiveUri(exporting = false, uri = uri)
        }

    companion object {
        private const val TAG = "MainActivity"
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ENTRY_URL = "https://$ASSET_HOST/assets/web/index.html"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        store = VaultStore(applicationContext)
        rootEngine = RootUidEngine(applicationContext, store)
        imageStore = CardImageStore(applicationContext)
        appLockManager = AppLockManager(applicationContext)
        webDavManager = WebDavSyncManager(applicationContext)
        hapticEnabled = store.isHapticEnabled()
        if (!store.isBackgroundEmulationEnabled() && store.getActiveHceCardId().isNotEmpty()) {
            store.clearActiveHce()
            HceKeepAliveService.stop(applicationContext)
        }

        val launchPrefs = getSharedPreferences("nfcvault_launch", Context.MODE_PRIVATE)
        val savedDark = launchPrefs.getBoolean("last_dark", isSystemDark())
        val savedBgHex = launchPrefs.getString("last_bg", null)
        val initialBg = try {
            if (!savedBgHex.isNullOrBlank()) Color.parseColor(savedBgHex)
            else if (savedDark) Color.parseColor("#111113") else Color.parseColor("#F1F2F6")
        } catch (_: Exception) {
            if (savedDark) Color.parseColor("#111113") else Color.parseColor("#F1F2F6")
        }
        applySystemBars(savedDark)
        window.decorView.setBackgroundColor(initialBg)

        nfcController = NfcSessionController(
            activity = this,
            store = store,
            bgExecutor = bgExecutor,
            nfcExecutor = nfcExecutor,
            dispatchEvent = ::dispatchEvent,
            hapticTick = ::hapticTick
        )

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(initialBg)
            isHapticFeedbackEnabled = hapticEnabled
        }
        webView = object : WebView(this) {
            override fun performHapticFeedback(feedbackConstant: Int): Boolean {
                if (!hapticEnabled) return false
                if (feedbackConstant == HapticFeedbackConstants.LONG_PRESS &&
                    hitTestResult.type != HitTestResult.EDIT_TEXT_TYPE
                ) {
                    return false
                }
                return super.performHapticFeedback(feedbackConstant)
            }

            override fun performHapticFeedback(feedbackConstant: Int, flags: Int): Boolean {
                if (!hapticEnabled) return false
                if (feedbackConstant == HapticFeedbackConstants.LONG_PRESS &&
                    hitTestResult.type != HitTestResult.EDIT_TEXT_TYPE
                ) {
                    return false
                }
                return super.performHapticFeedback(feedbackConstant, flags)
            }
        }.apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            isHapticFeedbackEnabled = hapticEnabled
            setBackgroundColor(initialBg)
            overScrollMode = View.OVER_SCROLL_NEVER
            alpha = 0f
            setOnLongClickListener { view ->
                val hit = (view as? WebView)?.hitTestResult
                hit?.type != WebView.HitTestResult.EDIT_TEXT_TYPE
            }
        }
        rootContainer.addView(webView)

        lockVeil = buildLockVeil(initialBg, savedDark)
        rootContainer.addView(lockVeil)
        setContentView(rootContainer)

        if (appLockManager.needsUnlockOnResume()) {
            setLockedUiState(true, "验证身份以继续访问卡包")
        }

        val contentView = findViewById<View>(android.R.id.content)
        contentView.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                return if (uiFirstFrameReady) {
                    contentView.viewTreeObserver.removeOnPreDrawListener(this)
                    true
                } else {
                    false
                }
            }
        })
        Handler(Looper.getMainLooper()).postDelayed({ revealWebViewIfNeeded() }, 800L)

        setupWindowInsets(rootContainer)
        configureWebView()

        backCallback = object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                dispatchEvent("onBackPressed", "{}")
            }
        }
        onBackPressedDispatcher.addCallback(this, backCallback)

        if (savedInstanceState == null) nfcController.receiveTagIntent(intent)
        webView.loadUrl(ENTRY_URL)
    }

    private fun buildLockVeil(bgColor: Int, dark: Boolean): FrameLayout {
        val fgColor = if (dark) Color.parseColor("#F4F5F7") else Color.parseColor("#18191C")
        val subColor = if (dark) Color.parseColor("#9DA3AE") else Color.parseColor("#636873")
        val veil = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgColor)
            visibility = View.GONE
            isClickable = true
            isFocusable = true
        }
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val pad = (32 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, pad)
        }
        val title = TextView(this).apply {
            text = "NFCVault X 已锁定"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            setTextColor(fgColor)
            gravity = Gravity.CENTER
        }
        lockMessageView = TextView(this).apply {
            text = "验证身份以继续访问卡包"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setTextColor(subColor)
            gravity = Gravity.CENTER
            val top = (10 * resources.displayMetrics.density).toInt()
            setPadding(0, top, 0, top * 2)
        }
        val retryBtn = Button(this).apply {
            text = "立即验证解锁"
            setOnClickListener { enforceAppLock() }
        }
        box.addView(title)
        box.addView(lockMessageView)
        box.addView(retryBtn)
        veil.addView(
            box,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER
            )
        )
        return veil
    }

    private fun setLockedUiState(locked: Boolean, message: String = "") {
        if (locked) {
            webView.visibility = View.INVISIBLE
            lockVeil.visibility = View.VISIBLE
            if (message.isNotBlank()) lockMessageView.text = message
        } else {
            lockVeil.visibility = View.GONE
            webView.visibility = View.VISIBLE
        }
    }

    private fun enforceAppLock() {
        if (!appLockManager.needsUnlockOnResume()) {
            setLockedUiState(false)
            return
        }
        setLockedUiState(true, "验证身份以继续访问卡包")
        appLockManager.authenticateIfNeeded(
            activity = this,
            onUnlocked = { setLockedUiState(false) },
            onDenied = { reason, _ -> setLockedUiState(true, reason) }
        )
    }

    override fun onResume() {
        super.onResume()
        isPickingExternal = false
        enforceAppLock()
        nfcController.onResume()
    }

    override fun onPause() {
        nfcController.onPause()
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        if (!isChangingConfigurations) {
            appLockManager.onAppBackgrounded()
            if (!isPickingExternal) {
                nfcController.onStopBackgroundCheck()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        nfcController.receiveTagIntent(intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (currentThemeMode == "auto") {
            applySystemBars(isSystemDark())
        }
        dispatchEvent("onSystemAppearanceChanged", "{}")
    }

    override fun onDestroy() {
        nfcController.onDestroy(isChangingConfigurations)
        nfcExecutor.shutdownNow()
        bgExecutor.shutdownNow()
        webView.removeJavascriptInterface("NFCVault")
        webView.destroy()
        super.onDestroy()
    }

    internal fun isSystemDark(): Boolean {
        return (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    }

    internal fun revealWebViewIfNeeded() {
        if (uiFirstFrameReady) return
        uiFirstFrameReady = true
        if (::webView.isInitialized) {
            webView.animate().alpha(1f).setDuration(140L).start()
        }
    }

    internal fun handleThemeChanged(mode: String, isDark: Boolean, bgHex: String) {
        currentThemeMode = mode
        getSharedPreferences("nfcvault_launch", Context.MODE_PRIVATE).edit()
            .putBoolean("last_dark", isDark)
            .apply {
                if (bgHex.startsWith("#")) putString("last_bg", bgHex)
            }
            .apply()
        runOnUiThread {
            applySystemBars(isDark)
            if (bgHex.startsWith("#")) {
                try {
                    val c = Color.parseColor(bgHex)
                    window.decorView.setBackgroundColor(c)
                    if (::webView.isInitialized) webView.setBackgroundColor(c)
                    if (::lockVeil.isInitialized) lockVeil.setBackgroundColor(c)
                } catch (_: Exception) {
                }
            }
        }
    }

    internal fun setBackIntercept(enabled: Boolean) {
        runOnUiThread {
            if (::backCallback.isInitialized) {
                backCallback.isEnabled = enabled
            }
        }
    }

    internal fun isHapticEnabledInternal(): Boolean = hapticEnabled

    internal fun setHapticEnabledInternal(enabled: Boolean) {
        hapticEnabled = enabled
        runOnUiThread {
            if (::rootContainer.isInitialized) {
                rootContainer.isHapticFeedbackEnabled = enabled
            }
            if (::webView.isInitialized) {
                webView.isHapticFeedbackEnabled = enabled
            }
        }
    }

    internal fun hapticTickAsync(heavy: Boolean = false) {
        if (!hapticEnabled) return
        nfcExecutor.execute { hapticTick(heavy) }
    }

    internal fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                runOnUiThread {
                    try {
                        notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    } catch (e: Exception) {
                        Log.w(TAG, "POST_NOTIFICATIONS launch failed", e)
                    }
                }
            }
        }
    }

    internal fun launchCardImagePicker(target: String) {
        pendingImageTarget = if (target == "edit") "edit" else "create"
        isPickingExternal = true
        runOnUiThread {
            try {
                imagePickerLauncher.launch("image/*")
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent(
                    "onCardImagePicked",
                    JSONObject().put("target", pendingImageTarget).put("ok", false).toString()
                )
            }
        }
    }

    internal fun launchQrImagePicker() {
        isPickingExternal = true
        runOnUiThread {
            try {
                qrPickerLauncher.launch("image/*")
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent(
                    "onQrImage",
                    JSONObject().put("error", "无法打开相册，请粘贴分享码").toString()
                )
            }
        }
    }

    internal fun launchArchivePicker(export: Boolean, password: String) {
        runOnUiThread {
            if (archivePass != null) return@runOnUiThread
            archivePass = password.toCharArray()
            isPickingExternal = true
            try {
                if (export) {
                    archiveExportLauncher.launch("NFCVault-${System.currentTimeMillis()}.nfcv")
                } else {
                    archiveImportLauncher.launch(arrayOf("*/*"))
                }
            } catch (_: Exception) {
                isPickingExternal = false
                archivePass?.fill(' ')
                archivePass = null
                dispatchEvent("onArchive", JSONObject().put("error", "无法打开系统文件选择器").toString())
            }
        }
    }

    internal fun finishArchiveMerge(commit: Boolean) {
        if (!commit) {
            bgExecutor.execute { archive.discard() }
            return
        }
        runArchiveWork { JSONObject().put("merged", archive.merge()) }
    }

    private fun handleArchiveUri(exporting: Boolean, uri: Uri?) {
        val password = archivePass ?: return
        archivePass = null
        if (uri == null || uri.scheme != "content") {
            password.fill(' ')
            dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())
            return
        }
        runArchiveWork {
            try {
                if (exporting) JSONObject().put("exported", archive.export(uri, password))
                else archive.preview(uri, password)
            } finally {
                password.fill(' ')
            }
        }
    }

    private fun runArchiveWork(block: () -> JSONObject) {
        bgExecutor.execute {
            val data = try {
                block()
            } catch (e: Exception) {
                JSONObject().put(
                    "error",
                    when {
                        e is javax.crypto.BadPaddingException -> "密码错误或文件受损"
                        e.message == "备份超过 16 MiB 上限" -> e.message
                        !e.message.isNullOrBlank() -> e.message
                        else -> "操作未完成，请检查文件、密码、空间或卡包变动"
                    }
                )
            } catch (_: StackOverflowError) {
                JSONObject().put("error", "文件格式无效")
            }
            dispatchEvent("onArchive", data.toString())
        }
    }

    internal fun dispatchEvent(handlerName: String, jsonPayload: String) {
        if (!::webView.isInitialized) return
        val quoted = JSONObject.quote(jsonPayload)
        val js =
            "window.__vaultEvents && window.__vaultEvents.$handlerName && window.__vaultEvents.$handlerName(JSON.parse($quoted));"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    internal fun hapticTick(heavy: Boolean = false) {
        if (!hapticEnabled) return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager
                val effectId = if (heavy) VibrationEffect.EFFECT_HEAVY_CLICK else VibrationEffect.EFFECT_CLICK
                vm.defaultVibrator.vibrate(VibrationEffect.createPredefined(effectId))
            } else {
                @Suppress("DEPRECATION")
                val v = getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
                v.vibrate(VibrationEffect.createOneShot(if (heavy) 36 else 22, VibrationEffect.DEFAULT_AMPLITUDE))
            }
        } catch (e: Exception) {
            Log.w(TAG, "hapticTick failed", e)
        }
    }

    private fun applySystemBars(dark: Boolean) {
        val style = if (dark) {
            SystemBarStyle.dark(Color.TRANSPARENT)
        } else {
            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        }
        enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
        if (::webView.isInitialized) {
            webView.setBackgroundColor(if (dark) Color.parseColor("#111113") else Color.parseColor("#F1F2F6"))
        }
    }

    private fun setupWindowInsets(root: FrameLayout) {
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val density = resources.displayMetrics.density
            val topDp = bars.top / density
            val rightDp = bars.right / density
            val bottomDp = bars.bottom / density
            val leftDp = bars.left / density
            val js = "window.__vaultApplyInsets && window.__vaultApplyInsets($topDp, $rightDp, $bottomDp, $leftDp);"
            webView.post { webView.evaluateJavascript(js, null) }
            insets
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/assets/", StrictMimeAssetsHandler(applicationContext))
            .addPathHandler("/card-bg/", CardBgPathHandler(imageStore))
            .build()

        webView.settings.apply {
            textZoom = 100
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        val bridge = VaultWebBridge(
            activity = this,
            store = store,
            rootEngine = rootEngine,
            imageStore = imageStore,
            nfcController = nfcController,
            appLockManager = appLockManager,
            webDavManager = webDavManager,
            archive = archive,
            bgExecutor = bgExecutor,
            nfcExecutor = nfcExecutor
        )
        webView.addJavascriptInterface(bridge, "NFCVault")
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean = request.url.host != ASSET_HOST

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                nfcController.onPageReady()
            }
        }
    }

    private class StrictMimeAssetsHandler(private val context: Context) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val clean = path.trimStart('/')
            if (clean.contains("..")) return null
            return try {
                val stream = context.assets.open(clean)
                val mime = when {
                    clean.endsWith(".mjs", true) || clean.endsWith(".js", true) -> "text/javascript"
                    clean.endsWith(".html", true) -> "text/html"
                    clean.endsWith(".css", true) -> "text/css"
                    clean.endsWith(".json", true) -> "application/json"
                    else -> "application/octet-stream"
                }
                WebResourceResponse(mime, "UTF-8", stream)
            } catch (_: IOException) {
                null
            }
        }
    }

    private class CardBgPathHandler(private val imageStore: CardImageStore) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val clean = path.trimStart('/')
            val file = imageStore.resolveSafeFile(clean) ?: return null
            return try {
                WebResourceResponse("image/jpeg", null, FileInputStream(file))
            } catch (_: IOException) {
                null
            }
        }
    }
}
