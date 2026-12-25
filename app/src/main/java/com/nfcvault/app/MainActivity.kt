package com.nfcvault.app

import android.annotation.SuppressLint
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

    private var currentThemeMode: String = "auto"
    @Volatile
    private var scanModeActive: Boolean = false
    private val bgExecutor = Executors.newSingleThreadExecutor()

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ENTRY_URL = "https://$ASSET_HOST/assets/web/index.html"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySystemBars(isSystemDark())

        store = VaultStore(applicationContext)
        rootEngine = RootUidEngine(applicationContext, store)
        nfcAdapter = NfcAdapter.getDefaultAdapter(this)
        cardEmulation = nfcAdapter?.let { CardEmulation.getInstance(it) }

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
        resetDiscoveryTechSafe()
        try {
            cardEmulation?.unsetPreferredService(this)
        } catch (_: Exception) {
        }
    }

    override fun onTagDiscovered(tag: Tag?) {
        if (tag == null) return
        val inspected = NdefCodec.inspectTag(tag)
        runOnUiThread {
            hapticTick()
            dispatchEvent("onTagScanned", inspected.toString())
        }
    }

    private var listenOnlyActive: Boolean = false

    private fun resetDiscoveryTechSafe() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            try {
                nfcAdapter?.resetDiscoveryTechnology(this)
            } catch (_: Exception) {
            }
        }
        listenOnlyActive = false
    }

    private fun syncNfcRouting() {
        val adapter = nfcAdapter ?: return
        if (!adapter.isEnabled) return

        if (scanModeActive) {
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
            try {
                adapter.enableReaderMode(this, this, flags, null)
            } catch (_: Exception) {
            }
        } else {
            disableReaderModeInternal()
            if (store.getActiveHceCardId().isNotEmpty()) {
                try {
                    val component = ComponentName(this, NdefHceService::class.java)
                    cardEmulation?.setPreferredService(this, component)
                } catch (_: Exception) {
                }
                // On Android 15+ (API 35+), disable local reader polling while emulating HCE
                // so phone-to-phone taps don't suffer RF polling collision!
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

    private fun hapticTick() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager
                vm.defaultVibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_CLICK))
            } else {
                @Suppress("DEPRECATION")
                val v = getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
                v.vibrate(VibrationEffect.createOneShot(24, VibrationEffect.DEFAULT_AMPLITUDE))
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
                hapticTick()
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
                    if (result.optBoolean("ok")) hapticTick()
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
