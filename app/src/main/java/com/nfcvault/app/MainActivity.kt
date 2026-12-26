package com.nfcvault.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.cardemulation.CardEmulation
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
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

class MainActivity : AppCompatActivity(), NfcAdapter.ReaderCallback {

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var store: VaultStore
    private lateinit var rootEngine: RootUidEngine
    private lateinit var imageStore: CardImageStore
    private lateinit var backCallback: OnBackPressedCallback
    private var nfcAdapter: NfcAdapter? = null
    private var cardEmulation: CardEmulation? = null
    private var foregroundPendingIntent: PendingIntent? = null

    private var currentThemeMode: String = "auto"
    @Volatile
    private var hapticEnabled: Boolean = true

    @Volatile
    private var nfcMode: String = MODE_IDLE
    @Volatile
    private var pendingWriteBytes: ByteArray? = null
    @Volatile
    private var pendingWriteLabel: String = ""
    @Volatile
    private var listenOnlyActive: Boolean = false
    @Volatile
    private var lastTagUid: String = ""
    @Volatile
    private var lastTagAtMs: Long = 0L
    @Volatile
    private var pendingImageTarget: String = "create"
    @Volatile
    private var isPickingImage: Boolean = false
    @Volatile
    private var isActivityResumed: Boolean = false
    @Volatile
    private var currentRoutingKey: String = ""
    private var keepScreenOnState: Boolean = false

    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val nfcExecutor = Executors.newSingleThreadExecutor()

