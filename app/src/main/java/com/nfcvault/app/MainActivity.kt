package com.nfcvault.app

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.cardemulation.CardEmulation
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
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
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), NfcAdapter.ReaderCallback {

    private lateinit var webView: WebView
    private lateinit var store: VaultStore
    private lateinit var rootEngine: RootUidEngine
    private var nfcAdapter: NfcAdapter? = null
    private var cardEmulation: CardEmulation? = null
    private var foregroundPendingIntent: PendingIntent? = null

    private var currentThemeMode: String = "auto"
    @Volatile
    private var scanModeActive: Boolean = false
    @Volatile
    private var listenOnlyActive: Boolean = false
    @Volatile
    private var lastScannedUid: String = ""
    @Volatile
    private var lastScannedAtMs: Long = 0L

    private val bgExecutor = Executors.newSingleThreadExecutor()

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ENTRY_URL = "https://$ASSET_HOST/assets/web/index.html"
        private const val TAG_DEBOUNCE_MS = 1800L
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySystemBars(isSystemDark())

        store = VaultStore(applicationContext)
        rootEngine = RootUidEngine(applicationContext, store)
        nfcAdapter = NfcAdapter.getDefaultAdapter(this)
        cardEmulation = nfcAdapter?.let { CardEmulation.getInstance(it) }

        val nfcIntent = Intent(this, javaClass).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        foregroundPendingIntent = PendingIntent.getActivity(this, 0, nfcIntent, piFlags)

        val root = FrameLayout(this)
        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(if (isSystemDark()) Color.parseColor("#080809") else Color.parseColor("#F6F5F2"))
        }
        root.addView(webView)
        setContentView(root)

        setupWindowInsets(root)
        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        webView.loadUrl(ENTRY_URL)
    }

    override fun onResume() {
        super.onResume()
        NdefHceService.onTapCompleted = {
            runOnUiThread {
                hapticTick()
                dispatchEvent("onEmulationTapped", "{}")
            }
        }
        NdefHceService.onApduStatus = { msg ->
            runOnUiThread {
                val payload = JSONObject().apply { put("message", msg) }
                dispatchEvent("onApduStatus", payload.toString())
            }
        }
        syncNfcRouting()
        pushHardwareStatus()
    }

    override fun onPause() {
        super.onPause()
        NdefHceService.onTapCompleted = null
        NdefHceService.onApduStatus = null
        disableReaderModeInternal()
        disableForegroundDispatchInternal()
        resetDiscoveryTechSafe()
        try {
            cardEmulation?.unsetPreferredService(this)
        } catch (_: Exception) {
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // Consume any stray NFC tag intent while app is in foreground so Android NEVER
        // launches Alipay / browser or other apps when a sticker touches the phone.
        val tag: Tag? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(NfcAdapter.EXTRA_TAG, Tag::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(NfcAdapter.EXTRA_TAG)
        }
        if (tag != null && scanModeActive) {
            handleDiscoveredTag(tag)
        }
    }

    override fun onTagDiscovered(tag: Tag?) {
        if (tag == null) return
        handleDiscoveredTag(tag)
    }

    private fun handleDiscoveredTag(tag: Tag) {
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val now = System.currentTimeMillis()
        if (uidHex.isNotEmpty() && uidHex == lastScannedUid && (now - lastScannedAtMs) < TAG_DEBOUNCE_MS) {
            return
        }
        lastScannedUid = uidHex
        lastScannedAtMs = now

        val inspected = NdefCodec.inspectTag(tag)
        runOnUiThread {
            hapticTick()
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

    private fun syncNfcRouting() {
        val adapter = nfcAdapter ?: return
        if (!adapter.isEnabled) return

        if (scanModeActive) {
            // Scan mode: ReaderMode exclusively captures all tags and keeps holding them
            // so the system NEVER dispatches the sticker to Alipay or external apps.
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
            disableReaderModeInternal()
            // Keep ForegroundDispatch active as a safety net so stray sticker touches
            // on the Wallet screen are swallowed instead of launching external apps.
            enableForegroundDispatchInternal()

            if (store.getActiveHceCardId().isNotEmpty()) {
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
            put("scanMode", scanModeActive)
            put("activeHceId", store.getActiveHceCardId())
            put("activeRootCardId", store.getActiveRootCardId())
            put("activeRootUid", store.getActiveRootUid())
            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
            put("androidSdk", Build.VERSION.SDK_INT)
            put("listenOnly", listenOnlyActive)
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
        bgExecutor.shutdownNow()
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
        fun triggerHaptic(heavy: Boolean) {
            runOnUiThread { hapticTick(heavy) }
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
                    else -> ByteArray(0)
                }
                if (bytes.isEmpty()) "" else Base64.encodeToString(bytes, Base64.NO_WRAP)
            } catch (_: Exception) {
                ""
            }
        }

        @JavascriptInterface
        fun setScanMode(enabled: Boolean) {
            if (scanModeActive != enabled) {
                lastScannedUid = ""
                lastScannedAtMs = 0L
            }
            scanModeActive = enabled
            runOnUiThread {
                syncNfcRouting()
                pushHardwareStatus()
            }
        }

        @JavascriptInterface
        fun activateHceCard(cardId: String, ndefBase64: String): Boolean {
            if (ndefBase64.isEmpty()) return false
            store.setActiveHceCard(cardId, ndefBase64)
            scanModeActive = false
            runOnUiThread {
                hapticTick(false)
                syncNfcRouting()
                pushHardwareStatus()
            }
            return true
        }

        @JavascriptInterface
        fun stopHceEmulation() {
            store.clearActiveHce()
            runOnUiThread {
                syncNfcRouting()
                pushHardwareStatus()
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
}
