package com.nfcvault.app

import java.util.concurrent.TimeUnit
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import androidx.appcompat.app.AlertDialog
import android.view.autofill.AutofillValue
import android.view.autofill.AutofillManager
import android.view.ViewStructure
import android.util.SparseArray
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ExecutorService
import android.annotation.SuppressLint
import android.app.UiModeManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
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
import android.view.WindowManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONArray
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var lockVeil: FrameLayout
    private lateinit var launchVeil: View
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
    private val hapticLock = Any()
    private var lastHapticAtMs: Long = 0L
    private var lastHapticHeavy: Boolean = false
    @Volatile private var uiFirstFrameReady: Boolean = false
    @Volatile private var pageFinished: Boolean = false
    @Volatile private var webViewEntryLoaded: Boolean = false
    @Volatile private var pendingLockedShortcutIntent: Intent? = null
    private var pendingAutoConfirmDialog: AlertDialog? = null
    @Volatile private var pendingLockedTagIntent: Intent? = null
    private var currentSurfaceBg: Int = Color.parseColor("#111113")
    private val mainHandler = Handler(Looper.getMainLooper())
    private val launchVeilFallbackRunnable = Runnable { revealWebViewIfNeeded(forceImmediate = true) }
    private val compositorNudgeRunnable = Runnable {
        if (isFinishing || isDestroyed || !::webView.isInitialized) return@Runnable
        if (::lockVeil.isInitialized && lockVeil.visibility == View.VISIBLE) return@Runnable
        webView.onResume()
        webView.resumeTimers()
        webView.requestLayout()
        webView.invalidate()
        webView.postInvalidateOnAnimation()
        if (::rootContainer.isInitialized) rootContainer.invalidate()
    }
    private val lockTimeoutSurfaceRefreshRunnable = Runnable {
        WalletWidgetProvider.requestUpdate(applicationContext)
        NfcQuickTileService.requestTileRefresh(applicationContext)
        HceKeepAliveService.refreshIfRunning(applicationContext)
    }
    private val bgRootRestoreRunning = AtomicBoolean(false)
    @Volatile private var pendingShortcutPayload: String? = null

    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val nfcExecutor = Executors.newSingleThreadExecutor()
    private val hapticExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "nfcvault-haptic").apply { isDaemon = true }
    }
    private val autoExecutor = Executors.newSingleThreadExecutor()
    private val webDavExecutor = Executors.newSingleThreadExecutor()
    private val coverExecutor = Executors.newFixedThreadPool(2)

    internal fun executeSafe(executor: ExecutorService, label: String, task: () -> Unit): Boolean {
        if (executor.isShutdown) return false
        return try {
            executor.execute(task)
            true
        } catch (e: RejectedExecutionException) {
            Log.w(TAG, "Executor rejected task [$label]", e)
            false
        }
    }

    private val pickers = MainActivityPickers(
        activity = this,
        storeProvider = { store },
        imageStoreProvider = { imageStore },
        archiveProvider = { archive },
        nfcControllerProvider = { nfcController },
        appLockProvider = { appLockManager },
        bgExecutor = bgExecutor,
        executeSafe = ::executeSafe,
        dispatchEvent = ::dispatchEvent,
    )

    companion object {
        private const val TAG = "MainActivity"
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ENTRY_URL = "https://$ASSET_HOST/assets/web/index.html"
        const val ACTION_CARD_SHORTCUT = "com.nfcvault.app.ACTION_CARD_SHORTCUT"

        internal fun computeShortcutCardDigest(card: JSONObject): String {
            val canonical = JSONArray(
                listOf(
                    card.optString("id", "").trim(),
                    card.optString("kind", "").trim(),
                    card.optString("name", "").trim(),
                    card.optString("ndefBase64", "").trim(),
                    card.optString("payloadText", "").trim(),
                    card.optString("summary", "").trim(),
                    card.optString("wifiPass", ""),
                    card.optString("uid", "").trim(),
                )
            ).toString()
            val digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(canonical.toByteArray(Charsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        }

        internal fun verifyShortcutCardSnapshot(
            cardsJson: String,
            cardId: String,
            expectedDigest: String,
        ): String? {
            if (expectedDigest.isBlank()) return "确认快照无效，请重新触发确认"
            val arr = try {
                JSONArray(cardsJson)
            } catch (_: Exception) {
                return "卡库读取异常，已中止执行"
            }
            for (i in 0 until arr.length()) {
                val c = arr.optJSONObject(i) ?: continue
                if (c.optString("id") == cardId) {
                    val liveDigest = computeShortcutCardDigest(c)
                    if (liveDigest != expectedDigest) {
                        return "卡片内容在确认期间已变更，已中止执行，请重新确认"
                    }
                    return null
                }
            }
            return "该卡片已被删除，已中止执行"
        }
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
        if (!store.isBackgroundEmulationEnabled()) {
            if (!store.isTileKeepAliveActive() && store.getActiveHceCardId().isNotEmpty()) {
                store.clearActiveHce()
                HceKeepAliveService.stop(applicationContext)
            }
            if (store.getActiveRootCardId().isNotEmpty() || store.getActiveRootUid().isNotEmpty()) {
                restoreRootUidDetached("coldStart", notifyUi = false)
            }
        }

        val launchPrefs = getSharedPreferences("nfcvault_launch", Context.MODE_PRIVATE)
        val savedDark = launchPrefs.getBoolean("last_dark", isSystemDark())
        val savedBgHex = launchPrefs.getString("last_bg", null)
        val initialBg = try {
            if (!savedBgHex.isNullOrBlank()) Color.parseColor(savedBgHex)
            else if (savedDark) Color.parseColor("#111113") else Color.parseColor("#F6F5F7")
        } catch (_: Exception) {
            if (savedDark) Color.parseColor("#111113") else Color.parseColor("#F6F5F7")
        }
        applySystemBars(savedDark)
        window.decorView.setBackgroundColor(initialBg)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            window.decorView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        }

        nfcController = NfcSessionController(
            activity = this,
            store = store,
            bgExecutor = bgExecutor,
            nfcExecutor = nfcExecutor,
            dispatchEvent = ::dispatchEvent,
            hapticTick = ::hapticTickAsync
        )

        currentSurfaceBg = initialBg
        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(initialBg)
            isHapticFeedbackEnabled = hapticEnabled
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            }
        }
        webView = buildWebViewInstance(initialBg)
        rootContainer.addView(webView, 0)

        launchVeil = View(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(initialBg)
            isClickable = false
            isFocusable = false
        }
        rootContainer.addView(launchVeil)

        lockVeil = buildLockVeil(initialBg, savedDark)
        rootContainer.addView(lockVeil)
        setContentView(rootContainer)

        applyAppLockWindowSecurity(appLockManager.isEnabled())

        setupWindowInsets(rootContainer)
        configureWebView()

        backCallback = object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                dispatchEvent("onBackPressed", "{}")
            }
        }
        onBackPressedDispatcher.addCallback(this, backCallback)

        val lockedAtStart = appLockManager.needsUnlockOnResume()
        if (lockedAtStart) {
            setLockedUiState(true, "验证身份以继续访问卡包")
            if (savedInstanceState == null) {
                handleShortcutIntent(intent)
                if (intent != null) pendingLockedTagIntent = Intent(intent)
            }
        } else {
            if (savedInstanceState == null) {
                handleShortcutIntent(intent)
                nfcController.receiveTagIntent(intent)
            }
            ensureWebViewEntryLoaded()
        }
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

    internal fun applyAppLockWindowSecurity(enabled: Boolean) {
        runOnUiThread {
            if (enabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        }
    }

    private fun ensureWebViewEntryLoaded() {
        if (webViewEntryLoaded || !::webView.isInitialized) return
        webViewEntryLoaded = true
        scheduleLaunchVeilFallback(260L)
        webView.loadUrl(ENTRY_URL)
    }

    private fun replayPendingLockedIntents() {
        val shortcutIntent = pendingLockedShortcutIntent
        pendingLockedShortcutIntent = null
        if (shortcutIntent != null) {
            handleShortcutIntent(shortcutIntent)
        }
        val tagIntent = pendingLockedTagIntent
        pendingLockedTagIntent = null
        if (tagIntent != null && ::nfcController.isInitialized) {
            nfcController.receiveTagIntent(tagIntent)
        }
    }

    private fun setLockedUiState(locked: Boolean, message: String = "") {
        if (locked) {
            try { pendingAutoConfirmDialog?.dismiss() } catch (_: Exception) { /* dialog cleanup on lock */ }
            pendingAutoConfirmDialog = null
            webView.visibility = View.INVISIBLE
            lockVeil.visibility = View.VISIBLE
            if (message.isNotBlank()) lockMessageView.text = message
            if (::store.isInitialized && store.isStopHceOnLockEnabled() && store.getActiveHceCardId().isNotEmpty()) {
                store.clearActiveHce()
                HceKeepAliveService.stop(applicationContext)
                HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
            }
        } else {
            lockVeil.visibility = View.GONE
            webView.visibility = View.VISIBLE
            ensureWebViewEntryLoaded()
            nudgeWebViewCompositor()
            replayPendingLockedIntents()
        }
        WalletWidgetProvider.requestUpdate(applicationContext)
        NfcQuickTileService.requestTileRefresh(applicationContext)
        HceKeepAliveService.refreshIfRunning(applicationContext)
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

    private fun buildWebViewInstance(bgColor: Int): WebView {
        return object : WebView(this) {
            override fun onProvideAutofillVirtualStructure(structure: ViewStructure, flags: Int) {
                // Suppress Android Autofill virtual nodes so unrelated accounts/nicknames never pop over NFC forms
            }

            override fun onProvideAutofillStructure(structure: ViewStructure, flags: Int) {
                // Suppress Android Autofill structure inside WebView
            }

            override fun autofill(values: SparseArray<AutofillValue>) {
                // Ignore external Android Autofill injections
            }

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
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
                setAutofillHints(null)
            }
            setBackgroundColor(bgColor)
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            alpha = 1f
            setOnLongClickListener { view ->
                val hit = (view as? WebView)?.hitTestResult
                hit?.type != WebView.HitTestResult.EDIT_TEXT_TYPE
            }
        }
    }

    private fun scheduleLaunchVeilFallback(delayMs: Long) {
        mainHandler.removeCallbacks(launchVeilFallbackRunnable)
        mainHandler.removeCallbacks(compositorNudgeRunnable)
        mainHandler.postDelayed(launchVeilFallbackRunnable, delayMs)
    }

    private fun recoverWebViewAfterRendererCrash() {
        if (isFinishing || isDestroyed) return
        Log.w(TAG, "WebView renderer process gone; rebuilding WebView cleanly")
        val oldView = if (::webView.isInitialized) webView else null
        try {
            oldView?.removeJavascriptInterface("NFCVault")
            if (oldView != null && ::rootContainer.isInitialized) {
                rootContainer.removeView(oldView)
            }
            oldView?.destroy()
        } catch (e: Exception) {
            Log.w(TAG, "Old WebView teardown failed during renderer recovery", e)
        }
        pageFinished = false
        webViewEntryLoaded = false
        uiFirstFrameReady = false
        visualRevealRequested = false
        webView = buildWebViewInstance(currentSurfaceBg)
        if (::rootContainer.isInitialized) {
            rootContainer.addView(webView, 0)
        }
        configureWebView()
        dismissLaunchVeil()
        webView.onResume()
        webView.resumeTimers()
        enforceAppLock()
    }

    private fun nudgeWebViewCompositor() {
        if (isFinishing || isDestroyed || !::webView.isInitialized) return
        if (::lockVeil.isInitialized && lockVeil.visibility == View.VISIBLE) return
        webView.onResume()
        webView.resumeTimers()
        if (uiFirstFrameReady || pageFinished) {
            dismissLaunchVeil()
            webView.visibility = View.VISIBLE
            webView.alpha = 1f
        }
        webView.post {
            if (isFinishing || isDestroyed || !::webView.isInitialized) return@post
            webView.requestLayout()
            webView.invalidate()
            webView.postInvalidateOnAnimation()
            if (::rootContainer.isInitialized) rootContainer.invalidate()
        }
        mainHandler.removeCallbacks(compositorNudgeRunnable)
        mainHandler.postDelayed(compositorNudgeRunnable, 70L)
        if (pageFinished) {
            dispatchEvent("onHostResumed", "{}")
        }
    }

    override fun onStart() {
        super.onStart()
        if (::webView.isInitialized) {
            webView.onResume()
            webView.resumeTimers()
        }
    }

    override fun onResume() {
        super.onResume()
        pickers.isPickingExternal = false
        mainHandler.removeCallbacks(lockTimeoutSurfaceRefreshRunnable)
        WalletWidgetProvider.cancelLockTimeoutRefresh(applicationContext)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try { getSystemService(AutofillManager::class.java)?.cancel() } catch (e: Exception) { Log.w(TAG, "AutofillManager.cancel failed", e) }
        }
        if (uiFirstFrameReady || pageFinished) {
            commitWebViewVisible()
        } else if (webViewEntryLoaded) {
            scheduleLaunchVeilFallback(240L)
        }
        enforceAppLock()
        nudgeWebViewCompositor()
        nfcController.onResume()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            if (uiFirstFrameReady || pageFinished) {
                commitWebViewVisible()
            } else if (webViewEntryLoaded) {
                scheduleLaunchVeilFallback(240L)
            }
            nudgeWebViewCompositor()
            if (::nfcController.isInitialized) {
                nfcController.syncExternalStateOnFocus()
            }
        }
    }

    override fun onPause() {
        nfcController.onPause()
        super.onPause()
    }

    private fun restoreRootUidDetached(reason: String, notifyUi: Boolean = true) {
        if (!bgRootRestoreRunning.compareAndSet(false, true)) return
        if (notifyUi) {
            dispatchEvent("onBackgroundStopped", """{"includeRoot":true}""")
        }
        val engine = rootEngine
        Thread({
            try {
                val res = engine.restoreDefaultUid()
                Log.i(TAG, "Background root restore [$reason] ok=${res.optBoolean("ok")}")
                if (!isFinishing && !isDestroyed && ::nfcController.isInitialized) {
                    nfcController.pushHardwareStatus()
                }
            } catch (e: Exception) {
                Log.w(TAG, "Background root restore [$reason] failed", e)
            } finally {
                bgRootRestoreRunning.set(false)
            }
        }, "nfcvault-root-bg-restore").start()
    }

    override fun onStop() {
        super.onStop()
        mainHandler.removeCallbacks(compositorNudgeRunnable)
        if (!isChangingConfigurations) {
            // Pair webView.onPause() on background stop so Chromium cleanly re-acquires GPU surface on next onResume()
            if (::webView.isInitialized) {
                webView.onPause()
            }
            appLockManager.onAppBackgrounded()
            if (appLockManager.isEnabled()) {
                mainHandler.removeCallbacks(lockTimeoutSurfaceRefreshRunnable)
                mainHandler.postDelayed(lockTimeoutSurfaceRefreshRunnable, AppLockManager.LOCK_TIMEOUT_MS + 500L)
                WalletWidgetProvider.scheduleLockTimeoutRefresh(applicationContext, AppLockManager.LOCK_TIMEOUT_MS + 1_000L)
            }
            if (!pickers.isPickingExternal) {
                nfcController.onStopBackgroundCheck()
                if (!store.isBackgroundEmulationEnabled() &&
                    (store.getActiveRootCardId().isNotEmpty() || store.getActiveRootUid().isNotEmpty())
                ) {
                    restoreRootUidDetached("onStop", notifyUi = true)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleShortcutIntent(intent)
        if (appLockManager.needsUnlockOnResume()) {
            pendingLockedTagIntent = Intent(intent)
        } else {
            nfcController.receiveTagIntent(intent)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (currentThemeMode == "auto") {
            applySystemBars(isSystemDark())
        }
        dispatchEvent("onSystemAppearanceChanged", "{}")
    }

    override fun onDestroy() {
        try { pendingAutoConfirmDialog?.dismiss() } catch (_: Exception) { /* dialog cleanup on destroy */ }
        pendingAutoConfirmDialog = null
        pickers.clearPendingBuffers()
        appLockManager.onHostDestroyed(this)
        mainHandler.removeCallbacks(launchVeilFallbackRunnable)
        mainHandler.removeCallbacks(lockTimeoutSurfaceRefreshRunnable)
        mainHandler.removeCallbacksAndMessages(null)
        nfcController.onDestroy(isChangingConfigurations)
        nfcExecutor.shutdown()
        try {
            if (!nfcExecutor.awaitTermination(300L, TimeUnit.MILLISECONDS)) {
                nfcExecutor.shutdownNow()
            }
        } catch (_: InterruptedException) {
            nfcExecutor.shutdownNow()
            Thread.currentThread().interrupt()
        }
        bgExecutor.shutdownNow()
        hapticExecutor.shutdownNow()
        autoExecutor.shutdownNow()
        webDavExecutor.shutdownNow()
        coverExecutor.shutdownNow()
        webView.removeJavascriptInterface("NFCVault")
        webView.destroy()
        super.onDestroy()
    }

    internal fun isSystemDark(): Boolean {
        return (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    }

    private var visualRevealRequested = false

    private fun dismissLaunchVeil() {
        mainHandler.removeCallbacks(launchVeilFallbackRunnable)
        if (::launchVeil.isInitialized && launchVeil.visibility != View.GONE) {
            launchVeil.visibility = View.GONE
            (launchVeil.parent as? android.view.ViewGroup)?.removeView(launchVeil)
        }
        if (::webView.isInitialized) {
            webView.alpha = 1f
            webView.invalidate()
        }
        if (::rootContainer.isInitialized) {
            rootContainer.invalidate()
        }
    }

    private fun commitWebViewVisible() {
        uiFirstFrameReady = true
        runOnUiThread { dismissLaunchVeil() }
    }

    internal fun revealWebViewIfNeeded(forceImmediate: Boolean = false) {
        if (uiFirstFrameReady) return
        if (forceImmediate || !::webView.isInitialized) {
            commitWebViewVisible()
            return
        }
        if (visualRevealRequested) return
        visualRevealRequested = true
        try {
            webView.postVisualStateCallback(1L, object : WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) {
                    commitWebViewVisible()
                }
            })
        } catch (_: Exception) {
            commitWebViewVisible()
        }
    }

    private fun syncAppNightMode(mode: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val target = when (mode) {
            "light" -> UiModeManager.MODE_NIGHT_NO
            "dark" -> UiModeManager.MODE_NIGHT_YES
            else -> UiModeManager.MODE_NIGHT_AUTO
        }
        val launchPrefs = getSharedPreferences("nfcvault_launch", Context.MODE_PRIVATE)
        if (launchPrefs.getInt("last_app_night_mode", Int.MIN_VALUE) == target) return
        try {
            val uiModeManager = getSystemService(UiModeManager::class.java) ?: return
            uiModeManager.setApplicationNightMode(target)
            launchPrefs.edit().putInt("last_app_night_mode", target).apply()
        } catch (e: Exception) {
            Log.w(TAG, "setApplicationNightMode($mode) failed", e)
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
            syncAppNightMode(mode)
            val hasExplicitBg = bgHex.startsWith("#")
            applySystemBars(isDark, keepWebBg = hasExplicitBg)
            if (hasExplicitBg) {
                try {
                    val c = Color.parseColor(bgHex)
                    currentSurfaceBg = c
                    window.decorView.setBackgroundColor(c)
                    if (::rootContainer.isInitialized) rootContainer.setBackgroundColor(c)
                    if (::webView.isInitialized) webView.setBackgroundColor(c)
                    if (::lockVeil.isInitialized) lockVeil.setBackgroundColor(c)
                    if (::launchVeil.isInitialized) launchVeil.setBackgroundColor(c)
                } catch (e: Exception) {
                    Log.w(TAG, "Invalid theme bgHex: $bgHex", e)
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
        executeSafe(hapticExecutor, "haptic") { hapticTick(heavy) }
    }

    internal fun requestNotificationPermissionIfNeeded() = pickers.requestNotificationPermissionIfNeeded()
    internal fun launchCardImagePicker(target: String) = pickers.launchCardImagePicker(target)
    internal fun launchM1DictImport() = pickers.launchM1DictImport()
    internal fun launchM1DictExport() = pickers.launchM1DictExport()
    internal fun launchQrImagePicker() = pickers.launchQrImagePicker()
    internal fun launchQrScanner() = pickers.launchQrScanner()
    internal fun launchArchivePicker(export: Boolean, password: String) = pickers.launchArchivePicker(export, password)

    internal fun pinCardShortcut(cardId: String, cardName: String, mode: String): Boolean {
        if (cardId.isBlank()) return false
        if (!ShortcutManagerCompat.isRequestPinShortcutSupported(this)) return false
        val cleanMode = if (mode == "hce") "hce" else "trigger"
        val label = if (cleanMode == "hce") "模拟 · $cardName" else cardName.ifBlank { "NFC 贴纸" }
        val intent = Intent(this, ShortcutTriggerActivity::class.java).apply {
            action = ACTION_CARD_SHORTCUT
            putExtra(ShortcutTriggerActivity.EXTRA_CARD_ID, cardId)
            putExtra(ShortcutTriggerActivity.EXTRA_MODE, cleanMode)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val info = ShortcutInfoCompat.Builder(this, "nfcvault_${cleanMode}_$cardId")
            .setShortLabel(label.take(24))
            .setLongLabel(label.take(40))
            .setIcon(IconCompat.createWithResource(this, R.mipmap.ic_launcher))
            .setIntent(intent)
            .build()
        return try {
            ShortcutManagerCompat.requestPinShortcut(this, info, null)
        } catch (e: Exception) {
            Log.w(TAG, "requestPinShortcut failed", e)
            false
        }
    }

    private fun promptExternalAutomationConfirm(autoCardId: String, dispatchShortcutMode: String = "") {
        val preview = AutomationEngine.describeCardForConfirmation(store, autoCardId)
        if (preview == null) {
            dispatchEvent(
                "onAutomationResult",
                JSONObject().put("ok", false).put("message", "未找到对应的组合任务卡片").toString()
            )
            return
        }
        if (preview.error.isNotEmpty()) {
            dispatchEvent(
                "onAutomationResult",
                JSONObject().put("ok", false).put("message", "已拦截不安全的组合任务：${preview.error}").toString()
            )
            return
        }
        runOnUiThread {
            if (isFinishing || isDestroyed || appLockManager.needsUnlockOnResume()) return@runOnUiThread
            try { pendingAutoConfirmDialog?.dismiss() } catch (_: Exception) { /* replace prior confirm dialog */ }
            pendingAutoConfirmDialog = null

            val summaryBody = buildString {
                append("外部请求执行「").append(preview.title).append("」（共 ")
                append(preview.stepCount).append(" 步）：\n\n")
                append(preview.summaryLines.joinToString("\n"))
                append("\n\n如非本人主动触发，请点取消。")
            }
            val decided = AtomicBoolean(false)
            val notifyCancelled = {
                if (decided.compareAndSet(false, true)) {
                    dispatchEvent(
                        "onAutomationResult",
                        JSONObject()
                            .put("ok", false)
                            .put("cancelled", true)
                            .put("message", "已取消外部自动化请求")
                            .toString()
                    )
                }
            }
            val dialog = MaterialAlertDialogBuilder(this)
                .setTitle("确认执行外部自动化任务？")
                .setMessage(summaryBody)
                .setCancelable(true)
                .setNegativeButton("取消") { d, _ ->
                    d.dismiss()
                    notifyCancelled()
                }
                .setPositiveButton("确认执行") { d, _ ->
                    d.dismiss()
                    if (!decided.compareAndSet(false, true)) return@setPositiveButton
                    if (appLockManager.needsUnlockOnResume()) {
                        dispatchEvent(
                            "onAutomationResult",
                            JSONObject().put("ok", false).put("message", "应用已锁定，已拒绝执行").toString()
                        )
                        return@setPositiveButton
                    }
                    val (triggered, verifyErr) = AutomationEngine.executeVerifiedPreview(this, store, preview, autoExecutor) { res ->
                        val ok = res.optBoolean("ok")
                        if (ok) hapticTickAsync(false)
                        dispatchEvent("onAutomationResult", res.toString())
                        if (dispatchShortcutMode.isNotEmpty() && ok) {
                            pendingShortcutPayload = JSONObject()
                                .put("cardId", autoCardId)
                                .put("mode", dispatchShortcutMode)
                                .put("ok", true)
                                .put("silent", true)
                                .toString()
                            deliverPendingShortcut()
                        }
                    }
                    if (!triggered) {
                        dispatchEvent(
                            "onAutomationResult",
                            JSONObject().put("ok", false).put("message", verifyErr.ifBlank { "未找到对应的组合任务卡片" }).toString()
                        )
                    }
                }
                .setOnCancelListener {
                    notifyCancelled()
                }
                .setOnDismissListener {
                    if (pendingAutoConfirmDialog === it) {
                        pendingAutoConfirmDialog = null
                    }
                }
                .create()
            pendingAutoConfirmDialog = dialog
            dialog.show()
        }
    }

    private fun promptExternalShortcutConfirm(cardId: String, mode: String) {
        val cleanMode = if (mode == "hce") "hce" else "trigger"
        val arr = try { JSONArray(store.getCardsJson()) } catch (_: Exception) { null }
        var target: JSONObject? = null
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val c = arr.optJSONObject(i) ?: continue
                if (c.optString("id") == cardId) {
                    target = c
                    break
                }
            }
        }
        if (target == null) {
            dispatchEvent(
                "onAutomationResult",
                JSONObject().put("ok", false).put("message", "未找到对应的卡片").toString()
            )
            return
        }
        val kind = target.optString("kind", "")
        if (cleanMode == "trigger" && kind == "auto") {
            promptExternalAutomationConfirm(cardId, dispatchShortcutMode = cleanMode)
            return
        }
        val cardName = target.optString("name", "").trim().ifEmpty { "NFC 贴纸" }
        val summary = target.optString("summary", "").trim()
        val payloadText = target.optString("payloadText", "").trim()
        val uid = target.optString("uid", "").trim()
        val actionDesc = if (cleanMode == "hce") "开启 HCE 卡片模拟" else "在本机触发卡片动作"
        val detailLines = buildList {
            add("卡片名称：$cardName")
            add("请求操作：$actionDesc")
            if (kind.isNotEmpty()) add("卡片类型：$kind")
            if (payloadText.isNotEmpty()) add("内容载荷：$payloadText")
            else if (summary.isNotEmpty()) add("摘要：$summary")
            if (uid.isNotEmpty()) add("UID：$uid")
        }
        val capturedTarget = target
        val expectedDigest = computeShortcutCardDigest(capturedTarget)
        runOnUiThread {
            if (isFinishing || isDestroyed || appLockManager.needsUnlockOnResume()) return@runOnUiThread
            try { pendingAutoConfirmDialog?.dismiss() } catch (_: Exception) { /* replace prior confirm dialog */ }
            pendingAutoConfirmDialog = null

            val decided = AtomicBoolean(false)
            val dialog = MaterialAlertDialogBuilder(this)
                .setTitle("确认执行外部卡片请求？")
                .setMessage(detailLines.joinToString("\n") + "\n\n如非本人主动触发，请点取消。")
                .setCancelable(true)
                .setNegativeButton("取消") { d, _ ->
                    decided.set(true)
                    d.dismiss()
                }
                .setPositiveButton("确认执行") { d, _ ->
                    d.dismiss()
                    if (!decided.compareAndSet(false, true)) return@setPositiveButton
                    if (appLockManager.needsUnlockOnResume()) {
                        dispatchEvent(
                            "onAutomationResult",
                            JSONObject().put("ok", false).put("message", "应用已锁定，已拒绝执行").toString()
                        )
                        return@setPositiveButton
                    }
                    val snapshotErr = verifyShortcutCardSnapshot(store.getCardsJson(), cardId, expectedDigest)
                    if (snapshotErr != null) {
                        dispatchEvent(
                            "onAutomationResult",
                            JSONObject().put("ok", false).put("message", snapshotErr).toString()
                        )
                        return@setPositiveButton
                    }
                    if (cleanMode == "trigger") {
                        val res = LocalTriggerEngine.trigger(
                            this,
                            capturedTarget.optString("ndefBase64", ""),
                            kind,
                            capturedTarget.optString("payloadText", capturedTarget.optString("summary", "")),
                            capturedTarget.optString("wifiPass", ""),
                            capturedTarget.optString("uid", "")
                        )
                        val ok = res.optBoolean("ok")
                        if (ok) hapticTickAsync(false)
                        pendingShortcutPayload = JSONObject()
                            .put("cardId", cardId)
                            .put("mode", cleanMode)
                            .put("ok", ok)
                            .put("message", res.optString("message", if (ok) "" else "触发失败"))
                            .toString()
                    } else {
                        pendingShortcutPayload = JSONObject()
                            .put("cardId", cardId)
                            .put("mode", cleanMode)
                            .put("ok", true)
                            .toString()
                    }
                    deliverPendingShortcut()
                }
                .setOnCancelListener {
                    decided.set(true)
                }
                .setOnDismissListener {
                    if (pendingAutoConfirmDialog === it) {
                        pendingAutoConfirmDialog = null
                    }
                }
                .create()
            pendingAutoConfirmDialog = dialog
            dialog.show()
        }
    }

    private fun handleShortcutIntent(intent: Intent?) {
        val route = IntentRouteHelper.parseExternalRoute(intent, ACTION_CARD_SHORTCUT)
        if (route is IntentRouteHelper.ExternalRoute.None) return
        if (appLockManager.needsUnlockOnResume()) {
            pendingLockedShortcutIntent = Intent(intent)
            return
        }
        when (route) {
            is IntentRouteHelper.ExternalRoute.AutoDeepLink -> promptExternalAutomationConfirm(route.cardId)
            is IntentRouteHelper.ExternalRoute.LegacyCardShortcut -> {
                // Exported MainActivity NEVER executes ACTION_CARD_SHORTCUT without explicit user confirmation;
                // newly pinned shortcuts use the non-exported ShortcutTriggerActivity trampoline.
                promptExternalShortcutConfirm(route.cardId, route.mode)
            }
            IntentRouteHelper.ExternalRoute.None -> Unit
        }
    }

    private fun deliverPendingShortcut() {
        val payload = pendingShortcutPayload ?: return
        if (!::webView.isInitialized || !pageFinished) return
        pendingShortcutPayload = null
        dispatchEvent("onShortcutAction", payload)
    }

    internal fun launchMfdExport(dumpBase64: String, fileName: String) = pickers.launchMfdExport(dumpBase64, fileName)
    internal fun launchMfdImport() = pickers.launchMfdImport()
    internal fun launchNtagBinExport(dumpBase64: String, fileName: String) = pickers.launchNtagBinExport(dumpBase64, fileName)
    internal fun launchNtagBinImport() = pickers.launchNtagBinImport()
    internal fun launchSerialCsvExport(csvText: String, fileName: String) = pickers.launchSerialCsvExport(csvText, fileName)
    internal fun launchSerialCsvImport() = pickers.launchSerialCsvImport()
    internal fun finishArchiveMerge(commit: Boolean) = pickers.finishArchiveMerge(commit)

    internal fun dispatchEvent(handlerName: String, jsonPayload: String) {
        if (!::webView.isInitialized) return
        val quoted = JSONObject.quote(jsonPayload)
        val js =
            "window.__vaultEvents && window.__vaultEvents.$handlerName && window.__vaultEvents.$handlerName(JSON.parse($quoted));"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    internal fun hapticTick(heavy: Boolean = false) {
        if (!hapticEnabled) return
        val now = android.os.SystemClock.elapsedRealtime()
        synchronized(hapticLock) {
            val delta = now - lastHapticAtMs
            if (delta in 0L..60L && (!heavy || lastHapticHeavy)) {
                return
            }
            lastHapticAtMs = now
            lastHapticHeavy = heavy
        }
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

    private fun applySystemBars(dark: Boolean, keepWebBg: Boolean = false) {
        val style = if (dark) {
            SystemBarStyle.dark(Color.TRANSPARENT)
        } else {
            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        }
        enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
        if (!keepWebBg && ::webView.isInitialized) {
            webView.setBackgroundColor(if (dark) Color.parseColor("#111113") else Color.parseColor("#F6F5F7"))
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
        val assetLoader = WebViewHostHelper.createAssetLoader(applicationContext, ASSET_HOST, imageStore)
        WebViewHostHelper.applyHardenedSettings(webView, applicationContext, TAG)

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
            nfcExecutor = nfcExecutor,
            autoExecutor = autoExecutor,
            webDavExecutor = webDavExecutor,
            coverExecutor = coverExecutor
        )
        webView.addJavascriptInterface(bridge, "NFCVault")
        webView.webChromeClient = WebViewHostHelper.createConsoleLoggingChromeClient(applicationContext, TAG)
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean = request.url.host != ASSET_HOST

            override fun onPageCommitVisible(view: WebView, url: String?) {
                super.onPageCommitVisible(view, url)
                commitWebViewVisible()
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                pageFinished = true
                revealWebViewIfNeeded(forceImmediate = true)
                nfcController.onPageReady()
                deliverPendingShortcut()
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (::webView.isInitialized && view === webView) {
                    recoverWebViewAfterRendererCrash()
                    return true
                }
                return super.onRenderProcessGone(view, detail)
            }
        }
    }
}