    private val notificationPermLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            nfcExecutor.execute { HceKeepAliveService.sync(this, store) }
        }

    private val imagePickerLauncher =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            isPickingImage = false
            val target = pendingImageTarget
            if (uri == null) {
                val payload = JSONObject().apply {
                    put("target", target)
                    put("cancelled", true)
                }
                dispatchEvent("onCardImagePicked", payload.toString())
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

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ENTRY_URL = "https://$ASSET_HOST/assets/web/index.html"
        private const val MODE_IDLE = "idle"
        private const val MODE_READ = "read"
        private const val MODE_WRITE = "write"
        private const val READ_DEBOUNCE_MS = 1800L
        private const val WRITE_DEBOUNCE_MS = 2400L
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySystemBars(isSystemDark())

        store = VaultStore(applicationContext)
        hapticEnabled = store.isHapticEnabled()
        if (!store.isBackgroundEmulationEnabled()) {
            store.clearActiveHce()
            HceKeepAliveService.stop(this)
        }
        rootEngine = RootUidEngine(applicationContext, store)
        imageStore = CardImageStore(applicationContext)
        nfcAdapter = NfcAdapter.getDefaultAdapter(this)
        cardEmulation = nfcAdapter?.let { CardEmulation.getInstance(it) }

        val nfcIntent = Intent(this, javaClass).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        foregroundPendingIntent = PendingIntent.getActivity(this, 0, nfcIntent, piFlags)

        rootContainer = FrameLayout(this).apply {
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
            setBackgroundColor(if (isSystemDark()) Color.parseColor("#080809") else Color.parseColor("#F6F5F2"))
            setOnLongClickListener { view ->
                val hit = (view as? WebView)?.hitTestResult
                hit?.type != WebView.HitTestResult.EDIT_TEXT_TYPE
            }
        }
        rootContainer.addView(webView)
        setContentView(rootContainer)

        setupWindowInsets(rootContainer)
        configureWebView()

        backCallback = object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                dispatchEvent("onBackPressed", "{}")
            }
        }
        onBackPressedDispatcher.addCallback(this, backCallback)

        webView.loadUrl(ENTRY_URL)
    }

    override fun onResume() {
        super.onResume()
        isActivityResumed = true
        isPickingImage = false
        currentRoutingKey = ""
        NdefHceService.onTapCompleted = {
            nfcExecutor.execute { hapticTick(false) }
            dispatchEvent("onEmulationTapped", "{}")
        }
        NdefHceService.onApduStatus = { msg ->
            val payload = JSONObject().apply { put("message", msg) }
            dispatchEvent("onApduStatus", payload.toString())
        }
        HceKeepAliveService.onStoppedFromNotification = {
            nfcExecutor.execute {
                syncNfcRouting(force = true)
                pushHardwareStatus()
                dispatchEvent("onBackgroundStopped", "{}")
            }
        }
        nfcExecutor.execute {
            HceKeepAliveService.sync(this, store)
            syncNfcRouting(force = true)
            pushHardwareStatus()
        }
    }

    override fun onPause() {
        super.onPause()
        isActivityResumed = false
        currentRoutingKey = ""
        NdefHceService.onTapCompleted = null
        NdefHceService.onApduStatus = null
        nfcExecutor.execute {
            disableReaderModeInternal()
            disableForegroundDispatchInternal()
            resetDiscoveryTechSafe()
            try {
                cardEmulation?.unsetPreferredService(this)
            } catch (_: Exception) {
            }
        }
    }

    override fun onStop() {
        super.onStop()
        if (!store.isBackgroundEmulationEnabled() && !isPickingImage) {
            if (store.getActiveHceCardId().isNotEmpty()) {
                store.clearActiveHce()
                nfcExecutor.execute { HceKeepAliveService.stop(this) }
                dispatchEvent("onBackgroundStopped", "{}")
            }
        } else if (store.isBackgroundEmulationEnabled() && store.getActiveHceCardId().isNotEmpty()) {
            nfcExecutor.execute { HceKeepAliveService.sync(this, store) }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val tag: Tag? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(NfcAdapter.EXTRA_TAG, Tag::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(NfcAdapter.EXTRA_TAG)
        }
        if (tag != null && (nfcMode == MODE_READ || nfcMode == MODE_WRITE)) {
            handleDiscoveredTag(tag)
        }
    }

    override fun onTagDiscovered(tag: Tag?) {
        if (tag == null) return
        handleDiscoveredTag(tag)
    }

    private fun handleDiscoveredTag(tag: Tag) {
        val mode = nfcMode
        if (mode != MODE_READ && mode != MODE_WRITE) return

        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val now = System.currentTimeMillis()
        val debounceWindow = if (mode == MODE_WRITE) WRITE_DEBOUNCE_MS else READ_DEBOUNCE_MS
        if (uidHex.isNotEmpty() && uidHex == lastTagUid && (now - lastTagAtMs) < debounceWindow) {
            return
        }
        lastTagUid = uidHex
        lastTagAtMs = now

        if (mode == MODE_WRITE) {
            val bytes = pendingWriteBytes
            if (bytes == null || bytes.isEmpty()) return
            val result = NdefCodec.writeNdefToTag(tag, bytes)
            result.put("label", pendingWriteLabel)
            // If write failed (e.g., tag moved too fast), clear debounce so user can retry immediately
            if (!result.optBoolean("ok")) {
                lastTagAtMs = 0L
            }
            runOnUiThread {
                hapticTick(result.optBoolean("ok"))
                dispatchEvent("onTagWritten", result.toString())
            }
            return
        }

        // MODE_READ
        val inspected = NdefCodec.inspectTag(tag)
        runOnUiThread {
            hapticTick(false)
            dispatchEvent("onTagScanned", inspected.toString())
        }
    }

    private fun resetDiscoveryTechSafe() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            try {
                nfcAdapter?.resetDiscoveryTechnology(this)
            } catch (_: Exception) {
            }
        }
        listenOnlyActive = false
    }

    private fun enableForegroundDispatchInternal() {
        val adapter = nfcAdapter ?: return
        val pi = foregroundPendingIntent ?: return
        try {
            adapter.enableForegroundDispatch(this, pi, null, null)
        } catch (_: Exception) {
        }
    }

    private fun disableForegroundDispatchInternal() {
        try {
            nfcAdapter?.disableForegroundDispatch(this)
        } catch (_: Exception) {
        }
    }

    private fun syncNfcRouting(force: Boolean = false) {
        if (!isActivityResumed || isFinishing || isDestroyed) return
        val adapter = nfcAdapter ?: return
        if (!adapter.isEnabled) return

        val desiredKey = when {
            nfcMode == MODE_READ || nfcMode == MODE_WRITE -> "reader"
            store.getActiveHceCardId().isNotEmpty() -> "hce"
            else -> "idle"
        }
        // Skip redundant NFC Binder IPC when hardware routing mode is unchanged
        // (e.g., switching HCE card A -> card B updates VaultStore payload instantly)
        if (!force && desiredKey == currentRoutingKey) return

        if (desiredKey == "reader") {
            disableForegroundDispatchInternal()
            resetDiscoveryTechSafe()
            try {
                cardEmulation?.unsetPreferredService(this)
            } catch (_: Exception) {
            }
            val flags = NfcAdapter.FLAG_READER_NFC_A or
                NfcAdapter.FLAG_READER_NFC_B or
                NfcAdapter.FLAG_READER_NFC_F or
                NfcAdapter.FLAG_READER_NFC_V or
                NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS
            val extras = Bundle().apply {
                putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 1500)
            }
            try {
                adapter.enableReaderMode(this, this, flags, extras)
            } catch (_: Exception) {
            }
        } else {
            // Do NOT intercept NFC tags when not reading/writing so physical stickers
            // trigger normal Android system jumps (Alipay, browser, etc.) as expected.
            disableReaderModeInternal()
            disableForegroundDispatchInternal()

            if (desiredKey == "hce") {
                try {
                    val component = ComponentName(this, NdefHceService::class.java)
                    cardEmulation?.setPreferredService(this, component)
                } catch (_: Exception) {
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                    try {
                        adapter.setDiscoveryTechnology(
                            this,
                            NfcAdapter.FLAG_READER_DISABLE,
                            NfcAdapter.FLAG_LISTEN_KEEP
                        )
                        listenOnlyActive = true
                    } catch (_: Exception) {
                        listenOnlyActive = false
                    }
                }
            } else {
                resetDiscoveryTechSafe()
                try {
                    cardEmulation?.unsetPreferredService(this)
                } catch (_: Exception) {
                }
            }
        }
        currentRoutingKey = desiredKey
    }

    private fun disableReaderModeInternal() {
        try {
            nfcAdapter?.disableReaderMode(this)
        } catch (_: Exception) {
        }
    }

    private fun pushHardwareStatus() {
        val status = JSONObject().apply {
            put("nfcSupported", nfcAdapter != null)
            put("nfcEnabled", nfcAdapter?.isEnabled == true)
            put("nfcMode", nfcMode)
            put("scanMode", nfcMode == MODE_READ)
            put("writeMode", nfcMode == MODE_WRITE)
            put("writeLabel", pendingWriteLabel)
            put("activeHceId", store.getActiveHceCardId())
            put("activeRootCardId", store.getActiveRootCardId())
            put("activeRootUid", store.getActiveRootUid())
            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
            put("androidSdk", Build.VERSION.SDK_INT)
            put("listenOnly", listenOnlyActive)
            put("backgroundEmulation", store.isBackgroundEmulationEnabled())
        }
        dispatchEvent("onHardwareStatus", status.toString())
    }

    private fun dispatchEvent(handlerName: String, jsonPayload: String) {
        if (!::webView.isInitialized) return
        val quoted = JSONObject.quote(jsonPayload)
        val js = "window.__vaultEvents && window.__vaultEvents.$handlerName && window.__vaultEvents.$handlerName(JSON.parse($quoted));"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun hapticTick(heavy: Boolean = false) {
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
        } catch (_: Exception) {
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
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        webView.addJavascriptInterface(VaultBridge(), "NFCVault")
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
                webView.post { ViewCompat.requestApplyInsets(view.rootView) }
                pushHardwareStatus()
            }
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (currentThemeMode == "auto") {
            applySystemBars(isSystemDark(newConfig))
        }
        webView.post { ViewCompat.requestApplyInsets(webView.rootView) }
    }

    private fun isSystemDark(config: Configuration = resources.configuration): Boolean {
        return (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    }

    private fun applySystemBars(dark: Boolean) {
        val style = if (dark) {
            SystemBarStyle.dark(Color.TRANSPARENT)
        } else {
            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        }
        enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
        if (::webView.isInitialized) {
            webView.setBackgroundColor(if (dark) Color.parseColor("#080809") else Color.parseColor("#F6F5F2"))
        }
    }

    override fun onDestroy() {
        HceKeepAliveService.onStoppedFromNotification = null
        if (!store.isBackgroundEmulationEnabled()) {
            store.clearActiveHce()
            HceKeepAliveService.stop(this)
        }
        bgExecutor.shutdownNow()
        nfcExecutor.shutdownNow()
        webView.removeJavascriptInterface("NFCVault")
        webView.destroy()
        super.onDestroy()
    }

    private inner class VaultBridge {

        @JavascriptInterface
        fun onThemeChanged(mode: String, isDark: Boolean) {
            currentThemeMode = mode
            runOnUiThread { applySystemBars(isDark) }
        }

        @JavascriptInterface
        fun setBackInterceptEnabled(enabled: Boolean) {
            if (::backCallback.isInitialized && backCallback.isEnabled == enabled) return
            runOnUiThread {
                if (::backCallback.isInitialized && backCallback.isEnabled != enabled) {
                    backCallback.isEnabled = enabled
                }
            }
        }

        @JavascriptInterface
        fun triggerHaptic(heavy: Boolean) {
            if (!hapticEnabled) return
            nfcExecutor.execute { hapticTick(heavy) }
        }

        @JavascriptInterface
        fun getHapticPreference(): Int = store.getHapticPreferenceState()

        @JavascriptInterface
        fun setHapticEnabled(enabled: Boolean) {
            hapticEnabled = enabled
            store.setHapticEnabled(enabled)
            runOnUiThread {
                if (::rootContainer.isInitialized) {
                    rootContainer.isHapticFeedbackEnabled = enabled
                }
                if (::webView.isInitialized) {
                    webView.isHapticFeedbackEnabled = enabled
                }
            }
        }

        @JavascriptInterface
        fun setKeepScreenOn(enabled: Boolean) {
            if (keepScreenOnState == enabled) return
            keepScreenOnState = enabled
            runOnUiThread {
                if (enabled) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }
        }

        @JavascriptInterface
        fun triggerLocalCard(
            ndefBase64: String,
            kind: String,
            payloadText: String,
            wifiPass: String,
            uid: String
        ): String {
            val res = LocalTriggerEngine.trigger(
                this@MainActivity,
                ndefBase64,
                kind,
                payloadText,
                wifiPass,
                uid
            )
            if (res.optBoolean("ok")) {
                runOnUiThread { hapticTick(false) }
            }
            return res.toString()
        }

        @JavascriptInterface
        fun pickCardImage(target: String) {
            pendingImageTarget = if (target == "edit") "edit" else "create"
            isPickingImage = true
            runOnUiThread {
                try {
                    imagePickerLauncher.launch("image/*")
                } catch (_: Exception) {
                    val payload = JSONObject().apply {
                        put("target", pendingImageTarget)
                        put("ok", false)
                    }
                    dispatchEvent("onCardImagePicked", payload.toString())
                }
            }
        }

        @JavascriptInterface
        fun deleteCardImage(fileName: String) {
            if (fileName.isBlank()) return
            bgExecutor.execute {
                imageStore.deleteImage(fileName)
            }
        }

        @JavascriptInterface
        fun getCardsJson(): String = store.getCardsJson()

        @JavascriptInterface
        fun saveCardsJson(json: String): Boolean = store.saveCardsJson(json)

        @JavascriptInterface
        fun encodeNdef(kind: String, value1: String, value2: String): String {
            return try {
                val bytes = when (kind) {
                    "url" -> NdefCodec.buildUriMessage(value1)
                    "text" -> NdefCodec.buildTextMessage(value1)
                    "wifi" -> NdefCodec.buildWifiMessage(value1, value2)
                    "empty" -> NdefCodec.buildEmptyMessage()
                    else -> ByteArray(0)
                }
                if (bytes.isEmpty()) "" else Base64.encodeToString(bytes, Base64.NO_WRAP)
            } catch (_: Exception) {
                ""
            }
        }

        @JavascriptInterface
        fun setScanMode(enabled: Boolean) {
            lastTagUid = ""
            lastTagAtMs = 0L
            pendingWriteBytes = null
            pendingWriteLabel = ""
            nfcMode = if (enabled) MODE_READ else MODE_IDLE
            nfcExecutor.execute {
                syncNfcRouting()
                pushHardwareStatus()
            }
        }

        @JavascriptInterface
        fun startWriteMode(ndefBase64: String, label: String): Boolean {
            val decoded = try {
                if (ndefBase64.isBlank()) null else Base64.decode(ndefBase64, Base64.DEFAULT)
            } catch (_: Exception) {
                null
            }
            if (decoded == null || decoded.isEmpty()) return false
            lastTagUid = ""
            lastTagAtMs = 0L
            pendingWriteBytes = decoded
            pendingWriteLabel = label
            nfcMode = MODE_WRITE
            nfcExecutor.execute {
                syncNfcRouting()
                pushHardwareStatus()
            }
            return true
        }

        @JavascriptInterface
        fun stopWriteMode() {
            lastTagUid = ""
            lastTagAtMs = 0L
            pendingWriteBytes = null
            pendingWriteLabel = ""
            if (nfcMode == MODE_WRITE) {
                nfcMode = MODE_IDLE
            }
            nfcExecutor.execute {
                syncNfcRouting()
                pushHardwareStatus()
            }
        }

        @JavascriptInterface
        fun activateHceCard(cardId: String, cardName: String, ndefBase64: String): Boolean {
            if (ndefBase64.isEmpty()) return false
            store.setActiveHceCard(cardId, cardName, ndefBase64)
            pendingWriteBytes = null
            pendingWriteLabel = ""
            nfcMode = MODE_IDLE
            nfcExecutor.execute {
                hapticTick(false)
                HceKeepAliveService.sync(this@MainActivity, store)
                syncNfcRouting()
                pushHardwareStatus()
            }
            return true
        }

        @JavascriptInterface
        fun stopHceEmulation() {
            store.clearActiveHce()
            nfcExecutor.execute {
                HceKeepAliveService.stop(this@MainActivity)
                syncNfcRouting()
                pushHardwareStatus()
            }
        }

        @JavascriptInterface
        fun getBackgroundEmulation(): Boolean = store.isBackgroundEmulationEnabled()

        @JavascriptInterface
        fun setBackgroundEmulation(enabled: Boolean) {
            store.setBackgroundEmulationEnabled(enabled)
            runOnUiThread {
                if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.POST_NOTIFICATIONS
                    ) == PackageManager.PERMISSION_GRANTED
                    if (!granted) {
                        try {
                            notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } catch (_: Exception) {
                        }
                    }
                }
                nfcExecutor.execute {
                    HceKeepAliveService.sync(this@MainActivity, store)
                    pushHardwareStatus()
                }
            }
        }

        @JavascriptInterface
        fun getAcceptedDisclaimerVersion(): String = store.getAcceptedDisclaimerVersion()

        @JavascriptInterface
        fun acceptDisclaimer(version: String) {
            store.setAcceptedDisclaimerVersion(version)
        }

        @JavascriptInterface
        fun exitApp() {
            store.clearActiveHce()
            HceKeepAliveService.stop(this@MainActivity)
            runOnUiThread {
                finishAffinity()
            }
        }

        @JavascriptInterface
        fun openExternalUrl(url: String): Boolean {
            val trimmed = url.trim()
            if (!trimmed.startsWith("https://")) return false
            return try {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(trimmed)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun probeRootAsync() {
            bgExecutor.execute {
                val result = rootEngine.probeEnvironment()
                dispatchEvent("onRootProbe", result.toString())
            }
        }

        @JavascriptInterface
        fun applyRootUidAsync(cardId: String, uid: String, sak: String) {
            bgExecutor.execute {
                val result = rootEngine.applyStaticUid(cardId, uid, sak)
                runOnUiThread {
                    if (result.optBoolean("ok")) hapticTick(false)
                    pushHardwareStatus()
                }
                dispatchEvent("onRootAction", result.toString())
            }
        }

        @JavascriptInterface
        fun restoreRootUidAsync() {
            bgExecutor.execute {
                val result = rootEngine.restoreDefaultUid()
                runOnUiThread {
                    pushHardwareStatus()
                }
                dispatchEvent("onRootAction", result.toString())
            }
        }

        @JavascriptInterface
        fun setPreferredConfigPath(path: String) {
            store.setPreferredConfigPath(path)
        }

        @JavascriptInterface
        fun setSyncSak(enabled: Boolean) {
            store.setSyncSakEnabled(enabled)
        }

        @JavascriptInterface
        fun openNfcSettings() {
            runOnUiThread {
                try {
                    startActivity(Intent(Settings.ACTION_NFC_SETTINGS))
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(Settings.ACTION_SETTINGS))
                    } catch (_: Exception) {
                    }
                }
            }
        }

        @JavascriptInterface
        fun copyText(text: String) {
            runOnUiThread {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("NFC Vault", text))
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
